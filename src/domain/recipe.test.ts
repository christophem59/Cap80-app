import { describe, it, expect } from 'vitest'
import type { Food } from './types'
import { baseFoods, baseRecipes } from '../data/catalog'
import { recipeMacrosPerServing } from './recipe'

const foodsById = new Map<string, Food>(baseFoods.map((f) => [f.id, f]))

describe('catalogues alimentaires', () => {
  it('tous les ingrédients de recette référencent un aliment existant', () => {
    for (const r of baseRecipes) {
      for (const ing of r.ingredients) {
        expect(foodsById.has(ing.foodId), `${r.id} → ${ing.foodId}`).toBe(true)
      }
    }
  })
})

describe('recipeMacrosPerServing (§8.4)', () => {
  /* Ces tests nommaient deux recettes par leur identifiant (`salade-complete`,
     `shaker-matin`). Les bundles hebdomadaires réécrivent le catalogue : les deux ont
     été fusionnées le 02/12/2026 et les tests sont tombés avec elles, sans qu'aucune
     règle métier n'ait bougé. On teste désormais la FONCTION et des invariants qui ne
     dépendent d'aucun identifiant. */

  const poulet: Food = {
    id: 'x-poulet', label: 'Poulet test', category: 'proteines', state: 'cru',
    per100g: { kcal: 120, proteinG: 23, fatG: 2.6, carbsG: 0, fiberG: 0 },
  }
  const riz: Food = {
    id: 'x-riz', label: 'Riz test', category: 'feculents', state: 'cru',
    per100g: { kcal: 350, proteinG: 7, fatG: 1, carbsG: 78, fiberG: 1.4 },
  }
  const table = new Map<string, Food>([[poulet.id, poulet], [riz.id, riz]])
  const recette = {
    id: 'x', label: 'Test', slot: ['dejeuner'] as const, servings: 3,
    ingredients: [{ foodId: 'x-poulet', grams: 600 }, { foodId: 'x-riz', grams: 300 }],
    steps: ['…'],
  }

  it('somme les ingrédients puis divise par le nombre de portions', () => {
    const m = recipeMacrosPerServing(recette as never, table)
    // 600 g de poulet = 720 kcal ; 300 g de riz = 1050 ; total 1770 pour 3 portions.
    expect(m.kcal).toBeCloseTo(590, 0)
    expect(m.proteinG).toBeCloseTo(53, 0)
  })

  it('une recette à 1 portion n’est pas divisée', () => {
    const m = recipeMacrosPerServing({ ...recette, servings: 1 } as never, table)
    expect(m.kcal).toBeCloseTo(1770, 0)
  })

  it('ignore un ingrédient dont l’aliment est introuvable plutôt que de produire NaN', () => {
    const cassee = { ...recette, ingredients: [...recette.ingredients, { foodId: 'inconnu', grams: 100 }] }
    const m = recipeMacrosPerServing(cassee as never, table)
    expect(Number.isFinite(m.kcal)).toBe(true)
  })

  /* Invariant sur le catalogue RÉEL, sans nommer personne : une portion doit rester
     mangeable. C'est ce qui attrape une division par `servings` oubliée — le vrai défaut
     que les anciens tests cherchaient. */
  it('aucune portion du catalogue ne dépasse 1 200 kcal', () => {
    const hors = baseRecipes
      .map((r) => ({ id: r.id, kcal: recipeMacrosPerServing(r, foodsById).kcal }))
      .filter((x) => x.kcal > 1200)
    expect(hors, `portions hors limite : ${JSON.stringify(hors)}`).toEqual([])
  })

  it('chaque recette produit au moins une portion et des macros finies', () => {
    for (const r of baseRecipes) {
      expect(r.servings, r.id).toBeGreaterThan(0)
      const m = recipeMacrosPerServing(r, foodsById)
      expect(Number.isFinite(m.kcal) && Number.isFinite(m.proteinG), r.id).toBe(true)
    }
  })
})
