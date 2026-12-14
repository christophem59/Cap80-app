// Validation d'un bundle hebdomadaire Cap80 AVANT application (§ injection recettes).
// Usage :  node scripts/validate-bundle.mjs <bundle.json> [--record]
//
// Rôle : « le validateur, c'est Claude Code ». On ne fait PAS l'import dans l'app ;
// ce script vérifie le fichier produit par Cowork, refuse s'il y a une incohérence,
// et n'écrit rien (sauf le hash d'idempotence avec --record, une fois le bundle appliqué).
//
// Contrôles :
//   1. Structure (foods/recipes/week/expectedTotals) et énumérations.
//   2. Références : chaque foodId/recipeId existe (catalogue actuel + bundle).
//   3. cookedFactor uniquement sur state 'cru'.
//   4. Règle légumes : catégorie 'legumes' sans « cru »/« cuit » au libellé → signalé.
//   5. Deux états (cru/cuit) à valeur per100g identique → alerte douce.
//   6. week présent ⇒ expectedTotals OBLIGATOIRE ; recalcul indépendant des totaux
//      par jour et comparaison à expectedTotals (refus + jour fautif + détail repas).
//   7. Idempotence : hash du bundle ; réappliquer le même est un no-op.

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { computeFoodsHash } from './foods-version.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DATA = join(HERE, '..', 'src', 'data')
const HASH_FILE = join(HERE, '.last-bundle.sha')

const CATEGORIES = ['legumes', 'fruits', 'proteines', 'laitiers', 'feculents', 'gras', 'epices', 'boissons', 'autre']
const STATES = ['cru', 'cuit', 'tel-quel']
const RECIPE_SLOTS = ['petit-dej', 'dejeuner', 'collation', 'diner']
const MEAL_SLOTS = [...RECIPE_SLOTS, 'extra']
/* Catégories de repas extérieur. Fermé à dessein : `MealLog.estimatedType` est une union
   TypeScript, donc une valeur hors liste serait un mensonge au typage — enregistrée sans
   erreur, puis invisible de tout regroupement par catégorie. */
const ESTIMATED_TYPES = ['sur-le-pouce', 'dejeuner-resto', 'resto-soir', 'apero-dinatoire', 'repas-amis', 'friterie']
const DAYS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche']

const errors = []
const warnings = []
/** Totaux recalculés par jour ; rempli plus bas, déclaré ici car `report()` peut être
 *  appelé tôt (empreinte de base incompatible). */
let dayComputed = []
const err = (m) => errors.push(m)
const warn = (m) => warnings.push(m)

// ---- Entrées ----
const bundlePath = process.argv[2]
const record = process.argv.includes('--record')
if (!bundlePath) {
  console.error('Usage : node scripts/validate-bundle.mjs <bundle.json> [--record]')
  process.exit(2)
}
const raw = readFileSync(bundlePath)
const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16)

if (!record && existsSync(HASH_FILE) && readFileSync(HASH_FILE, 'utf8').trim() === hash) {
  console.log(`Déjà importé (hash ${hash}) — aucune modification.`)
  process.exit(0)
}

let bundle
try {
  bundle = JSON.parse(raw.toString('utf8'))
} catch (e) {
  console.error('JSON invalide :', e.message)
  process.exit(1)
}

/* ---------------------------------------------------------------------------
   Normalisation des variantes de format.

   Les generateurs de bundle ne produisent pas tous exactement la forme canonique :
   certains ecrivent `perDay` en objet indexe par jour plutot qu'en tableau,
   `weekAverage` au lieu de `weekAvgKcal`, `day` au lieu de `label`, `servings` au lieu
   de `portions`, ou des creneaux plus bavards (`petit-dejeuner`, `dessert`).

   On les accepte ET on les SIGNALE, plutot que de planter ou de refuser : le contenu
   nutritionnel est la partie couteuse a refaire, le nommage des champs ne l'est pas.
   Chaque conversion produit un avertissement nommant la forme canonique, pour que la
   derive reste visible au lieu de s'installer.
   --------------------------------------------------------------------------- */

/* Creneaux de l'app. `dessert` et `accompagnement` n'en sont pas : ce sont des ROLES,
   et leur traduction depend du contexte.

   Dans la SEMAINE, un dessert occupe le creneau « extra » — c'est un repas en plus.
   Dans une RECETTE, « extra » n'existe pas : une recette declare ou elle peut servir, et
   un dessert se declare « collation ». C'est la meme convention que les avertissements
   deja emis par ce validateur. */
const SLOT_ALIAS_SEMAINE = {
  'petit-dejeuner': 'petit-dej',
  'petit-déjeuner': 'petit-dej',
  dessert: 'extra',
  accompagnement: 'dejeuner',
  gouter: 'collation',
}
const SLOT_ALIAS_RECETTE = {
  ...SLOT_ALIAS_SEMAINE,
  dessert: 'collation',
  extra: 'collation',
}

