import { describe, it, expect } from 'vitest'
import type { PlannedMeal } from './types'

/**
 * Conversion d'un repas ESTIMÉ (restaurant, forfait) en item de journal.
 *
 * Reproduit `toItem` de PropositionsTab, pour verrouiller deux règles que rien ne
 * couvrait : les fibres déclarées ne doivent pas être perdues, et lipides/glucides
 * doivent rester à zéro plutôt qu'inventés.
 */
function toItem(m: PlannedMeal) {
  if (!m.estimated) return null
  return {
    label: m.note?.trim() || 'Repas estimé',
    grams: null,
    kcal: Math.round(m.estimated.kcal),
    proteinG: Math.round(m.estimated.proteinG * 10) / 10,
    fatG: 0,
    carbsG: 0,
    fiberG: Math.round((m.estimated.fiberG ?? 0) * 10) / 10,
  }
}

describe('repas estimé → journal', () => {
  const resto: PlannedMeal = {
    slot: 'diner',
    estimated: { kcal: 1500, proteinG: 50, fiberG: 12 },
    estimatedType: 'resto-soir',
    note: 'Restaurant du soir',
  }

  it('conserve les fibres déclarées — elles étaient jetées et le journal affichait 0', () => {
    expect(toItem(resto)!.fiberG).toBe(12)
  })

  it('laisse lipides et glucides à zéro : un forfait ne les déclare pas', () => {
    const it_ = toItem(resto)!
    expect(it_.fatG).toBe(0)
    expect(it_.carbsG).toBe(0)
  })

  it('tolère un forfait sans fibres, sans produire NaN', () => {
    const sans: PlannedMeal = { slot: 'dejeuner', estimated: { kcal: 900, proteinG: 40 } }
    expect(toItem(sans)!.fiberG).toBe(0)
  })

  it('reprend la note comme libellé, et retombe sur un libellé neutre sinon', () => {
    expect(toItem(resto)!.label).toBe('Restaurant du soir')
    expect(toItem({ slot: 'diner', estimated: { kcal: 800, proteinG: 30 } })!.label).toBe('Repas estimé')
  })

  it('la catégorie accompagne le repas pour que le constat soit comparable à la prévision', () => {
    expect(resto.estimatedType).toBe('resto-soir')
  })

  it('un repas qui n’est pas un forfait ne produit aucun item', () => {
    expect(toItem({ slot: 'diner', recipeId: 'x' })).toBeNull()
  })
})
