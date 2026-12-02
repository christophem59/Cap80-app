import { useSyncExternalStore } from 'react'
import type {
  ActivityFactorChange,
  LocalDate,
  Profile,
  WeekOverride,
} from '../domain/types'
import { kvGet, kvSet } from '../db/db'
import { enqueueProfile } from '../db/outboxStore'
import { buildDefaultProfile } from '../sync/init'
import { mergeProfile } from '../sync/merge'
import { refreshPending, sync } from '../sync/manager'
import { nowIso, todayLocal } from '../domain/dates'
import { getRepoConfig, getToken } from '../sync/config'
import { GitHubClient } from '../sync/github'
import { parseProfileEnvelope } from '../sync/files'
import {
  applyRecalibration,
  pendingRecalibration,
  recalibrationSummary,
} from '../domain/recalibration'
import { weeklyAverages } from '../domain/weight'
import { getWeights } from './weights'

// Profil courant en mémoire (source de vérité UI = IndexedDB kv, §1.3). Par défaut,
// un profil §0 tant que rien n'a été chargé/tiré. Édition/poussée du profil : lot 7.

let profile: Profile = buildDefaultProfile()
let hydrated = false // true dès que loadProfileFromDb a été tenté (profil local à jour).
const listeners = new Set<() => void>()

function emit() {
  listeners.forEach((l) => l())
}

export function getProfile(): Profile {
  return profile
}

/** Charge le profil persistant depuis IndexedDB au démarrage. */
export async function loadProfileFromDb(): Promise<void> {
  const stored = await kvGet<Profile>('profile')
  if (stored) {
    profile = stored
  }
  hydrated = true
  emit()
}

/** Écrit le profil en local (kv) sans le pousser. Utilisé par le pull et l'init. */
export async function setProfileLocal(next: Profile): Promise<void> {
  profile = next
  await kvSet('profile', next)
  emit()
}

/**
 * Réconcilie un profil distant avec le local (§5.4 : fichier entier le plus récent
 * gagne). Renvoie remoteWon pour prévenir l'utilisateur (avertissement câblé au lot 7).
 */
export async function reconcileRemoteProfile(remote: Profile): Promise<{ remoteWon: boolean }> {
  const { profile: winner, remoteWon } = mergeProfile(profile, remote)
  if (remoteWon) await setProfileLocal(winner)
  return { remoteWon }
}

/**
 * Modifie le profil localement (updatedAt = maintenant) ET le pousse (profile.json
 * entier, §5.4). Utilisé par l'édition du programme et l'application d'un ajustement.
 */
export async function saveProfile(mutate: (p: Profile) => Profile): Promise<Profile> {
  const next = { ...mutate(profile), updatedAt: nowIso() }
  await setProfileLocal(next)
  await enqueueProfile(next)
  await refreshPending()
  void sync()
  return next
}

/**
 * Réapplique le profil du dépôt EN IGNORANT la règle « le plus récent gagne ».
 *
 * Porte de sortie pour le cas où un profil local plus récent mais faux masque le vrai —
 * typiquement après une réinstallation qui a fait repasser par l'écran de démarrage.
 * Volontairement manuelle et explicite : la fusion automatique ne doit pas décider
 * toute seule d'écraser un profil local.
 *
 * Ne pousse rien : on adopte le distant tel quel, le dépôt reste la référence.
 */
export async function adoptRemoteProfile(): Promise<Profile | null> {
  const cfg = getRepoConfig()
  const token = getToken()
  if (!cfg || !token) return null
  const res = await new GitHubClient({ ...cfg, token }).getFile('profile.json')
  if (res.status !== 'present') return null
  const remote = parseProfileEnvelope(res.text) as Profile
  await setProfileLocal(remote)
  return remote
}

function subscribe(cb: () => void) {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function useProfile(): Profile {
  return useSyncExternalStore(
    subscribe,
    () => profile,
    () => profile,
  )
}

/** true dès que le profil local a été chargé depuis IndexedDB (évite d'afficher
 *  l'onboarding par erreur pendant l'hydratation au démarrage). */
export function useProfileHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => hydrated,
    () => hydrated,
  )
}