function normaliserBundle(b) {
  const vus = new Set()
  const signale = (m) => {
    if (!vus.has(m)) {
      vus.add(m)
      warn(m)
    }
  }

  // --- expectedTotals ---
  const et = b.expectedTotals
  if (et) {
    if (et.perDay && !Array.isArray(et.perDay)) {
      signale(
        'expectedTotals.perDay est un OBJET indexe par jour — converti en tableau. ' +
          'Forme canonique : [{ "label": "Lundi", "kcal": …, "proteinG": …, "fiberG": … }].',
      )
      et.perDay = Object.entries(et.perDay).map(([k, v]) => ({ ...v, label: canonJour(k) }))
    } else if (Array.isArray(et.perDay)) {
      for (const x of et.perDay) if (x.label) x.label = canonJour(x.label)
    }
    if (et.weekAverage) {
      signale(
        'expectedTotals.weekAverage — forme canonique : weekAvgKcal, weekAvgProteinG, weekAvgFiberG.',
      )
      et.weekAvgKcal ??= et.weekAverage.kcal
      et.weekAvgProteinG ??= et.weekAverage.proteinG
      et.weekAvgFiberG ??= et.weekAverage.fiberG
    }
    if (et.tolerances) {
      signale(
        'expectedTotals.tolerances — forme canonique : toleranceKcal, toleranceProteinG, toleranceFiberG.',
      )
      et.toleranceKcal ??= et.tolerances.kcal
      et.toleranceProteinG ??= et.tolerances.proteinG
      et.toleranceFiberG ??= et.tolerances.fiberG
    }
  }

  // --- week ---
  for (const d of b.week?.days ?? []) {
    if (d.label == null && d.day != null) {
      signale('week.days[].day — forme canonique : « label », avec la majuscule (« Lundi »).')
      d.label = d.day
    }
    if (d.label) {
      const canon = canonJour(d.label)
      if (canon !== d.label) {
        signale(
          `week.days[].label « ${d.label} » — l'app compare au jour courant avec une ` +
            'majuscule initiale ; sans elle, le jour ne s\'ouvre pas automatiquement.',
        )
        d.label = canon
      }
    }
    if (d.training != null && d.isTrainingDay == null) d.isTrainingDay = d.training
    for (const m of d.meals ?? []) {
      if (m.portions == null && m.servings != null) {
        signale('week.days[].meals[].servings — forme canonique : « portions ».')
        m.portions = m.servings
      }
      if (m.slot && SLOT_ALIAS_SEMAINE[m.slot]) {
        signale(
          `creneau « ${m.slot} » inconnu de l'app — converti en « ${SLOT_ALIAS_SEMAINE[m.slot]} ». ` +
            `Creneaux valides dans la semaine : ${MEAL_SLOTS.join(', ')}.`,
        )
        m.slot = SLOT_ALIAS_SEMAINE[m.slot]
      }
    }
  }

  // --- recipes : creneaux et ingredients en doublon ---
  for (const r of b.recipes ?? []) {
    if (Array.isArray(r.slot)) {
      const avant = r.slot.join(',')
      r.slot = [...new Set(r.slot.map((sl) => SLOT_ALIAS_RECETTE[sl] ?? sl))]
      if (r.slot.join(',') !== avant) {
        // Le motif de la traduction depend du creneau d'origine : un message generique
        // parlant de dessert pour un accompagnement serait trompeur.
        const pourquoi = avant.includes('dessert')
          ? 'au niveau recette un dessert se declare « collation » et se place en « extra » dans la semaine'
          : avant.includes('accompagnement')
            ? 'un accompagnement n\'est pas un creneau : il se declare sur le repas ou il sert'
            : `creneaux valides dans une recette : ${RECIPE_SLOTS.join(', ')}`
        signale(`recipes[${r.id}] : creneau(x) « ${avant} » traduit(s) en « ${r.slot.join(',')} » — ${pourquoi}.`)
      }
      for (const sl of r.slot) {
        if (!MEAL_SLOTS.includes(sl)) {
          signale(`recipes[${r.id}] : creneau « ${sl} » inconnu — verifier.`)
        }
      }
    }
    // Deux entrees pour le meme aliment : les totaux les additionnent bien, mais c'est
    // fragile a relire. On les fusionne et on le dit.
    const parId = new Map()
    let doublon = false
    for (const ing of r.ingredients ?? []) {
      if (parId.has(ing.foodId)) {
        parId.get(ing.foodId).grams += ing.grams
        doublon = true
      } else parId.set(ing.foodId, { ...ing })
    }
    if (doublon) {
      signale(
        `recipes[${r.id}] : le meme aliment apparait plusieurs fois — entrees fusionnees ` +
          '(les grammages sont additionnes, le total ne change pas).',
      )
      r.ingredients = [...parId.values()]
    }
  }
  return b
}

/** « lundi » → « Lundi ». L'app compare au jour courant, majuscule comprise. */
function canonJour(j) {
  if (typeof j !== 'string' || !j) return j
  return j.charAt(0).toUpperCase() + j.slice(1).toLowerCase()
}

const readData = (f) => JSON.parse(readFileSync(join(DATA, f), 'utf8'))
const foodsFile = readData('foods.json')
const baseFoods = foodsFile.foods
const baseRecipes = readData('recipes.json').recipes
/* Le plan de référence — et c'est tout le sujet.

   `plan.default.json` est la GRAINE d'une installation neuve, pas le programme de
   l'utilisateur. Le vrai plan vit dans `profile.json` du dépôt privé, et il diverge dès
   le premier recalibrage : depuis le 18/09/2026, la phase 2 y vaut 2350 kcal pendant
   que la graine porte toujours 2150. Comparer un bundle à la graine, c'était donc
   l'accuser d'un écart qui n'existait pas.

   On lit le profil réel quand on l'a (--profile <chemin>, ou CAP80_PROFILE), la graine
   sinon — et on DIT toujours lequel a servi. Un contrôle dont on ignore la référence
   ne vaut rien. */
