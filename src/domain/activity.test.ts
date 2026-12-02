import { describe, it, expect } from 'vitest'
import type { StepEntry, WorkoutSession, PendingFactorRaise } from './types'
import { buildActivityWeeks, evaluateFactorRaise, MIN_STEP_DAYS } from './activity'

const START = '2026-08-24' // lundi
const ts = '2026-12-02T06:00:00.000Z'
const jour = (sem: number, i: number) => {
  const d = new Date('2026-08-24T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + (sem - 1) * 7 + i)
  return d.toISOString().slice(0, 10)
}
const pas = (sem: number, n: number, nb = 7): StepEntry[] =>
  Array.from({ length: nb }, (_, i) => ({
    id: `${jour(sem, i)}-steps`, date: jour(sem, i), steps: n, source: 'manual', updatedAt: ts,
  }))
const seance = (sem: number, i: number, completed = true): WorkoutSession => ({
  id: `${jour(sem, i)}-w`, date: jour(sem, i), templateId: 'A', entries: [], completed, updatedAt: ts,
})

const REGLE: PendingFactorRaise = {
  to: 1.45, weeks: 3, minDailySteps: 6000, minWorkouts: 3,
  reason: 'reprise d’activité', decidedOn: '2026-12-02',
}
// « Aujourd'hui » place la semaine 5 en cours : les semaines 1 à 4 sont closes.
const AUJ = jour(5, 2)

describe('semaines d’activité', () => {
  it('moyenne les pas sur les jours renseignés et compte les séances tenues', () => {
    const w = buildActivityWeeks(pas(1, 7000), [seance(1, 0), seance(1, 2)], START, AUJ)
    expect(w[0]).toMatchObject({ week: 1, avgSteps: 7000, stepDays: 7, workouts: 2 })
  })

  it('ne compte pas une séance abandonnée — elle ne dépense pas ce qu’elle promettait', () => {
    const w = buildActivityWeeks(pas(1, 7000), [seance(1, 0), seance(1, 2, false)], START, AUJ)
    expect(w[0].workouts).toBe(1)
  })

  it('marque la semaine EN COURS comme incomplète : elle ne peut rien prouver', () => {
    const w = buildActivityWeeks([...pas(1, 7000), ...pas(5, 9000, 2)], [], START, AUJ)
    expect(w.find((x) => x.week === 1)!.complete).toBe(true)
    expect(w.find((x) => x.week === 5)!.complete).toBe(false)
  })
})

describe('remontée du facteur — ce qui la déclenche', () => {
  const troisBonnes = () => ({
    steps: [2, 3, 4].flatMap((s) => pas(s, 6500)),
    workouts: [2, 3, 4].flatMap((s) => [seance(s, 0), seance(s, 2), seance(s, 4)]),
  })

  it('trois semaines consécutives tenues : la remontée est proposée', () => {
    const { steps, workouts } = troisBonnes()
    const r = evaluateFactorRaise(buildActivityWeeks(steps, workouts, START, AUJ), REGLE)
    expect(r.met).toBe(true)
    expect(r.streak).toBe(3)
  })

  it('la semaine en cours ne compte pas, même excellente', () => {
    const steps = [...pas(3, 6500), ...pas(4, 6500), ...pas(5, 12000, 3)]
    const workouts = [3, 4, 5].flatMap((s) => [seance(s, 0), seance(s, 2), seance(s, 4)])
    const r = evaluateFactorRaise(buildActivityWeeks(steps, workouts, START, AUJ), REGLE)
    expect(r.streak).toBe(2) // S3 et S4 seulement
    expect(r.met).toBe(false)
  })

  it('une semaine ratée remet le compteur à zéro, elle ne l’entame pas', () => {
    const steps = [...pas(2, 6500), ...pas(3, 3000), ...pas(4, 6500)]
    const workouts = [2, 3, 4].flatMap((s) => [seance(s, 0), seance(s, 2), seance(s, 4)])
    const r = evaluateFactorRaise(buildActivityWeeks(steps, workouts, START, AUJ), REGLE)
    expect(r.streak).toBe(1) // S4 seule ; S3 casse la série
  })

  it('refuse de conclure sur une semaine à moitié saisie', () => {
    const steps = [...pas(2, 9000), ...pas(3, 9000), ...pas(4, 9000, MIN_STEP_DAYS - 1)]
    const workouts = [2, 3, 4].flatMap((s) => [seance(s, 0), seance(s, 2), seance(s, 4)])
    const r = evaluateFactorRaise(buildActivityWeeks(steps, workouts, START, AUJ), REGLE)
    expect(r.streak).toBe(0)
    expect(r.blocage).toContain('jours de pas saisis')
  })

  it('les pas ne suffisent pas sans les séances', () => {
    const r = evaluateFactorRaise(
      buildActivityWeeks([2, 3, 4].flatMap((s) => pas(s, 12000)), [], START, AUJ), REGLE)
    expect(r.met).toBe(false)
    expect(r.blocage).toContain('séance')
  })

  it('les séances ne suffisent pas sans les pas', () => {
    const r = evaluateFactorRaise(
      buildActivityWeeks([2, 3, 4].flatMap((s) => pas(s, 3000)),
        [2, 3, 4].flatMap((s) => [seance(s, 0), seance(s, 2), seance(s, 4)]), START, AUJ), REGLE)
    expect(r.met).toBe(false)
    expect(r.blocage).toContain('pas/jour')
  })

  it('dit en clair ce qui manque sur la dernière semaine close', () => {
    const steps = [2, 3, 4].flatMap((s) => pas(s, 6500))
    const workouts = [2, 3].flatMap((s) => [seance(s, 0), seance(s, 2), seance(s, 4)])
    const r = evaluateFactorRaise(buildActivityWeeks(steps, workouts, START, AUJ), REGLE)
    expect(r.blocage).toBe('0 séance tenue, objectif 3')
  })

  it('sans aucune donnée, ne propose rien plutôt que de supposer', () => {
    const r = evaluateFactorRaise(buildActivityWeeks([], [], START, AUJ), REGLE)
    expect(r.met).toBe(false)
    expect(r.streak).toBe(0)
  })
})
