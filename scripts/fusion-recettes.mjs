// Fusion de recettes quasi jumelles, SANS perdre l'historique des services.
//
// LE PROBLÈME — 115 entrées pour 123 services : le catalogue produit presque une entrée
// neuve par repas servi, parce qu'une entrée naît dès que le légume change. La règle
// « jamais la même gamelle deux semaines d'affilée » devient inapplicable : les
// compteurs ne mesurent plus rien de réel.
//
// POURQUOI DES ALIAS ET PAS UNE SUPPRESSION SÈCHE — l'historique des services vit dans
// les versions successives de week.default.json (git), et 284 repas du dépôt privé
// portent un `fromRecipeId`. Supprimer un id le rendrait illisible dans les deux.
// `recipeAliases` conserve la correspondance : la rotation continue de compter, et une
// référence ancienne reste interprétable.
//
// L'APP N'A RIEN À CHANGER — elle résout les recettes par des Map locales construites
// sur la liste du catalogue, et retombe déjà sur l'identifiant quand le libellé manque.
//
// Usage :
//   node scripts/fusion-recettes.mjs <mapping.json>              → simulation (rien n'est écrit)
//   node scripts/fusion-recettes.mjs <mapping.json> --appliquer  → écrit recipes.json et week.default.json
//   … --supprimer <liste.json>                                   → suppression sèche en plus des fusions
//   … --journal <dossier/meals>                                  → contrôle des références réelles
//   … --supprimer-malgre-historique                              → passe outre le refus (voir plus bas)
//
// mapping.json : { "ancien-id": "id-canonique", ... }
// liste.json   : [ "id-a-supprimer", ... ]
//
// SUPPRESSION ET HISTORIQUE — une recette peut n'avoir JAMAIS été planifiée et avoir
// pourtant été mangée : « J'ai mangé ça » depuis l'onglet Recettes écrit un
// `fromRecipeId` sans que la recette figure dans aucune semaine. Le compteur de services
// (tiré de week.default.json) ne le voit pas ; le journal du dépôt privé, si.
// Le script refuse donc de supprimer une recette référencée par le journal, sauf
// --supprimer-malgre-historique. Passer outre est peu risqué — un MealItem porte TOUJOURS
// son propre libellé et ses macros figées, seul le pointeur devient pendant, et rien ne
// le relit — mais ça doit rester un geste conscient.

import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const DATA = join(HERE, '..', 'src', 'data')
const RECIPES = join(DATA, 'recipes.json')
const WEEK = join(DATA, 'week.default.json')

const mappingPath = process.argv[2]
const appliquer = process.argv.includes('--appliquer')
if (!mappingPath) {
  console.error('Usage : node scripts/fusion-recettes.mjs <mapping.json> [--appliquer]')
  process.exit(2)
}

const mapping = JSON.parse(readFileSync(mappingPath, 'utf8'))
const suppPath = (() => { const i = process.argv.indexOf('--supprimer'); return i >= 0 ? process.argv[i + 1] : null })()
const journalDir = (() => { const i = process.argv.indexOf('--journal'); return i >= 0 ? process.argv[i + 1] : null })()
const forcer = process.argv.includes('--supprimer-malgre-historique')
const aSupprimer = suppPath ? JSON.parse(readFileSync(suppPath, 'utf8')) : []
const doc = JSON.parse(readFileSync(RECIPES, 'utf8'))
const week = JSON.parse(readFileSync(WEEK, 'utf8'))
const byId = new Map(doc.recipes.map((r) => [r.id, r]))
const aliasExistants = doc.recipeAliases ?? {}

const erreurs = []
const avertissements = []

// ---- Contrôles avant tout ----
for (const [ancien, canon] of Object.entries(mapping)) {
  if (ancien === canon) erreurs.push(`${ancien} : pointe sur lui-même.`)
  if (!byId.has(ancien) && !aliasExistants[ancien]) erreurs.push(`${ancien} : inconnu du catalogue.`)
  if (!byId.has(canon)) erreurs.push(`${canon} : canonique inconnue du catalogue.`)
  if (mapping[canon]) erreurs.push(`${ancien} → ${canon}, mais ${canon} est lui-même fusionné : chaîne interdite.`)
}

// La semaine EN COURS ne doit pas perdre une recette sous les pieds de l'utilisateur.
const utiliseesCetteSemaine = new Set(
  (week.days ?? []).flatMap((d) => (d.meals ?? []).map((m) => m.recipeId).filter(Boolean)),
)
for (const ancien of Object.keys(mapping)) {
  if (utiliseesCetteSemaine.has(ancien))
    avertissements.push(`${ancien} est au menu de la semaine en cours — la référence sera réécrite vers ${mapping[ancien]}.`)
}