const profileArg = (() => {
  const i = process.argv.indexOf('--profile')
  return i >= 0 ? process.argv[i + 1] : process.env.CAP80_PROFILE
})()
let basePlan
let planSource
/** Profil complet quand il est fourni : le BMR en a besoin (sexe, taille, naissance). */
let baseProfile = null
if (profileArg) {
  try {
    const env = JSON.parse(readFileSync(profileArg, 'utf8'))
    const prof = env.profile ?? env
    if (!prof?.plan?.phases) throw new Error('pas de plan.phases')
    basePlan = prof.plan
    baseProfile = prof
    planSource = `profil réel (${profileArg})`
  } catch (e) {
    err(`--profile « ${profileArg} » illisible : ${e.message}`)
    basePlan = readData('plan.default.json')
    planSource = 'plan par défaut (profil illisible)'
  }
} else if (process.argv.includes('--sans-profil')) {
  basePlan = readData('plan.default.json')
  planSource = 'plan par défaut (--sans-profil) — PAS le programme réel'
  warn(
    'validé SANS le profil réel : les cibles sont comparées à la graine du dépôt public, ' +
      "qui n'a pas suivi les recalibrages. À réserver aux tests.",
  )
} else {
  /* Refus volontaire. Un avertissement qu'on peut ignorer reproduit le problème le jour
     où l'option est oubliée : c'est exactement ce qui a coûté deux allers-retours en
     décembre 2026, quand la graine a servi de référence sans que personne ne le voie.
     Même logique que les champs inconnus — ce qui est ignoré en silence finit par
     coûter des semaines. */
  basePlan = readData('plan.default.json')
  planSource = 'AUCUN — validation refusée'
  err(
    'validation refusée : aucun profil fourni.\n' +
      '    → Un bundle de production se compare au programme RÉEL, pas à la graine du\n' +
      "      dépôt public, qui n'a pas suivi les recalibrages.\n" +
      '    → node scripts/validate-bundle.mjs <bundle> --profile <chemin/profile.json>\n' +
      '      (ou CAP80_PROFILE=<chemin>) ; --sans-profil pour un test, en connaissance de cause.',
  )
}

normaliserBundle(bundle)

/* ---- 0 bis. Champs inconnus : signalés, jamais silencieux ----

   Un champ hors contrat ne fait RIEN. Il passe la validation, puis l'étape
   d'application ne recopie que `foods`, `recipes` et `week` : tout le reste est perdu
   sans un mot. Le silence est pire qu'un refus, parce qu'il laisse croire que
   l'information est passée — un bundle portant `batches`, `estimatedType` ou
   `bmrKcal` ressortait « VALIDÉ », et rien n'en arrivait dans l'app.

   On avertit donc, sans bloquer : un champ en trop n'invalide pas les totaux, et
   refuser tout un bundle pour une clé inconnue serait disproportionné. */
const CONTRAT = {
  racine: ['foodsVersion', 'meta', 'target', 'foods', 'recipes', 'week', 'expectedTotals'],
  target: ['calendarWeek', 'phaseId', 'targetKcal', 'targetProteinG', 'targetFatG',
           'targetCarbsG', 'targetFiberMinG', 'referenceWeightKg', 'stepGoal'],
  food: ['id', 'label', 'category', 'state', 'per100g', 'cookedFactor', 'servings', 'barcode'],
  per100g: ['kcal', 'proteinG', 'fatG', 'carbsG', 'fiberG'],
  serving: ['label', 'grams'],
  recipe: ['id', 'label', 'slot', 'servings', 'prepMin', 'cookMin', 'batchFriendly',
           'cookedYieldG', 'ingredients', 'steps', 'tags'],
  ingredient: ['foodId', 'grams'],
  week: ['days', 'note'],
  day: ['label', 'meals', 'slots', 'isRestaurantDay'],
  meal: ['slot', 'recipeId', 'portions', 'foodId', 'grams', 'estimated', 'estimatedType', 'time', 'note'],
  estimated: ['kcal', 'proteinG', 'fiberG', 'fatG', 'carbsG'],
  expectedTotals: ['perDay', 'weekAvgKcal', 'weekAvgProteinG', 'weekAvgFiberG',
                   'toleranceKcal', 'toleranceProteinG', 'toleranceFiberG'],
  perDay: ['label', 'kcal', 'proteinG', 'fatG', 'carbsG', 'fiberG'],
}
function inconnus(obj, connus, ou) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return
  const sup = Object.keys(obj).filter((k) => !connus.includes(k))
  if (sup.length)
    warn(`${ou} : champ(s) hors contrat, IGNORÉ(S) à l'application — ${sup.map((k) => `« ${k} »`).join(', ')}.`)
}
inconnus(bundle, CONTRAT.racine, 'racine du bundle')
inconnus(bundle.target, CONTRAT.target, 'target')
for (const f of bundle.foods ?? []) {
  inconnus(f, CONTRAT.food, `foods[${f?.id ?? '?'}]`)
  inconnus(f?.per100g, CONTRAT.per100g, `foods[${f?.id ?? '?'}].per100g`)
  for (const sv of f?.servings ?? []) inconnus(sv, CONTRAT.serving, `foods[${f?.id ?? '?'}].servings[]`)
}
for (const r of bundle.recipes ?? []) {
  inconnus(r, CONTRAT.recipe, `recipes[${r?.id ?? '?'}]`)
  for (const i of r?.ingredients ?? []) inconnus(i, CONTRAT.ingredient, `recipes[${r?.id ?? '?'}].ingredients[]`)
}
inconnus(bundle.week, CONTRAT.week, 'week')
for (const d of bundle.week?.days ?? []) {
  inconnus(d, CONTRAT.day, `week.${d?.label ?? '?'}`)
  for (const m of d?.meals ?? []) {
    inconnus(m, CONTRAT.meal, `week.${d?.label ?? '?'}.meals[${m?.slot ?? '?'}]`)
    inconnus(m?.estimated, CONTRAT.estimated, `week.${d?.label ?? '?'}.meals[${m?.slot ?? '?'}].estimated`)
  }
}
inconnus(bundle.expectedTotals, CONTRAT.expectedTotals, 'expectedTotals')
for (const d of bundle.expectedTotals?.perDay ?? []) inconnus(d, CONTRAT.perDay, `expectedTotals.perDay[${d?.label ?? '?'}]`)