/**
 * §6.9 — Recale le facteur d'activité ET consigne le changement.
 *
 * L'historisation n'est pas un agrément : le facteur va encore bouger, et sans la trace
 * datée du pourquoi, personne — pas même son auteur — ne saura relire la trajectoire du
 * modèle dans six mois. Un recalage sans raison est donc refusé.
 */
export async function setActivityFactor(
  next: number,
  opts: { date: LocalDate; reason: string; observedFactor?: number },
): Promise<Profile> {
  const reason = opts.reason.trim()
  if (!reason) throw new Error('Un recalage du facteur doit porter sa raison.')
  return saveProfile((p) => {
    if (p.activityFactor === next) return p
    const change: ActivityFactorChange = {
      date: opts.date,
      from: p.activityFactor,
      to: next,
      ...(opts.observedFactor != null ? { observedFactor: opts.observedFactor } : {}),
      reason,
    }
    return {
      ...p,
      activityFactor: next,
      activityFactorHistory: [...(p.activityFactorHistory ?? []), change],
    }
  })
}

/**
 * §6.9 bis — Applique la remontée du facteur décidée d'avance, une fois l'activité
 * constatée. Consigne la raison de la décision ET les conditions qui l'ont déclenchée,
 * puis efface la règle : elle a servi, la laisser reproposerait la même remontée.
 */
export async function applyPendingFactorRaise(date: LocalDate): Promise<Profile> {
  const regle = profile.pendingFactorRaise
  if (!regle) return profile
  return saveProfile((p) => {
    const change: ActivityFactorChange = {
      date,
      from: p.activityFactor,
      to: regle.to,
      reason:
        `${regle.reason} — conditions tenues : ${regle.weeks} semaines consécutives à ` +
        `${regle.minDailySteps} pas/jour et ${regle.minWorkouts} séances. ` +
        `Remontée décidée le ${regle.decidedOn}.`,
    }
    const { pendingFactorRaise: _efface, ...reste } = p
    return {
      ...reste,
      activityFactor: regle.to,
      activityFactorHistory: [...(p.activityFactorHistory ?? []), change],
    }
  })
}

/** Déficit quotidien visé (§6.9). L'apport cible en découle, il n'est jamais saisi. */
export async function setTargetDeficit(kcal: number): Promise<Profile> {
  return saveProfile((p) => ({ ...p, targetDeficitKcal: kcal }))
}

/**
 * Corrige une observation hebdomadaire. Passer `null` retire la correction et rend la
 * semaine au calcul de l'app.
 */
export async function setWeekOverride(
  week: number,
  patch: Omit<WeekOverride, 'week'> | null,
): Promise<Profile> {
  return saveProfile((p) => {
    const rest = (p.weekOverrides ?? []).filter((o) => o.week !== week)
    const next = patch ? [...rest, { week, ...patch }].sort((a, b) => a.week - b.week) : rest
    return { ...p, weekOverrides: next }
  })
}

/**
 * Applique le recalibrage du modèle énergétique s'il en reste un (§6.9).
 *
 * Appelé au démarrage, APRÈS le pull : le poids de référence est la dernière moyenne
 * hebdomadaire réelle, pas le poids de départ. Idempotent — une fois le facteur inscrit
 * dans l'historique, plus rien ne se déclenche.
 *
 * Renvoie ce qui a changé, pour que l'app puisse le DIRE au lieu de le faire en silence.
 */
export async function applyPendingRecalibration(): Promise<{
  fromKcal: number
  toKcal: number
  phaseLabel: string | null
  phaseKcal: number | null
  toFactor: number
} | null> {
  const recal = pendingRecalibration(profile)
  if (!recal) return null

  const today = todayLocal()
  const weights = await getWeights()
  const weekly = weeklyAverages(weights, profile.startDate, 1)
  const refWeightKg = weekly.length ? weekly[weekly.length - 1].avg : profile.startWeightKg

  const before = profile
  const after = applyRecalibration(before, recal, refWeightKg, today)
  await saveProfile(() => after)
  return {
    ...recalibrationSummary(before, after, refWeightKg, today),
    toFactor: recal.toFactor,
  }
}
