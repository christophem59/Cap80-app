import type { LocalDate, StepEntry, WorkoutSession, PendingFactorRaise } from './types'
import { calendarWeek, daysBetween, addDays } from './dates'

/* §6.9 bis — La remontée conditionnelle du facteur d'activité.

   Le §6.9 a posé que le facteur se recale sur l'observation. Reste le cas inverse :
   remonter le facteur quand l'activité REPREND. Le piège serait de le faire par
   anticipation — « je vais reprendre les séances, donc je remonte » — ce qui ramènerait
   l'erreur que le recalibrage de septembre a corrigée, dans l'autre sens.

   D'où la règle : le facteur suit l'activité MESURÉE, il ne l'anticipe jamais. La
   remontée est décidée d'avance (un objectif chiffré, des conditions), et ne devient
   applicable que lorsque les pas et les séances enregistrés la justifient.

   Les conditions vivent dans le profil, PAS ici : c'est une décision de programme, elle
   changera, et une constante du code se serait périmée comme les 1,40 d'août. */

export interface ActivityWeek {
  week: number
  /** Moyenne quotidienne sur les jours RENSEIGNÉS. null si aucun. */
  avgSteps: number | null
  /** Jours de pas renseignés, sur 7. Une semaine à moitié saisie ne prouve rien. */
  stepDays: number
  workouts: number
  /** false pour la semaine en cours : elle n'est pas finie, elle ne peut rien prouver. */
  complete: boolean
}

/** Jours de pas minimaux pour qu'une semaine compte. En dessous, la moyenne est un
 *  artefact : trois bonnes journées saisies sur sept ne font pas une semaine active. */
export const MIN_STEP_DAYS = 5

/**
 * Semaines d'activité, de la plus ancienne à la plus récente. Une semaine est
 * « complète » quand ses sept jours sont passés.
 */
export function buildActivityWeeks(
  steps: StepEntry[],
  workouts: WorkoutSession[],
  startDate: LocalDate,
  today: LocalDate,
): ActivityWeek[] {
  const parSemaine = new Map<number, { pas: number[]; seances: number }>()
  const touche = (w: number) => {
    if (!parSemaine.has(w)) parSemaine.set(w, { pas: [], seances: 0 })
    return parSemaine.get(w)!
  }
  for (const s of steps) {
    if (s.deletedAt) continue
    touche(calendarWeek(startDate, s.date)).pas.push(s.steps)
  }
  for (const w of workouts) {
    // « Séance tenue » : une séance abandonnée ne dépense pas ce qu'elle promettait.
    if (w.deletedAt || !w.completed) continue
    touche(calendarWeek(startDate, w.date)).seances++
  }
  const semaineCourante = calendarWeek(startDate, today)
  return [...parSemaine.entries()]
    .map(([week, v]) => ({
      week,
      avgSteps: v.pas.length ? v.pas.reduce((a, b) => a + b, 0) / v.pas.length : null,
      stepDays: v.pas.length,
      workouts: v.seances,
      // La semaine est finie si son dernier jour est derrière nous.
      complete: daysBetween(addDays(startDate, week * 7 - 1), today) >= 0 && week < semaineCourante,
    }))
    .sort((a, b) => a.week - b.week)
}

export interface RaiseStatus {
  /** Semaines consécutives COMPLÈTES remplissant les conditions, en terminant par la
   *  dernière semaine close. Une semaine ratée remet le compteur à zéro. */
  streak: number
  required: number
  met: boolean
  /** Pourquoi la dernière semaine close ne compte pas, en clair. null si elle compte. */
  blocage: string | null
  /** Les semaines examinées, de la plus récente à la plus ancienne. */
  examinees: { week: number; ok: boolean; raison: string }[]
}

/**
 * Évalue la remontée en attente. Ne décide rien : renvoie l'état, à charge de l'interface
 * de PROPOSER. Le facteur reste un geste conscient, daté et motivé.
 */
export function evaluateFactorRaise(
  semaines: ActivityWeek[],
  regle: PendingFactorRaise,
): RaiseStatus {
  const closes = semaines.filter((s) => s.complete).sort((a, b) => b.week - a.week)
  const verdict = (s: ActivityWeek): { ok: boolean; raison: string } => {
    if (s.stepDays < MIN_STEP_DAYS)
      return { ok: false, raison: `${s.stepDays} jours de pas saisis sur 7 — pas assez pour conclure` }
    if (s.avgSteps == null || s.avgSteps < regle.minDailySteps)
      return { ok: false, raison: `${Math.round(s.avgSteps ?? 0)} pas/jour en moyenne, objectif ${regle.minDailySteps}` }
    if (s.workouts < regle.minWorkouts)
      return { ok: false, raison: `${s.workouts} séance${s.workouts > 1 ? 's' : ''} tenue${s.workouts > 1 ? 's' : ''}, objectif ${regle.minWorkouts}` }
    return { ok: true, raison: `${Math.round(s.avgSteps)} pas/jour, ${s.workouts} séances` }
  }
  const examinees = closes.slice(0, Math.max(regle.weeks, 1) + 2).map((s) => ({ week: s.week, ...verdict(s) }))
  let streak = 0
  for (const e of examinees) {
    if (!e.ok) break
    streak++
  }
  return {
    streak,
    required: regle.weeks,
    met: streak >= regle.weeks,
    blocage: examinees[0]?.ok === false ? examinees[0].raison : null,
    examinees,
  }
}