// ---- 0. Empreinte de la base d'aliments (AVANT tout contrôle de totaux) ----
// Un bundle calculé sur une base antérieure produirait des écarts caloriques
// indiagnosticables : on tranche ici, avec le bon message.
const currentFoodsVersion = computeFoodsHash(baseFoods)
if (foodsFile.version !== currentFoodsVersion) {
  err(
    `foods.json n'est pas estampillé : version déclarée « ${foodsFile.version ?? 'aucune'} », ` +
      `calculée « ${currentFoodsVersion} ». Lance : node scripts/foods-version.mjs --stamp`,
  )
}
// Tolérance de forme : `foodsVersion` accepté à la racine ou dans `meta`.
const declaredFoodsVersion = bundle.foodsVersion ?? bundle.meta?.foodsVersion
if (!declaredFoodsVersion) {
  warn(`bundle sans « foodsVersion » — impossible de vérifier la base utilisée (attendu : ${currentFoodsVersion}).`)
} else if (declaredFoodsVersion !== currentFoodsVersion) {
  err(
    `Bundle calculé sur une base d'aliments DIFFÉRENTE : bundle « ${declaredFoodsVersion} » ` +
      `vs base actuelle « ${currentFoodsVersion} ».\n` +
      "    → Ce n'est pas une erreur de calcul : régénère le bundle avec le foods.json à jour\n" +
      '      (https://raw.githubusercontent.com/christophem59/Cap80-app/main/src/data/foods.json).',
  )
  // Inutile de comparer des totaux calculés sur deux bases différentes.
  report()
}

// ---- Catalogue fusionné (base + bundle), pour résoudre les références ----
const foodsById = new Map(baseFoods.map((f) => [f.id, f]))
for (const f of bundle.foods ?? []) foodsById.set(f.id, f)
const recipesById = new Map(baseRecipes.map((r) => [r.id, r]))
for (const r of bundle.recipes ?? []) recipesById.set(r.id, r)

const isNum = (x) => typeof x === 'number' && Number.isFinite(x)

// ---- 1+3+4 : foods du bundle ----
for (const f of bundle.foods ?? []) {
  const at = `foods[${f?.id ?? '?'}]`
  if (!f.id || !f.label) err(`${at} : id et label requis.`)
  if (!CATEGORIES.includes(f.category)) err(`${at} : category invalide (${f.category}).`)
  if (!STATES.includes(f.state)) err(`${at} : state invalide (${f.state}) — attendu cru|cuit|tel-quel.`)
  const p = f.per100g ?? {}
  for (const k of ['kcal', 'proteinG', 'fatG', 'carbsG', 'fiberG']) {
    if (!isNum(p[k]) || p[k] < 0) err(`${at} : per100g.${k} manquant ou négatif.`)
  }
  if ('cookedFactor' in f && f.state !== 'cru') err(`${at} : cookedFactor interdit sur un aliment '${f.state}' (uniquement 'cru').`)
  if (f.category === 'legumes' && !/\bcrue?s?\b|\bcuite?s?\b/i.test(f.label)) {
    warn(`${at} : légume sans « cru »/« cuit » au libellé — vérifie l'état (${f.state}).`)
  }
}

// ---- 5 : cru/cuit à valeur identique (sur le catalogue fusionné) ----
const sig = (p) => `${p.kcal}|${p.proteinG}|${p.fatG}|${p.carbsG}|${p.fiberG}`
const cru = new Map(), cuit = new Map()
for (const f of foodsById.values()) {
  const base = f.id.replace(/-crus?$|-cuits?$|-crues?$|-cuites?$/i, '')
  if (f.state === 'cru') cru.set(base, f)
  if (f.state === 'cuit') cuit.set(base, f)
}
for (const [base, fc] of cru) {
  const fk = cuit.get(base)
  if (fk && sig(fc.per100g) === sig(fk.per100g)) {
    warn(`états cru/cuit à valeur identique : ${fc.id} et ${fk.id} — à vérifier.`)
  }
}

