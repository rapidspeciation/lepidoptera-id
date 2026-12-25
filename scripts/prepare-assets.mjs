#!/usr/bin/env node
/**
 * Prepare all static offline assets for Lepidoptera ID:
 * - Leaves public/icons/ alone: the Urania leilus icon files are finished artwork, not generated here.
 * - Copies geo_prior (meta.json.gz, world.bin.gz, country_presence.json), countries.json, taxonomy.json,
 *   leaf_merges.json, taxon_name_map.json, taxon_links.json.
 * - Builds compact public/data/taxon_vocab.json (~15,300 model species/subspecies + genera + aliases).
 * - Copies the native bilingual Confirmar bundle (confirmar_native_guides.json, 369 language-neutral step
 *   panels and 91 shared preview strips) plus confirmar_visual_manifest.json, and builds
 *   public/confirmar/confirmar_taxonomy_index.json. `--confirmar-only` runs just this step.
 * - Generates public/data/confirmar_field_notes.json (5 audited PILOT10 bilingual field-audit cautions).
 * - Copies all 154 pre-cropped wing-only museum WebPs renamed to opaque `<slug>-<sha8>.webp` with ZERO CAM IDs
 *   and writes sanitized public/data/museum_wings/index.json.
 * - Generates metadata-only public/data/field_exemplars.json (verified iNat S3 URLs + CC/PD licenses, 0 raw JPEGs).
 * - Copies DINOv3-LICENSE.txt exact file and writes THIRD-PARTY.txt.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')

function resolveWorkRoot() {
  if (process.env.LEP_WORK_ROOT) return resolve(process.env.LEP_WORK_ROOT)
  try {
    const commonDir = execFileSync('git', ['-C', ROOT, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (commonDir) {
      const absCommon = resolve(ROOT, commonDir)
      const mainRepo = dirname(absCommon)
      const candidate = resolve(mainRepo, '..')
      if (existsSync(join(candidate, 'ithomiini_database'))) {
        return candidate
      }
    }
  } catch {
    /* fall back to parent directory */
  }
  return resolve(ROOT, '..')
}

const WORK_ROOT = resolveWorkRoot()

const SRC_ITHOMIINI = join(WORK_ROOT, 'ithomiini_database')
const SRC_GALLERY = join(WORK_ROOT, 'shiny-wings-gallery')
const SRC_WINGS = join(WORK_ROOT, 'WingsClassificator')
const SRC_HEAD_JSON = existsSync(
  join(WORK_ROOT, 'offline_fusion_20261126/release_artifacts/head_6fa6ab78.json'),
)
  ? join(WORK_ROOT, 'offline_fusion_20261126/release_artifacts/head_6fa6ab78.json')
  : join(
      SRC_WINGS,
      'reports/wingseg_next_20261103/step5_20261104T125825Z/offline_export/head_6fa6ab78/head_6fa6ab78.json',
    )

const PUBLIC = join(ROOT, 'public')
const DATA = join(PUBLIC, 'data')
const CONFIRMAR = join(PUBLIC, 'confirmar')
const LICENSES = join(PUBLIC, 'licenses')

