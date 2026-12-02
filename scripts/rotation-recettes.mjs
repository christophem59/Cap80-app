// Rotation réelle des recettes, reconstituée depuis l'historique git.
//
// POURQUOI UN SCRIPT PLUTÔT QU'UN CHAMP — on a envisagé de stocker `lastServedWeek`
// sur chaque recette. Mauvaise idée : ce serait une valeur à maintenir à la main, qui
// se désynchroniserait au premier bundle correctif (il y en a eu trois pour la seule
// S9). L'information est DÉJÀ là, dans les versions successives de week.default.json :
// on la lit, on ne la duplique pas.
//
// Usage :
//   node scripts/rotation-recettes.mjs            → classement par ancienneté de service
//   node scripts/rotation-recettes.mjs --jamais   → uniquement les recettes jamais servies
//   node scripts/rotation-recettes.mjs --csv      → sortie CSV

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const WEEK = 'src/data/week.default.json'
const git = (cmd) => execSync(`git ${cmd}`, { cwd: join(HERE, '..'), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })

// Chaque commit touchant week.default.json est une semaine injectée (ou corrigée).
const commits = git(`log --format="%H|%ad" --date=short --reverse -- ${WEEK}`).trim().split('\n').filter(Boolean)

const servi = new Map() // recipeId -> { semaine, date, fois }
const semaines = []
for (const ligne of commits) {
  const [sha, date] = ligne.split('|')
  let wk
  try {
    wk = JSON.parse(git(`show ${sha}:${WEEK}`))
  } catch {
    continue // version antérieure au format actuel
  }
  // Le numéro de semaine est dans la note ; sinon on retombe sur le rang du commit.
  const m = /S(\d+)/.exec(wk.note ?? '')
  const sem = m ? Number(m[1]) : semaines.length + 1
  // Un correctif réécrit la même semaine : on garde la DERNIÈRE version de chaque semaine.
  const vus = new Set()
  for (const d of wk.days ?? []) {
    for (const meal of d.meals ?? []) {
      if (meal.recipeId) vus.add(meal.recipeId)
    }
  }
  const dejaVue = semaines.find((s) => s.sem === sem)
  if (dejaVue) {
    // correctif : on remplace les recettes de cette semaine
    for (const [id, v] of servi) if (v.semaine === sem) servi.delete(id)
    dejaVue.recettes = vus
    dejaVue.date = date
  } else {
    semaines.push({ sem, date, recettes: vus })
  }
  for (const id of vus) {
    const p = servi.get(id)
    servi.set(id, { semaine: sem, date, fois: (p?.fois ?? 0) + (p?.semaine === sem ? 0 : 1) })
  }
}

const catalogue = JSON.parse(readFileSync(join(HERE, '..', 'src', 'data', 'recipes.json'), 'utf8')).recipes
const derniere = Math.max(...semaines.map((s) => s.sem))

const lignes = catalogue
  .map((r) => {
    const s = servi.get(r.id)
    return {
      id: r.id,
      label: r.label,
      derniereSemaine: s?.semaine ?? null,
      derniereDate: s?.date ?? null,
      semainesDepuis: s ? derniere - s.semaine : null,
      fois: s?.fois ?? 0,
    }
  })
  .sort((a, b) => {
    if (a.derniereSemaine === null && b.derniereSemaine === null) return a.label.localeCompare(b.label)
    if (a.derniereSemaine === null) return -1
    if (b.derniereSemaine === null) return 1
    return a.derniereSemaine - b.derniereSemaine
  })

const jamais = lignes.filter((l) => l.derniereSemaine === null)

if (process.argv.includes('--csv')) {
  console.log('id,label,derniereSemaine,derniereDate,semainesDepuis,foisServie')
  for (const l of process.argv.includes('--jamais') ? jamais : lignes)
    console.log(`${l.id},"${l.label.replace(/"/g, '""')}",${l.derniereSemaine ?? ''},${l.derniereDate ?? ''},${l.semainesDepuis ?? ''},${l.fois}`)
} else if (process.argv.includes('--jamais')) {
  console.log(`${jamais.length} recette(s) jamais servies sur ${catalogue.length} :\n`)
  for (const l of jamais) console.log(`  ${l.id.padEnd(42)} ${l.label}`)
} else {
  console.log(`${semaines.length} semaines injectées (S${semaines[0].sem} → S${derniere}), ${catalogue.length} recettes au catalogue.`)
  console.log(`Jamais servies : ${jamais.length}\n`)
  console.log('Dernier service, de la plus ancienne à la plus récente :\n')
  for (const l of lignes) {
    const q = l.derniereSemaine === null
      ? 'jamais'.padEnd(22)
      : `S${String(l.derniereSemaine).padEnd(3)} (${l.derniereDate}, il y a ${l.semainesDepuis} sem.)`.padEnd(22)
    console.log(`  ${q} ${String(l.fois).padStart(2)}× ${l.label}`)
  }
}