// ---- 1+2 : recipes du bundle ----
for (const r of bundle.recipes ?? []) {
  const at = `recipes[${r?.id ?? '?'}]`
  if (!r.id || !r.label) err(`${at} : id et label requis.`)
  // Tolérance de forme : slot accepté en chaîne unique, normalisé en tableau.
  //
  // La normalisation est ÉCRITE DANS r.slot, et pas seulement dans une variable locale.
  // Sans ça, le bundle passait la validation puis partait tel quel dans recipes.json, où
  // `Recipe.slot` est contractuellement un tableau : `RecipeView` fait `recipe.slot?.[0]`,
  // qui sur la chaîne « dejeuner » renvoie « d ». L'écran tentait alors d'écrire un repas
  // dans un créneau « d » et plantait sur `SLOT_LABELS['d'].toLowerCase()`.
  //
  // 'extra' n'existe pas au niveau recette (il sert à POSER le repas dans la semaine) :
  // on le retire avec un avertissement plutôt que de refuser tout le bundle.
  if (typeof r.slot === 'string') {
    warn(`${at} : slot donné en chaîne « ${r.slot} » — normalisé en tableau ["${r.slot}"], comme l'exige le format.`)
    r.slot = [r.slot]
  }
  let slots = r.slot
  if (Array.isArray(slots) && slots.includes('extra')) {
    warn(`${at} : slot « extra » retiré — au niveau recette, un dessert se déclare « collation » et se place en « extra » dans la semaine.`)
    slots = slots.filter((s) => s !== 'extra')
    r.slot = slots
  }
  if (!Array.isArray(slots) || slots.length === 0 || slots.some((s) => !RECIPE_SLOTS.includes(s)))
    err(`${at} : slot invalide (${JSON.stringify(r.slot)}) — attendu parmi ${RECIPE_SLOTS.join('|')}.`)
  if (!Number.isInteger(r.servings) || r.servings <= 0) err(`${at} : servings doit être un entier > 0.`)
  if ('cookedYieldG' in r && (!isNum(r.cookedYieldG) || r.cookedYieldG <= 0)) err(`${at} : cookedYieldG doit être un nombre > 0.`)
  if (!Array.isArray(r.ingredients) || r.ingredients.length === 0) err(`${at} : ingredients requis.`)

  /* Durees et batch cooking : signales, jamais bloquants. Ils ne portent aucune macro,
     l'app sait afficher une recette sans eux, et une duree inventee vaudrait moins que
     pas de duree du tout. Sur une recette DEJA connue, l'application conserve les
     valeurs en place — le bundle ne les efface pas en restant muet. */
  const absents = ['prepMin', 'cookMin', 'batchFriendly'].filter((k) => r[k] === undefined)
  if (absents.length) warn(`${at} : ${absents.join(', ')} non declare(s) — non affiche(s) dans l'app.`)
  for (const k of ['prepMin', 'cookMin']) {
    if (r[k] !== undefined && (!isNum(r[k]) || r[k] < 0)) err(`${at} : ${k} doit etre un nombre >= 0.`)
  }
  if (r.batchFriendly !== undefined && typeof r.batchFriendly !== 'boolean')
    err(`${at} : batchFriendly doit etre un booleen.`)

  /* Etapes : une recette sans instruction utilisable s'affiche, mais ne sert a rien en
     cuisine. Un mot isole (« Colin. », « Four. ») est le symptome d'un bundle genere
     sans les etapes — on le dit, plutot que de le decouvrir devant les fourneaux. */
  const etapes = Array.isArray(r.steps) ? r.steps : []
  if (!etapes.length) warn(`${at} : aucune etape.`)
  else if (etapes.join(' ').trim().split(/\s+/).length < 4)
    warn(`${at} : etapes reduites a « ${etapes.join(' ')} » — instructions probablement manquantes.`)

  for (const ing of r.ingredients ?? []) {
    if (!foodsById.has(ing.foodId)) err(`${at} : foodId introuvable « ${ing.foodId} » (ni catalogue ni bundle).`)
    if (!isNum(ing.grams) || ing.grams <= 0) err(`${at} : grams invalide pour « ${ing.foodId} ».`)
  }
}