// ---- Suppressions sèches ----
for (const id of aSupprimer) {
  if (!byId.has(id)) erreurs.push(`suppression ${id} : inconnue du catalogue.`)
  if (mapping[id]) erreurs.push(`${id} : à la fois fusionnée et supprimée — choisis.`)
  if (Object.values(mapping).includes(id)) erreurs.push(`${id} : supprimée alors qu'elle sert de canonique à une fusion.`)
  if (utiliseesCetteSemaine.has(id)) erreurs.push(`${id} : au menu de la semaine en cours, suppression refusée.`)
}
// Références réelles du journal : invisibles du compteur de services.
let refsJournal = new Map()
if (journalDir) {
  for (const f of readdirSync(journalDir).filter((x) => x.endsWith('.json'))) {
    for (const r of JSON.parse(readFileSync(join(journalDir, f), 'utf8')).records ?? []) {
      if (r.deletedAt || !r.fromRecipeId) continue
      refsJournal.set(r.fromRecipeId, (refsJournal.get(r.fromRecipeId) ?? 0) + 1)
    }
  }
  for (const id of aSupprimer) {
    const n = refsJournal.get(id) ?? 0
    if (!n) continue
    const msg = `${id} : ${n} repas du journal y font référence (jamais planifiée, mais mangée).`
    if (forcer) avertissements.push(`${msg} Supprimée quand même (--supprimer-malgre-historique).`)
    else erreurs.push(`${msg} → --supprimer-malgre-historique pour passer outre.`)
  }
} else if (aSupprimer.length) {
  avertissements.push(
    'suppressions demandées SANS --journal : impossible de vérifier si ces recettes ont été mangées. ' +
      'Le compteur de services ne voit que les semaines planifiées.',
  )
}

// Écart nutritionnel entre fusionnées : au-delà, ce ne sont pas des variantes.
const foods = new Map(JSON.parse(readFileSync(join(DATA, 'foods.json'), 'utf8')).foods.map((f) => [f.id, f]))
function parPortion(r) {
  const t = { kcal: 0, proteinG: 0, fiberG: 0 }
  for (const i of r.ingredients) {
    const p = foods.get(i.foodId)?.per100g
    if (!p) continue
    t.kcal += (p.kcal * i.grams) / 100
    t.proteinG += (p.proteinG * i.grams) / 100
    t.fiberG += (p.fiberG * i.grams) / 100
  }
  return { kcal: t.kcal / r.servings, proteinG: t.proteinG / r.servings, fiberG: t.fiberG / r.servings }
}
for (const [ancien, canon] of Object.entries(mapping)) {
  const a = byId.get(ancien), c = byId.get(canon)
  if (!a || !c) continue
  const ma = parPortion(a), mc = parPortion(c)
  const dk = Math.abs(ma.kcal - mc.kcal), df = Math.abs(ma.fiberG - mc.fiberG)
  if (dk > 120 || df > 5)
    avertissements.push(
      `${ancien} → ${canon} : écart de ${dk.toFixed(0)} kcal et ${df.toFixed(1)} g de fibres par portion. ` +
        `Au-delà d'une variante de légume — vérifie que ce sont bien deux versions du même plat.`,
    )
}

if (erreurs.length) {
  console.log(`\n❌ REFUSÉ — ${erreurs.length} erreur(s) :\n`)
  for (const e of erreurs) console.log(`  • ${e}`)
  process.exit(1)
}

// ---- Résultat ----
const supprSet = new Set(aSupprimer)
const restantes = doc.recipes.filter((r) => !mapping[r.id] && !supprSet.has(r.id))
const nouveauxAlias = { ...aliasExistants }
for (const [ancien, canon] of Object.entries(mapping)) nouveauxAlias[ancien] = canon
// Un alias qui pointait vers une recette elle-même fusionnée suit la chaîne.
for (const [a, c] of Object.entries(nouveauxAlias)) if (mapping[c]) nouveauxAlias[a] = mapping[c]

let refsReecrites = 0
for (const d of week.days ?? []) {
  for (const m of d.meals ?? []) {
    if (m.recipeId && mapping[m.recipeId]) {
      m.recipeId = mapping[m.recipeId]
      refsReecrites++
    }
  }
}

console.log(`\nFusion : ${Object.keys(mapping).length} fusionnées, ${aSupprimer.length} supprimées → ${restantes.length} recettes restantes (sur ${doc.recipes.length}).`)
console.log(`Alias enregistrés : ${Object.keys(nouveauxAlias).length}`)
console.log(`Références réécrites dans la semaine en cours : ${refsReecrites}`)
if (avertissements.length) {
  console.log(`\n⚠️  ${avertissements.length} avertissement(s) :\n`)
  for (const w of avertissements) console.log(`  - ${w}`)
}
console.log('\nDétail :')
for (const [ancien, canon] of Object.entries(mapping)) {
  const a = byId.get(ancien), c = byId.get(canon)
  const d = a && c ? `${(parPortion(a).kcal - parPortion(c).kcal).toFixed(0)} kcal d'écart` : ''
  console.log(`  ${ancien.padEnd(44)} → ${canon.padEnd(40)} ${d}`)
}

if (!appliquer) {
  console.log('\n(simulation — rien n’a été écrit. Relance avec --appliquer.)')
  process.exit(0)
}

doc.recipes = restantes
doc.recipeAliases = Object.fromEntries(Object.entries(nouveauxAlias).sort())
writeFileSync(RECIPES, JSON.stringify(doc, null, 2) + '\n')
writeFileSync(WEEK, JSON.stringify(week, null, 2) + '\n')
console.log('\n✅ Appliqué : recipes.json et week.default.json réécrits.')
console.log('   Pense à relancer : npm test && node scripts/rotation-recettes.mjs')