const CAM_REGEX = /CAM[\s_-]?\d{5,7}/i

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function slugifyTaxon(taxon) {
  return String(taxon)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function licenseUrlFor(code) {
  const map = {
    'CC-BY': 'https://creativecommons.org/licenses/by/4.0/',
    'CC-BY-SA': 'https://creativecommons.org/licenses/by-sa/4.0/',
    'CC-BY-NC': 'https://creativecommons.org/licenses/by-nc/4.0/',
    'CC-BY-NC-SA': 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
    'CC-BY-ND': 'https://creativecommons.org/licenses/by-nd/4.0/',
    'CC-BY-NC-ND': 'https://creativecommons.org/licenses/by-nc-nd/4.0/',
    CC0: 'https://creativecommons.org/publicdomain/zero/1.0/',
    PD: 'https://creativecommons.org/publicdomain/mark/1.0/',
  }
  return map[code] || null
}

function classifySurface(viewBadgeEn) {
  const v = String(viewBadgeEn || '').trim().toLowerCase()
  const caution = /caution/.test(v)
  if (v.includes('dorsal males') || v.includes('males')) {
    return { surface: 'restricted', surfaceCaution: true }
  }
  const hasUpper = v.includes('upperside') || v.includes('dorsal')
  const hasLower = v.includes('underside') || v.includes('ventral')
  if (hasUpper && hasLower) {
    return { surface: 'both', surfaceCaution: caution }
  }
  if (hasLower) {
    return { surface: 'under', surfaceCaution: caution }
  }
  if (hasUpper) {
    return { surface: 'upper', surfaceCaution: caution }
  }
  return { surface: 'both', surfaceCaution: caution }
}

const TRIBE_TO_SUBFAMILY = {
  Heliconiini: 'Heliconiinae',
  Brassolini: 'Satyrinae',
  Morphini: 'Satyrinae',
  Pronophilini: 'Satyrinae',
  Ithomiini: 'Danainae',
  Ageroniini: 'Biblidinae',
  Callicorini: 'Biblidinae',
  Catonephelini: 'Biblidinae',
  Nymphalini: 'Nymphalinae',
  Melitaeini: 'Nymphalinae',
  Limenitini: 'Limenitidinae',
  Preponini: 'Charaxinae',
}

const SUBFAMILY_DEFAULT_TRIBE = {
  Dismorphiinae: 'Dismorphiini',
}

function resolveSpeciesTax(species, taxonomy) {
  const spNorm = String(species || '').trim().split(/\s+/).slice(0, 2).join(' ')
  const rec = taxonomy?.species?.[spNorm]
  if (!rec) throw new Error(`Species missing from taxonomy.json: ${species}`)
  const [trIdx, sfIdx] = rec
  let tribe = trIdx >= 0 ? taxonomy.tribes[trIdx] : null
  let subfamily = sfIdx >= 0 ? taxonomy.subfamilies[sfIdx] : null
  if (!subfamily && tribe) subfamily = TRIBE_TO_SUBFAMILY[tribe] || null
  if (!tribe && subfamily) tribe = SUBFAMILY_DEFAULT_TRIBE[subfamily] || null
  if (!subfamily || !tribe) {
    throw new Error(`Could not resolve subfamily/tribe for ${species} (${JSON.stringify(rec)})`)
  }
  return { subfamily, tribe }
}

function copyCoreData() {
  ensureDir(join(DATA, 'geo_prior'))
  const copies = [
    [
      join(SRC_GALLERY, 'public/data/geo_prior/meta.json.gz'),
      join(DATA, 'geo_prior/meta.json.gz'),
    ],
    [
      join(SRC_GALLERY, 'public/data/geo_prior/tiles/world.bin.gz'),
      join(DATA, 'geo_prior/world.bin.gz'),
    ],
    [
      join(SRC_GALLERY, 'public/data/geo_prior/country_presence.json'),
      join(DATA, 'geo_prior/country_presence.json'),
    ],
    [
      join(SRC_GALLERY, 'public/data/taxon_name_map.json'),
      join(DATA, 'taxon_name_map.json'),
    ],
    [
      join(SRC_GALLERY, 'public/data/taxon_links.json'),
      join(DATA, 'taxon_links.json'),
    ],
    [
      join(SRC_ITHOMIINI, 'frontend/public/identificar/countries.json'),
      join(DATA, 'countries.json'),
    ],
    [
      join(SRC_ITHOMIINI, 'tools/identifier/taxonomy_6fa6ab78.json'),
      join(DATA, 'taxonomy.json'),
    ],
    [
      join(SRC_ITHOMIINI, 'tools/identifier/leaf_merges_6fa6ab78.json'),
      join(DATA, 'leaf_merges.json'),
    ],
  ]
  for (const [src, dst] of copies) {
    if (!existsSync(src)) throw new Error(`Missing required source asset: ${src}`)
    ensureDir(dirname(dst))
    copyFileSync(src, dst)
  }
  console.log(`Copied ${copies.length} core data files`)
}

function buildTaxonVocab() {
  if (!existsSync(SRC_HEAD_JSON)) throw new Error(`Missing head_6fa6ab78.json: ${SRC_HEAD_JSON}`)
  const head = JSON.parse(readFileSync(SRC_HEAD_JSON, 'utf8'))
  const mergesDoc = JSON.parse(readFileSync(join(DATA, 'leaf_merges.json'), 'utf8'))
  const nameMap = JSON.parse(readFileSync(join(DATA, 'taxon_name_map.json'), 'utf8'))
  const taxonomy = JSON.parse(readFileSync(join(DATA, 'taxonomy.json'), 'utf8'))

  const merges = mergesDoc.merges || {}
  const spMap = nameMap.species || {}
  const lfMap = nameMap.leaves || {}

  const canonical = (name) => {
    const t = String(name || '').trim().replace(/\s+/g, ' ')
    if (Object.hasOwn(lfMap, t)) return lfMap[t]
    if (Object.hasOwn(spMap, t)) return spMap[t]
    const parts = t.split(' ')
    if (parts.length >= 3) {
      const sp = `${parts[0]} ${parts[1]}`
      if (Object.hasOwn(spMap, sp)) return `${spMap[sp]} ${parts.slice(2).join(' ')}`
    }
    return t
  }

  const leafSet = new Set()
  const speciesSet = new Set()
  const genusSet = new Set()

  for (const rawLeaf of head.leaves || []) {
    const merged = Object.hasOwn(merges, rawLeaf) ? merges[rawLeaf] : rawLeaf
    const canon = canonical(merged)
    if (!canon || CAM_REGEX.test(canon)) continue
    leafSet.add(canon)
    const parts = canon.split(' ')
    if (parts.length >= 1) genusSet.add(parts[0])
    if (parts.length >= 2) speciesSet.add(`${parts[0]} ${parts[1]}`)
  }

  const leaves = [...leafSet].sort()
  const species = [...speciesSet].sort()
  const genera = [...genusSet].sort()

  const aliases = {}
  for (const [oldName, newName] of Object.entries({ ...spMap, ...lfMap })) {
    if (!oldName || !newName || oldName === newName) continue
    if (CAM_REGEX.test(oldName) || CAM_REGEX.test(newName)) continue
    aliases[oldName] = newName
  }

  const vocab = {
    schema: 'lepidoptera-id-taxon-vocab/1',
    counts: {
      leaves: leaves.length,
      species: species.length,
      subspecies: leaves.filter((l) => l.split(' ').length >= 3).length,
      genera: genera.length,
      tribes: (taxonomy.tribes || []).length,
      subfamilies: (taxonomy.subfamilies || []).length,
      aliases: Object.keys(aliases).length,
    },
    genera,
    leaves,
    aliases,
  }
  writeFileSync(join(DATA, 'taxon_vocab.json'), `${JSON.stringify(vocab)}\n`)
  console.log(
    `Built taxon_vocab.json (${vocab.counts.leaves} leaves, ${vocab.counts.species} species, ${vocab.counts.genera} genera, ${vocab.counts.aliases} aliases)`,
  )
}

function prepareConfirmar() {
  const srcConf = join(SRC_ITHOMIINI, 'frontend/public/identificar/confirmar')
  const srcCatalog = join(srcConf, 'confirmar_guides_catalog.json')
  const srcInv = join(
    SRC_WINGS,
    'reports/confirmar_pointers_broad_sex_20261215/confirmar_audit/confirmar_74_inventory.json',
  )
  const srcNative = join(srcConf, 'native')

  const manifestRaw = JSON.parse(readFileSync(join(srcConf, 'confirmar_visual_manifest.json'), 'utf8'))
  // Routing data only: the full-page EN/ES plates it lists upstream are not shipped here.
  const activeCardIds = []
  for (const pair of Object.values(manifestRaw.pairs || {})) {
    for (const route of pair.routes || []) {
      delete route.assets
      if (route.status === 'active' && route.card_id) activeCardIds.push(route.card_id)
    }
  }
  for (const key of ['assets_total', 'source_png_bytes', 'webp_bytes']) delete manifestRaw.counts?.[key]
  writeFileSync(
    join(CONFIRMAR, 'confirmar_visual_manifest.json'),
    `${JSON.stringify(manifestRaw, null, 2)}\n`,
  )

  const nativeText = readFileSync(join(srcNative, 'confirmar_native_guides.json'), 'utf8')
  const native = JSON.parse(nativeText)
  if (native.schema !== 'confirmar-native-guides/1') throw new Error(`Unexpected native schema: ${native.schema}`)
  if (CAM_REGEX.test(nativeText)) throw new Error('CAM ID in confirmar_native_guides.json')
  const missing = activeCardIds.filter((id) => !native.guides[id])
  if (missing.length || Object.keys(native.guides).length !== activeCardIds.length) {
    throw new Error(`Native guides do not match the ${activeCardIds.length} active cards (missing: ${missing.join(', ')})`)
  }
  writeFileSync(join(CONFIRMAR, 'confirmar_native_guides.json'), nativeText)

  const images = { panels: new Map(), thumbs: new Map() }
  for (const guide of Object.values(native.guides)) {
    images.thumbs.set(basename(guide.thumb.path), guide.thumb.sha256)
    for (const step of guide.steps) {
      for (const panel of step.panels) images.panels.set(basename(panel.path), panel.sha256)
    }
  }
  for (const [dir, files] of Object.entries(images)) {
    const dstDir = join(CONFIRMAR, dir)
    ensureDir(dstDir)
    for (const existing of readdirSync(dstDir)) {
      if (existing.endsWith('.webp') && !files.has(existing)) rmSync(join(dstDir, existing), { force: true })
    }
    for (const [file, sha256] of files) {
      if (CAM_REGEX.test(file)) throw new Error(`CAM ID in Confirmar filename: ${file}`)
      const buf = readFileSync(join(srcNative, dir, file))
      if (createHash('sha256').update(buf).digest('hex') !== sha256) throw new Error(`SHA-256 mismatch: ${dir}/${file}`)
      writeFileSync(join(dstDir, file), buf)
    }
  }

  // Build confirmar_taxonomy_index.json dynamically from manifest + confirmar_guides_catalog.json (preferred) / inventory / taxonomy.json
  const invByCardId = new Map()
  if (existsSync(srcInv)) {
    const inv = JSON.parse(readFileSync(srcInv, 'utf8'))
    for (const c of inv.cards || []) {
      if (c?.card_id) invByCardId.set(c.card_id, c)
    }
  }
  if (existsSync(srcCatalog)) {
    const cat = JSON.parse(readFileSync(srcCatalog, 'utf8'))
    for (const g of cat.guides || []) {
      if (!g?.card_id) continue
      const prev = invByCardId.get(g.card_id) || {}
      invByCardId.set(g.card_id, {
        ...prev,
        card_id: g.card_id,
        species_a: g.species_a ?? prev.species_a,
        species_b: g.species_b ?? prev.species_b,
        subfamily: g.subfamily ?? prev.subfamily,
        tribe: g.tribe ?? prev.tribe,
        subfamily_a: g.subfamily_a ?? g.subfamily ?? prev.subfamily_a,
        tribe_a: g.tribe_a ?? g.tribe ?? prev.tribe_a,
        subfamily_b: g.subfamily_b ?? g.subfamily ?? prev.subfamily_b,
        tribe_b: g.tribe_b ?? g.tribe ?? prev.tribe_b,
        view_badge_en: g.en?.view_badge ?? prev.view_badge_en,
        view_badge_es: g.es?.view_badge ?? prev.view_badge_es,
        en_width: g.assets?.en?.width ?? prev.en_width,
        en_height: g.assets?.en?.height ?? prev.en_height,
        es_width: g.assets?.es?.width ?? prev.es_width,
        es_height: g.assets?.es?.height ?? prev.es_height,
      })
    }
  }
  const taxonomy = JSON.parse(readFileSync(join(DATA, 'taxonomy.json'), 'utf8'))
  const activeRoutes = []
  for (const pair of Object.values(manifestRaw.pairs || {})) {
    for (const route of pair.routes || []) {
      if (route.status === 'active' && route.card_id) {
        activeRoutes.push({ pair, route })
      }
    }
  }

  const cards = []
  const subfamiliesSet = new Set()
  const tribesSet = new Set()
  const generaSet = new Set()
  const speciesSet = new Set()
  let crossGenus = 0
  let crossSubfamily = 0

  // tree[subfamily][tribe][genus] = Set(card_id)
  const treeMap = new Map()
  const addTree = (subfamily, tribe, genus, cardId) => {
    const sf = subfamily || 'Other'
    const tr = tribe || 'Other'
    const ge = genus || 'Other'
    subfamiliesSet.add(sf)
    tribesSet.add(tr)
    generaSet.add(ge)
    if (!treeMap.has(sf)) treeMap.set(sf, new Map())
    const tMap = treeMap.get(sf)
    if (!tMap.has(tr)) tMap.set(tr, new Map())
    const gMap = tMap.get(tr)
    if (!gMap.has(ge)) gMap.set(ge, new Set())
    gMap.get(ge).add(cardId)
  }

  for (const { pair, route } of activeRoutes) {
    const cardId = route.card_id
    const c = invByCardId.get(cardId)
    const speciesA = c?.species_a || pair.species_a
    const speciesB = c?.species_b || pair.species_b
    const genusA = String(route.taxon_a || speciesA).split(/\s+/)[0]
    const genusB = String(route.taxon_b || speciesB).split(/\s+/)[0]
    const taxA = c ? { subfamily: c.subfamily_a || c.subfamily, tribe: c.tribe_a || c.tribe } : resolveSpeciesTax(speciesA, taxonomy)
    const taxB = c ? { subfamily: c.subfamily_b || c.subfamily, tribe: c.tribe_b || c.tribe } : resolveSpeciesTax(speciesB, taxonomy)
    const sfA = taxA.subfamily
    const trA = taxA.tribe
    const sfB = taxB.subfamily
    const trB = taxB.tribe
    const isCrossGenus = genusA !== genusB
    const isCrossSubfamily = sfA !== sfB
    if (isCrossGenus) crossGenus++
    if (isCrossSubfamily) crossSubfamily++

    speciesSet.add(speciesA)
    speciesSet.add(speciesB)
    addTree(sfA, trA, genusA, cardId)
    addTree(sfB, trB, genusB, cardId)

    const { surface, surfaceCaution } = classifySurface(route.view_badge_en || c?.view_badge_en)
    const panels = native.guides[cardId].steps.flatMap((step) => step.panels)

    const aliases = [
      ...(route.subspecies_a_aliases || []),
      ...(route.subspecies_b_aliases || []),
    ].filter((a) => !CAM_REGEX.test(a))

    cards.push({
      cardId,
      pairId: pair.pair_id,
      wave: pair.wave,
      speciesA,
      speciesB,
      taxonA: route.taxon_a,
      taxonB: route.taxon_b,
      genusA,
      genusB,
      subfamilyA: sfA,
      subfamilyB: sfB,
      tribeA: trA,
      tribeB: trB,
      crossGenus: isCrossGenus,
      crossSubfamily: isCrossSubfamily,
      regionBucket: route.region_bucket,
      sideAndes: route.side_andes,
      regionEn: route.region_en,
      regionEs: route.region_es,
      regionDetailEn: route.region_detail_en || null,
      regionDetailEs: route.region_detail_es || null,
      viewBadgeEn: route.view_badge_en || c?.view_badge_en || null,
      viewBadgeEs: route.view_badge_es || c?.view_badge_es || null,
      surface,
      surfaceCaution,
      aliases,
      thumb: native.guides[cardId].thumb.path,
      panels: panels.length,
      panelBytes: panels.reduce((sum, p) => sum + p.bytes, 0),
      panelPaths: panels.map((p) => p.path),
    })
  }

  // Sort tree deterministically (Danainae/Ithomiini first or by card count descending, then name)
  const tree = [...treeMap.entries()]
    .map(([subfamily, tMap]) => {
      const tribes = [...tMap.entries()]
        .map(([tribe, gMap]) => {
          const genera = [...gMap.entries()]
            .map(([genus, idSet]) => ({
              genus,
              cardIds: [...idSet].sort(),
              count: idSet.size,
            }))
            .sort((a, b) => b.count - a.count || a.genus.localeCompare(b.genus))
          const tribeCardIds = new Set()
          for (const g of genera) for (const id of g.cardIds) tribeCardIds.add(id)
          return { tribe, count: tribeCardIds.size, genera }
        })
        .sort((a, b) => b.count - a.count || a.tribe.localeCompare(b.tribe))
      const sfCardIds = new Set()
      for (const tr of tribes) for (const g of tr.genera) for (const id of g.cardIds) sfCardIds.add(id)
      return { subfamily, count: sfCardIds.size, tribes }
    })
    .sort((a, b) => b.count - a.count || a.subfamily.localeCompare(b.subfamily))

  const taxonomyIndex = {
    schema: 'lepidoptera-id-confirmar-taxonomy/1',
    counts: {
      cards: cards.length,
      pairs: new Set(cards.map((c) => c.pairId)).size,
      subfamilies: subfamiliesSet.size,
      tribes: tribesSet.size,
      genera: generaSet.size,
      species: speciesSet.size,
      crossGenus,
      crossSubfamily,
      panels: images.panels.size,
      panelBytes: cards.reduce((sum, c) => sum + c.panelBytes, 0),
    },
    tree,
    cards,
  }
  writeFileSync(
    join(CONFIRMAR, 'confirmar_taxonomy_index.json'),
    `${JSON.stringify(taxonomyIndex, null, 2)}\n`,
  )
  console.log(
    `Prepared Confirmar (${cards.length} guides, ${images.panels.size} panels, ${taxonomyIndex.counts.subfamilies} subfamilies, ${taxonomyIndex.counts.tribes} tribes, ${taxonomyIndex.counts.genera} genera)`,
  )
}

function writeConfirmarFieldNotes() {
  // Concise, qualified bilingual field-audit cautions sourced strictly from PILOT10_RESULTS.md.
  const notes = {
    schema: 'lepidoptera-id-confirmar-field-notes/1',
    source: 'PILOT10_RESULTS.md',
    notes: {
      p01_east_napo: {
        severity: 'caution',
        en: 'Field-audit caution: upperside-only photos are not enough to confirm this pair from the card — Step 1 requires the underside hindwing front edge, and Step 2 warns against using the upperside hindwing base alone.',
        es: 'Aviso de auditoría de campo: una foto solo del anverso no basta para confirmar este par con la guía — el Paso 1 requiere el borde anterior del reverso del ala posterior, y el Paso 2 advierte no usar la base dorsal por sí sola.',
      },
      w7_21: {
        severity: 'caution',
        en: 'Field-audit caution: this guide covers upperside wing marks only. Closed-wing (underside-only) roosting photos cannot be confirmed from this plate alone.',
        es: 'Aviso de auditoría de campo: esta guía cubre solo rasgos del anverso. Las fotos en reposo con alas cerradas (solo reverso) no pueden confirmarse únicamente con esta lámina.',
      },
      w3b_12: {
        severity: 'caution',
        en: 'Field-audit caution: Step 1B illustrates an eastern Adelpha zina without a white hindwing spot; western-slope Ecuador A. zina can retain a white hindwing spot, so also check the broad unnotched forewing orange band and absence of separate subapical spots.',
        es: 'Aviso de auditoría de campo: el Paso 1B muestra un Adelpha zina oriental sin mancha blanca en el ala posterior; en la vertiente occidental de Ecuador A. zina puede conservar una mancha blanca, por lo que conviene verificar la banda naranja ancha sin muesca y la ausencia de puntos subapicales separados.',
      },
      w6_06: {
        severity: 'caution',
        en: 'Field-audit caution: yellow-tinted Ithomia salapia derasa morphs can show crisp white apical dots resembling Napeogenes inachia; rely on the open translucent lower-outer forewing corner rather than apical dots alone, noting that perched closed wings can partially overlap this corner.',
        es: 'Aviso de auditoría de campo: los morfos amarillentos de Ithomia salapia derasa pueden mostrar puntos apicales blancos nítidos parecidos a Napeogenes inachia; apóyese en la esquina inferior externa abierta y translúcida del ala anterior más que en los puntos apicales, considerando que las alas cerradas en reposo pueden solapar parcialmente esa zona.',
      },
      w6_01: {
        severity: 'info',
        en: 'Field-audit note: this plate shows detached museum wings only. On whole live butterflies, bright yellow/pale antennae (Melinaea) versus solid black antennae (Heliconius) are a verified field cue outside the wing plate.',
        es: 'Nota de auditoría de campo: esta lámina muestra solo alas desprendidas de museo. En mariposas vivas completas, las antenas amarillas o pálidas (Melinaea) frente a las antenas negras sólidas (Heliconius) son un rasgo de campo verificado fuera de la lámina alar.',
      },
    },
  }
  writeFileSync(join(DATA, 'confirmar_field_notes.json'), `${JSON.stringify(notes, null, 2)}\n`)
  console.log(`Wrote confirmar_field_notes.json (${Object.keys(notes.notes).length} PILOT10 notes)`)
}

function prepareMuseumWings() {
  const srcWingsDir = join(SRC_ITHOMIINI, 'frontend/public/identificar/wings')
  const curated = JSON.parse(
    readFileSync(join(SRC_ITHOMIINI, 'frontend/public/identificar/curated.json'), 'utf8'),
  )
  const dstDir = join(DATA, 'museum_wings')
  if (existsSync(dstDir)) {
    for (const f of readdirSync(dstDir)) {
      rmSync(join(dstDir, f), { force: true })
    }
  }
  ensureDir(dstDir)

  const fileToEntry = new Map()
  for (const [taxon, info] of Object.entries(curated.taxa || {})) {
    if (info?.wing?.file) {
      fileToEntry.set(info.wing.file, { taxon, wing: info.wing })
    }
  }

  const allSourceFiles = readdirSync(srcWingsDir)
    .filter((f) => f.endsWith('.webp'))
    .sort()
  const taxa = {}
  const files = []
  let totalBytes = 0

  for (const srcFile of allSourceFiles) {
    const srcPath = join(srcWingsDir, srcFile)
    const sha256 = sha256File(srcPath)
    const bytes = statSync(srcPath).size
    const meta = fileToEntry.get(srcFile)
    const taxon = meta?.taxon || `taxon-${sha256.slice(0, 8)}`
    const slug = slugifyTaxon(taxon)
    const opaqueName = `${slug}-${sha256.slice(0, 8)}.webp`
    if (CAM_REGEX.test(opaqueName)) {
      throw new Error(`Sanitized museum filename still matches CAM regex: ${opaqueName}`)
    }
    copyFileSync(srcPath, join(dstDir, opaqueName))
    totalBytes += bytes

    const record = {
      file: opaqueName,
      path: `data/museum_wings/${opaqueName}`,
      taxon,
      view: meta?.wing?.view === 'ventral' ? 'ventral' : 'dorsal',
      width: meta?.wing?.px?.[0] ?? null,
      height: meta?.wing?.px?.[1] ?? null,
      bytes,
      sha256,
      credit: 'Ikiam / Wellcome Sanger Institute',
    }
    if (!taxa[taxon]) taxa[taxon] = []
    taxa[taxon].push(record)
    files.push(record)
  }

  const index = {
    schema: 'lepidoptera-id-museum-wings/1',
    credit: 'Ikiam / Wellcome Sanger Institute',
    count: files.length,
    totalBytes,
    taxa,
  }
  const indexText = `${JSON.stringify(index, null, 2)}\n`
  if (CAM_REGEX.test(indexText)) {
    throw new Error('Sanitized museum_wings/index.json contains CAM pattern!')
  }
  writeFileSync(join(dstDir, 'index.json'), indexText)
  console.log(
    `Prepared ${files.length} sanitized museum wing WebPs (${(totalBytes / 1e6).toFixed(2)} MB decimal, 0 CAM IDs)`,
  )
}

function prepareFieldExemplars() {
  const packsPath = join(SRC_ITHOMIINI, 'frontend/public/identificar/packs/index.json')
  const fieldPhotosDir = join(SRC_GALLERY, 'public/data/field_photos')
  const packs = JSON.parse(readFileSync(packsPath, 'utf8'))

  // Cross-match every photo_id in shiny-wings-gallery/public/data/field_photos/*.json
  // to get exact verified iNat S3 extensions and country/region details.
  const shardByPhotoId = new Map()
  for (const fname of readdirSync(fieldPhotosDir)) {
    if (!fname.endsWith('.json') || fname === 'index.json') continue
    const shard = JSON.parse(readFileSync(join(fieldPhotosDir, fname), 'utf8'))
    for (const rows of Object.values(shard.t || {})) {
      for (const row of rows) {
        const pid = String(row[0])
        if (!shardByPhotoId.has(pid)) {
          shardByPhotoId.set(pid, {
            ext: row[1] || 'jpg',
            obsId: row[2] ? String(row[2]) : null,
            observer: row[3] || null,
            country: row[4] || null,
            region: row[5] || null,
          })
        }
      }
    }
  }

  const assetsById = new Map()
  const taxa = {}
  let skippedUnverified = 0

  for (const t of packs.taxa || []) {
    const taxonName = String(t.name || '').trim()
    if (!taxonName || CAM_REGEX.test(taxonName)) continue
    const taxonAssets = []
    for (const ph of t.photos || []) {
      const license = String(ph.license || '').trim()
      const licenseUrl = licenseUrlFor(license)
      const attribution = String(ph.attribution || '').trim()
      const sourceUrl = String(ph.source || '').trim()
      if (!licenseUrl || !attribution || !sourceUrl) {
        skippedUnverified++
        continue
      }

      const photoUrlMatch = /\/photos\/(\d+)/.exec(sourceUrl)
      const fileIdMatch = /(\d+)\.[a-z0-9]+$/i.exec(String(ph.file || ''))
      const candidateId = photoUrlMatch ? photoUrlMatch[1] : fileIdMatch ? fileIdMatch[1] : null
      if (!candidateId) {
        skippedUnverified++
        continue
      }

      const shardHit = shardByPhotoId.get(candidateId)
      // Require either shard verification OR an explicit /photos/<id> URL from iNat
      if (!shardHit && !photoUrlMatch) {
        skippedUnverified++
        continue
      }

      const ext = shardHit?.ext || 'jpg'
      const smallUrl = `https://inaturalist-open-data.s3.amazonaws.com/photos/${candidateId}/small.${ext}`
      const mediumUrl = `https://inaturalist-open-data.s3.amazonaws.com/photos/${candidateId}/medium.${ext}`
      const country = ph.country || shardHit?.country || null
      const estimatedBytes = typeof ph.bytes === 'number' && ph.bytes > 0 ? ph.bytes : 28000

      if (!assetsById.has(candidateId)) {
        assetsById.set(candidateId, {
          photoId: candidateId,
          ext,
          smallUrl,
          mediumUrl,
          license,
          licenseUrl,
          attribution,
          sourceUrl,
          taxonUrl: ph.taxonUrl || null,
          country,
          countries: Array.isArray(t.countries) ? [...new Set(t.countries)].sort() : [],
          estimatedBytes,
        })
      } else {
        const existing = assetsById.get(candidateId)
        const mergedCountries = new Set([...existing.countries, ...(t.countries || [])])
        existing.countries = [...mergedCountries].sort()
      }
      if (!taxonAssets.includes(candidateId)) taxonAssets.push(candidateId)
    }
    if (taxonAssets.length > 0) {
      taxa[taxonName] = {
        rank: t.rank || (taxonName.split(' ').length >= 3 ? 'subspecies' : 'species'),
        countries: Array.isArray(t.countries) ? [...new Set(t.countries)].sort() : [],
        photoIds: taxonAssets,
      }
    }
  }

  const assets = [...assetsById.values()].sort((a, b) => Number(a.photoId) - Number(b.photoId))
  const estimatedTotalBytes = assets.reduce((sum, a) => sum + a.estimatedBytes, 0)
  const doc = {
    schema: 'lepidoptera-id-field-exemplars/1',
    source: 'iNaturalist Open Data S3 (verified Creative Commons / Public Domain metadata only)',
    counts: {
      taxa: Object.keys(taxa).length,
      uniqueAssets: assets.length,
      skippedUnverified,
      estimatedTotalBytes,
    },
    assets: Object.fromEntries(assets.map((a) => [a.photoId, a])),
    taxa,
  }
  const text = `${JSON.stringify(doc)}\n`
  if (CAM_REGEX.test(text)) throw new Error('field_exemplars.json contains CAM pattern!')
  writeFileSync(join(DATA, 'field_exemplars.json'), text)
  console.log(
    `Built field_exemplars.json (${doc.counts.taxa} taxa, ${doc.counts.uniqueAssets} unique verified S3 assets, skipped ${skippedUnverified} unverified, ≈${(estimatedTotalBytes / 1e6).toFixed(1)} MB)`,
  )
}

function prepareLicenses() {
  ensureDir(LICENSES)
  const srcDino = join(SRC_ITHOMIINI, 'licenses/DINOv3-LICENSE.txt')
  const dstDino = join(LICENSES, 'DINOv3-LICENSE.txt')
  copyFileSync(srcDino, dstDino)

  const thirdParty = `Lepidoptera ID — Third-Party Software, Models & Media Licenses
==============================================================

Application Source Code
-----------------------
Lepidoptera ID application source code is licensed under the MIT License (see LICENSE).

Open-Source Runtime Dependencies
--------------------------------
- Vue 3 (vue)                     MIT License      https://vuejs.org
- Lucide Icons (lucide-vue-next)  ISC License      https://lucide.dev
- ONNX Runtime Web                MIT License      https://onnxruntime.ai
- Leaflet                         BSD 2-Clause     https://leafletjs.com
- Vite                            MIT License      https://vite.dev

AI Models & Mandatory Notices
-----------------------------
Built with DINOv3.

The optional downloadable offline Full + Immature identification pack
(w1d_pre384_fp16.onnx and head_slot1_v3_26_mmi.onnx) combines BioCLIP 2.5, DINOv2, and
fine-tuned representations derived from Meta DINOv3 (vit_small_patch16_dinov3.lvd1689m),
licensed under the Meta DINOv3 License. The complete Meta DINOv3 License text is included
alongside this application at licenses/DINOv3-LICENSE.txt
(upstream: https://github.com/facebookresearch/dinov3/blob/main/LICENSE.md).

The optional online server endpoint (3m pipeline) uses BioCLIP 2.5 + DINOv2
(BioCLIP 2.5-H, DINOv2-S/14, and DINOv2-L/14-reg4 LoRA; no Meta DINOv3 weights).

Built with DINOv3. El paquete opcional sin conexión Completo + Inmaduros incorpora
representaciones ajustadas derivadas de Meta DINOv3 junto con BioCLIP 2.5 y DINOv2
(bajo la licencia de Meta DINOv3, texto completo en licenses/DINOv3-LICENSE.txt).
El servidor en línea (modelo 3m) usa BioCLIP 2.5 + DINOv2.

Additional model components:
- BioCLIP 2.5-H visual encoder: MIT License (https://huggingface.co/imageomics/bioclip-2.5-vith14)
- DINOv2 (vit_small_patch14_reg4_dinov2 / vit_large_patch14_reg4_dinov2): Apache-2.0 License
- Fine-tuned classification heads & student weights: CC BY-NC 4.0 (non-commercial academic/research)
- Wing detector (wing_seg_s2.onnx): trained using Ultralytics YOLO (AGPL-3.0 training framework;
  ONNX inference weights hosted separately on Hugging Face, never bundled in app code)

Media, Geographic & Taxonomic Data
----------------------------------
- Museum wing crops (154 pre-cropped wing images): Ikiam / Wellcome Sanger Institute.
- Confirmar bilingual visual field guides (91 guides, 369 step panels): Ikiam / Wellcome Sanger
  Institute unlocked museum plates and derivative-safe CC-BY / CC-BY-SA iNaturalist field photos
  with creator and license credits at the foot of every guide.
- Field reference photos: loaded directly from iNaturalist Open Data S3 / iNaturalist API
  (Creative Commons / Public Domain with per-photo creator, license, and observation links;
  zero raw third-party JPEGs committed in this repository).
- GBIF geographic prior & live specimen fallback: GBIF occurrence records (https://www.gbif.org).
- Map tiles (loaded on demand when online): OpenStreetMap / CARTO basemaps (© OpenStreetMap
  contributors, ODbL).
- App icon: Urania leilus, an original vector drawing based on two iNaturalist photos, both CC BY 4.0
  (https://creativecommons.org/licenses/by/4.0/): photo 603311337 by Elizabeth Axley and photo
  522157149 by Laura Gaudette. Pose, colors and background were changed.
`
  writeFileSync(join(LICENSES, 'THIRD-PARTY.txt'), thirdParty)
  console.log('Copied DINOv3-LICENSE.txt and generated THIRD-PARTY.txt')
}

function main() {
  if (process.argv.includes('--confirmar-only')) return prepareConfirmar()
  copyCoreData()
  buildTaxonVocab()
  prepareConfirmar()
  writeConfirmarFieldNotes()
  prepareMuseumWings()
  prepareFieldExemplars()
  prepareLicenses()
  console.log('Asset preparation completed successfully.')
}

main()