// ---- Recalcul des macros ----
const ZERO = { kcal: 0, proteinG: 0, fiberG: 0 }
function recipePerServing(r) {
  let kcal = 0, prot = 0, fib = 0
  for (const ing of r.ingredients ?? []) {
    const f = foodsById.get(ing.foodId)
    if (!f) continue
    const factor = ing.grams / 100
    kcal += f.per100g.kcal * factor
    prot += f.per100g.proteinG * factor
    fib += f.per100g.fiberG * factor
  }
  const s = r.servings || 1
  return { kcal: kcal / s, proteinG: prot / s, fiberG: fib / s }
}
function mealMacros(m, dayLabel) {
  const at = `week ${dayLabel}`
  if (m.recipeId) {
    const r = recipesById.get(m.recipeId)
    if (!r) { err(`${at} : recipeId introuvable « ${m.recipeId} ».`); return ZERO }
    const per = recipePerServing(r)
    const q = m.portions ?? 1
    return { kcal: per.kcal * q, proteinG: per.proteinG * q, fiberG: per.fiberG * q }
  }
  if (m.foodId) {
    const f = foodsById.get(m.foodId)
    if (!f) { err(`${at} : foodId introuvable « ${m.foodId} ».`); return ZERO }
    if (!isNum(m.grams)) { err(`${at} : grams requis pour foodId « ${m.foodId} ».`); return ZERO }
    const factor = m.grams / 100
    return {
      kcal: f.per100g.kcal * factor,
      proteinG: f.per100g.proteinG * factor,
      fiberG: f.per100g.fiberG * factor,
    }
  }
  if (m.estimated) {
    if (!isNum(m.estimated.kcal) || !isNum(m.estimated.proteinG)) err(`${at} : estimated.kcal/proteinG requis.`)
    // Un repas estimé (restaurant) ne déclare pas ses fibres : comptées 0.
    return { kcal: m.estimated.kcal ?? 0, proteinG: m.estimated.proteinG ?? 0, fiberG: m.estimated.fiberG ?? 0 }
  }
  err(`${at} : un repas doit avoir recipeId, foodId(+grams) OU estimated.`)
  return ZERO
}

// ---- 6 : week + expectedTotals ----
if (bundle.week) {
  const days = bundle.week.days
  if (!Array.isArray(days) || days.length === 0) err('week.days vide.')
  if (!bundle.expectedTotals) err('week présent ⇒ expectedTotals OBLIGATOIRE (perDay + moyennes).')

  for (const d of days ?? []) {
    if (!DAYS.includes(d.label)) err(`week : jour « ${d.label} » invalide.`)
    // compat : ancien format slots {slot:recipeId}
    let meals = d.meals
    if (!meals && d.slots) meals = Object.entries(d.slots).map(([slot, recipeId]) => ({ slot, recipeId }))
    if (!Array.isArray(meals)) { err(`week ${d.label} : meals requis.`); meals = [] }
    let kcal = 0, prot = 0, fib = 0
    const details = []
    for (const m of meals) {
      if (m.slot && !MEAL_SLOTS.includes(m.slot)) err(`week ${d.label} : slot invalide « ${m.slot} ».`)
      if (m.estimatedType && !ESTIMATED_TYPES.includes(m.estimatedType))
        err(
          `week ${d.label} : estimatedType « ${m.estimatedType} » hors liste — attendu parmi ` +
            `${ESTIMATED_TYPES.join(' | ')}. Une valeur inconnue serait enregistrée puis invisible ` +
            `de tout regroupement par catégorie.`,
        )
      const mm = mealMacros(m, d.label)
      kcal += mm.kcal; prot += mm.proteinG; fib += mm.fiberG
      details.push({ desc: m.recipeId ?? m.foodId ?? (m.estimated ? 'estimé' : '?'), kcal: mm.kcal, prot: mm.proteinG })
    }
    /* Les quatre repas principaux doivent être couverts.

       `src/data/repas.test.ts` pose déjà cette règle, mais APRÈS application : un jour
       amputé passait donc le validateur, s'écrivait dans `week.default.json`, et ne se
       voyait qu'au rouge de la suite de tests — la semaine déjà réécrite. La S17 l'a
       montré, avec un samedi et un dimanche réduits au petit-déjeuner, soit 575 kcal
       chacun et une moyenne de semaine à 1 863 pour une cible à 2 350.

       Un jour sans déjeuner ni dîner n'est pas un jour « libre » : l'onglet Propositions
       n'affiche que ce qu'il trouve, et le reste s'improvise — exactement ce que le plan
       sert à éviter. Pour laisser un repas à l'extérieur, c'est `estimated` qu'il faut
       poser, avec ses macros figées, pas un trou. */
    const absents = RECIPE_SLOTS.filter((s) => !meals.some((m) => m.slot === s))
    if (absents.length)
      err(
        `week ${d.label} : repas manquant(s) — ${absents.join(', ')}.\n` +
          `    → Un jour couvre les quatre repas principaux. Pour un repas pris dehors, ` +
          `déclare un « estimated » (kcal + protéines au minimum), jamais un jour vide.`,
      )

    dayComputed.push({ label: d.label, kcal, proteinG: prot, fiberG: fib, meals: details })
  }

  // Comparaison à expectedTotals
  const et = bundle.expectedTotals
  if (et) {
    const tolK = et.toleranceKcal ?? 20
    const tolP = et.toleranceProteinG ?? 3
    const perDay = Array.isArray(et.perDay) ? et.perDay : []
    if (et.perDay && !Array.isArray(et.perDay)) err('expectedTotals.perDay : forme non reconnue.')
    const declByDay = new Map(perDay.map((x) => [x.label, x]))
    for (const dc of dayComputed) {
      const decl = declByDay.get(dc.label)
      if (!decl) { err(`expectedTotals.perDay manque le jour « ${dc.label} ».`); continue }
      const tolF = et.toleranceFiberG ?? 3
      const dk = Math.abs(dc.kcal - decl.kcal)
      const dp = Math.abs(dc.proteinG - decl.proteinG)
      const df = isNum(decl.fiberG) ? Math.abs(dc.fiberG - decl.fiberG) : 0
      if (dk > tolK || dp > tolP || df > tolF) {
        err(
          `Écart au-delà de la tolérance — ${dc.label} :\n` +
            `    kcal   : déclaré ${decl.kcal}  | calculé ${dc.kcal.toFixed(0)}  | écart ${(dc.kcal - decl.kcal).toFixed(0)} (tol ±${tolK})\n` +
            `    prot.  : déclaré ${decl.proteinG} | calculé ${dc.proteinG.toFixed(1)} | écart ${(dc.proteinG - decl.proteinG).toFixed(1)} (tol ±${tolP})\n` +
            (isNum(decl.fiberG)
              ? `    fibres : déclaré ${decl.fiberG} | calculé ${dc.fiberG.toFixed(1)} | écart ${(dc.fiberG - decl.fiberG).toFixed(1)} (tol ±${tolF})\n`
              : '') +
            '    détail repas : ' +
            dc.meals.map((x) => `${x.desc} (${x.kcal.toFixed(0)} kcal, P${x.prot.toFixed(1)})`).join(' · '),
        )
      }
      if (!isNum(decl.fiberG)) warn(`expectedTotals.perDay[${dc.label}] : fiberG absent — cible fibres non vérifiée (calculé ${dc.fiberG.toFixed(1)} g).`)
    }
    // Moyennes de la semaine
    const avgK = dayComputed.reduce((s, d) => s + d.kcal, 0) / (dayComputed.length || 1)
    const avgP = dayComputed.reduce((s, d) => s + d.proteinG, 0) / (dayComputed.length || 1)
    if (isNum(et.weekAvgKcal) && Math.abs(avgK - et.weekAvgKcal) > tolK)
      err(`Moyenne semaine kcal : déclaré ${et.weekAvgKcal} | calculé ${avgK.toFixed(0)} (tol ±${tolK}).`)
    if (isNum(et.weekAvgProteinG) && Math.abs(avgP - et.weekAvgProteinG) > tolP)
      err(`Moyenne semaine prot. : déclaré ${et.weekAvgProteinG} | calculé ${avgP.toFixed(1)} (tol ±${tolP}).`)
  }
}

// ---- Bloc `target` : cohérence avec le programme (signalé, jamais bloquant) ----
if (bundle.target) {
  const t = bundle.target
  const phase = (basePlan.phases ?? []).find((p) => p.id === t.phaseId)
  if (!phase) {
    warn(`target.phaseId « ${t.phaseId} » inconnu du plan par défaut — vérifie la phase visée.`)
  } else {
    if (isNum(t.calendarWeek)) {
      const end = phase.endCalendarWeek ?? Infinity
      if (t.calendarWeek < phase.startCalendarWeek || t.calendarWeek > end) {
        warn(
          `target : semaine ${t.calendarWeek} hors de la phase « ${phase.label} » ` +
            `(S${phase.startCalendarWeek}–${phase.endCalendarWeek ?? '∞'}).`,
        )
      }
    }
    /* Le bundle DÉCLARE ce qu'il croit, l'app VÉRIFIE contre ce qu'elle sait.
       Aucune de ces valeurs n'est importée : elles vivent déjà dans le profil, et le
       §6.9 pose qu'elles ne s'y écrivent jamais à la main. Les comparer est le seul
       usage honnête du bloc `target` — c'est ce qui attrape un bundle calculé sur une
       phase périmée, comme les six semaines qui ont visé « p1 » après le passage en
       phase 2. */
    const CIBLES = [
      ['targetKcal', 'targetKcal', phase.targetKcal, 'kcal'],
      ['targetProteinG', 'proteinG', phase.proteinG, 'g de protéines'],
      ['targetFatG', 'fatG', phase.fatG, 'g de lipides'],
      ['targetCarbsG', 'carbsG', phase.carbsG, 'g de glucides'],
      ['targetFiberMinG', 'fiberMinG', phase.fiberMinG, 'g de fibres'],
    ]
    /* Sens de lecture : sur les CIBLES, c'est le programme qui décide et le plan de
       l'app qui doit suivre. Un écart ne dit donc pas « le bundle est faux » mais
       « le plan n'a pas encore reçu la dernière décision ». Le message le formule
       ainsi, pour qu'on recale le plan au lieu de corriger le bundle. */
    const ecarts = []
    for (const [champBundle, champPhase, valeurPhase, unite] of CIBLES) {
      const v = t[champBundle]
      if (isNum(v) && isNum(valeurPhase) && v !== valeurPhase)
        ecarts.push(`${champPhase} ${valeurPhase} → ${v} ${unite}`)
    }
    /* Une cible d'ENTRETIEN se recalcule à l'entrée dans la phase, jamais à sa
       déclaration.

       Elle ne décrit rien d'autre que la dépense du moment : BMR du poids courant ×
       facteur d'activité. Écrite des mois à l'avance, elle fige un facteur qui aura
       bougé — c'est exactement ce qui est arrivé à `break2`, resté à 2 850 kcal (calcul
       au facteur 1,55) alors que 1,40 donne 2 630. Appliquée telle quelle, la pause
       aurait surnourri de 220 kcal/jour, soit près de 1,6 kg sur une semaine censée
       laisser le poids immobile.

       Le contrôle ne tombe qu'au moment utile : quand un bundle vise cette phase. Le
       poids retenu est `targetWeightAtEndKg` — en entretien le poids ne bouge pas, donc
       le jalon de fin vaut aussi le poids d'entrée. */
    if (phase.kind === 'maintenance' && baseProfile) {
      const { heightCm, birthYear, sex, activityFactor } = baseProfile
      const kg = phase.targetWeightAtEndKg
      if ([heightCm, birthYear, kg, activityFactor].every((x) => typeof x === 'number')) {
        const age = new Date().getFullYear() - birthYear
        const bmr = 10 * kg + 6.25 * heightCm - 5 * age + (sex === 'female' ? -161 : 5)
        const attendu = bmr * activityFactor
        if (isNum(phase.targetKcal) && Math.abs(phase.targetKcal - attendu) > 150) {
          err(
            `Phase d'entretien « ${phase.label} » : cible ${phase.targetKcal} kcal, ` +
              `dépense calculée ${attendu.toFixed(0)} (BMR ${bmr.toFixed(0)} à ${kg} kg × ` +
              `facteur ${activityFactor}) — écart ${Math.abs(phase.targetKcal - attendu).toFixed(0)}.\n` +
              `    → Une cible d'entretien se recalcule à l'entrée dans la phase. Celle-ci ` +
              `porte un facteur périmé : corrige le PROFIL, pas le bundle.`,
          )
        }
      }
    }

    const butPas = basePlan.stepGoals?.[phase.id]
    if (isNum(t.stepGoal) && isNum(butPas) && t.stepGoal !== butPas)
      ecarts.push(`pas ${butPas} → ${t.stepGoal}`)
    if (ecarts.length)
      warn(
        `« ${phase.label} » : le plan n'a pas suivi la dernière décision de programme — ` +
          `à recaler ${ecarts.join(', ')}.\n` +
          `    → Le bundle n'est pas en cause : ce sont les cibles de l'app qu'il faut mettre à jour.`,
      )
  }
  // Les moyennes réelles doivent rester proches de la cible annoncée.
  if (isNum(t.targetKcal) && dayComputed.length) {
    const avg = dayComputed.reduce((s, d) => s + d.kcal, 0) / dayComputed.length
    /* Deux seuils, parce qu'un écart de moyenne ne veut pas dire la même chose selon
       son ampleur. Jusqu'à 300 kcal/jour, c'est la respiration normale d'une semaine
       (un repas dehors, un batch qui tombe juste). Au-delà, ce sont 2 100 kcal sur la
       semaine, soit près de 300 g de poids : la semaine ne décrit plus la phase que le
       programme a décidée, et l'appliquer reviendrait à changer la cible en douce. */
    const ecart = Math.abs(avg - t.targetKcal)
    if (ecart > 300)
      err(
        `Moyenne calculée ${avg.toFixed(0)} kcal vs cible ${t.targetKcal} ` +
          `(écart ${ecart.toFixed(0)}/jour, soit ${(ecart * 7).toFixed(0)} kcal sur la semaine).\n` +
          `    → La semaine ne suit plus la phase décidée. Corrige le bundle, ou fais ` +
          `changer la cible dans le programme — pas l'un en croyant faire l'autre.`,
      )
    else if (ecart > 150)
      warn(`Moyenne calculée ${avg.toFixed(0)} kcal vs cible ${t.targetKcal} (écart > 150).`)
  }
} else if (bundle.week) {
  warn('bundle sans bloc « target » — semaine/phase visée non déclarée (recommandé).')
}

report()

// ---- Rapport ----
function report() {
  console.log(`\nBundle : ${bundlePath}  (hash ${hash})`)
  console.log(
    `Contenu : ${(bundle.foods ?? []).length} aliment(s), ${(bundle.recipes ?? []).length} recette(s), ` +
      `${bundle.week ? (bundle.week.days ?? []).length + ' jour(s)' : 'pas de semaine'}.`,
  )
  console.log(`Base d'aliments : ${currentFoodsVersion}${declaredFoodsVersion ? ` (bundle : ${declaredFoodsVersion})` : ''}`)
  if (bundle.target) {
    const t = bundle.target
    console.log(`Cible déclarée : S${t.calendarWeek ?? '?'} · ${t.phaseId ?? '?'} · ${t.targetKcal ?? '?'} kcal · P${t.targetProteinG ?? '?'}`)
    console.log(`Plan comparé   : ${planSource}`)
  }

  if (warnings.length) {
    console.log(`\n⚠️  ${warnings.length} avertissement(s) (non bloquant) :`)
    for (const w of warnings) console.log('  - ' + w)
  }

  if (errors.length) {
    console.log(`\n❌ REFUSÉ — ${errors.length} erreur(s), rien ne sera appliqué :\n`)
    for (const e of errors) console.log('  • ' + e)
    process.exit(1)
  }

  if (bundle.week) {
    console.log('\nTotaux recalculés par jour :')
    for (const d of dayComputed)
      console.log(
        `  ${d.label.padEnd(9)} ${d.kcal.toFixed(0).padStart(5)} kcal  P${d.proteinG.toFixed(0).padStart(3)}  F${d.fiberG.toFixed(0).padStart(3)}`,
      )
  }
  console.log('\n✅ VALIDÉ — cohérent, prêt à appliquer.')
  if (record) {
    writeFileSync(HASH_FILE, hash + '\n')
    console.log(`Hash enregistré (${hash}) : ce bundle est marqué comme appliqué.`)
  }
  process.exit(0)
}
