/**
 * Model-keyed calibration, Option 1A 48-pair leaf merges, geographic re-ranking,
 * two-genera tie detection, and tribe/subfamily fallback rungs.
 *
 * CRITICAL CONTRACT (Opus F5):
 * - V3-11 smooth Beta display calibration is applied ONLY to Slot 1 (offline `full`, or a server revision
 *   that names slot1). Other server results use the coefficients the server published for that revision,
 *   the verified `3m` set for known `3m` revisions, or raw uncalibrated shares.
 * - Fast (`small`, student_W2 + head_6fa6ab78) NEVER receives Beta calibration, always carries
 *   `calibrated: false`, `modelBadge: 'fast_model'`, and never renders `>99%`.
 */
import type { SpatialPrior } from '../geo/geoSpatial'
import type {
  BetaDisplayCal,
  BetaDisplayParams,
  Candidate,
  DisplayConfidence,
  GenusPick,
  Headline,
  IdentifyResult,
  RankedGenusRow,
  RankedSpeciesRow,
  RankedSubspeciesRow,
  RawInferenceOutput,
  Rung,
  SubspeciesHint,
  TaxonomyData,
} from './types'

export interface Cuts {
  species: number
  genus: number
  higher: number
  pair: number
  second: number
}

export const THRESHOLDS: Record<'small' | 'slot1', Cuts> = {
  small: { species: 0.7, genus: 0.8, higher: 0.8, pair: 0.7, second: 0.02 },
  slot1: { species: 0.7, genus: 0.8, higher: 0.8, pair: 0.7, second: 0.15 },
}

export const SSP_MIN = 0.005
export const SSP_SHARE = 0.2
export const BETA_DISPLAY_METHOD = 'v3_11_beta_slot1'

/** Sealed V3-11 smooth Beta display calibration parameters for Slot 1. */
export const SLOT1_BETA_DISPLAY_CAL: BetaDisplayCal = {
  species: { a: 0.88064, b: 0.979115, c: 0.944051 },
  genus: { a: 1.167092, b: 1.144634, c: 2.180142 },
  method: BETA_DISPLAY_METHOD,
}

/** Verified display calibration published by the live `3m` server (seed 1701). */
export const SERVER_3M_BETA_DISPLAY_CAL: BetaDisplayCal = {
  species: { a: 0.62916, b: 1.026281, c: 1.305153 },
  genus: { a: 1, b: 1, c: 0 },
  method: 'server_3m_s1701',
}

/** Coefficients that belong to the model behind `raw`, or null when they are unknown. */
export function betaCalFor(raw: Pick<RawInferenceOutput, 'modelKind' | 'modelVersion' | 'betaCal'>): BetaDisplayCal | null {
  if (raw.modelKind === 'small') return null
  const own = parseBetaDisplayCal(raw.betaCal)
  if (own) return own
  if (raw.modelKind === 'full') return SLOT1_BETA_DISPLAY_CAL
  // Documented revisions only (optional date suffix): a retrained or renamed model needs its own coefficients.
  if (/^(?:3m-fp32-s1701(?:-\d{8})?|3m_bio_d2s_d2l_eq_s1701)$/.test(raw.modelVersion)) return SERVER_3M_BETA_DISPLAY_CAL
  return /^slot1-(?:3bb|server)(?:-\d{8})?$/i.test(raw.modelVersion) ? SLOT1_BETA_DISPLAY_CAL : null
}

export function evalBetaDisplay(p: number, params: BetaDisplayParams): number {
  const pc = Math.min(Math.max(p, 1e-6), 1 - 1e-6)
  const z = Math.min(Math.max(params.a * Math.log(pc) - params.b * Math.log(1 - pc) + params.c, -40), 40)
  return 1 / (1 + Math.exp(-z))
}

function parseBetaPair(raw: unknown): BetaDisplayParams | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const a = Number(r.a)
  const b = Number(r.b)
  const c = Number(r.c)
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || a < 0.05 || b < 0.05) return null
  return { a, b, c }
}

export function parseBetaDisplayCal(raw: unknown): BetaDisplayCal | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const species = parseBetaPair(r.species_slot1_frozen ?? r.species)
  const genus = parseBetaPair(r.genus_slot1_frozen ?? r.genus)
  if (!species || !genus) return null
  const method = typeof r.method === 'string' && r.method ? r.method : BETA_DISPLAY_METHOD
  return { species, genus, method }
}

const round4 = (x: number) => Math.round(x * 1e4) / 1e4
const genusOf = (t: string) => t.split(/\s+/)[0] || ''
const speciesOf = (t: string) => t.split(/\s+/).slice(0, 2).join(' ')
const isSubsp = (t: string) => t.split(/\s+/).length >= 3

export function computeDisplayConfidence(
  betaCal: BetaDisplayCal | null | undefined,
  topSpecies: { name: string; p: number } | null | undefined,
  geMap: Map<string, number>,
): DisplayConfidence | null {
  const cal = betaCal ? parseBetaDisplayCal(betaCal) : null
  if (!cal || !topSpecies || !topSpecies.name || !Number.isFinite(topSpecies.p)) return null
  // Top-1 Beta calibration is fitted ONLY on top-1 predictions: calibrate #1 species and #1 genus ONLY,
  // never #2 or #3 sibling genera (which would inflate rival mimic shares past 100%).
  const topGenusEntry = [...geMap.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]
  const genusName = topGenusEntry ? topGenusEntry[0] : genusOf(topSpecies.name)
  const geP = topGenusEntry ? topGenusEntry[1] : (geMap.get(genusName) ?? topSpecies.p)
  const speciesCal = round4(evalBetaDisplay(topSpecies.p, cal.species))
  let genusCal = round4(evalBetaDisplay(geP, cal.genus))
  // The two scales are fitted separately, but a genus is never less certain than its own species.
  if (genusOf(topSpecies.name) === genusName) genusCal = Math.max(genusCal, speciesCal)
  return {
    species: speciesCal,
    genus: genusCal,
    genusName,
    genera: { [genusName]: genusCal },
    method: cal.method ?? BETA_DISPLAY_METHOD,
  }
}

/** Apply Option 1A display-time leaf merges (summing merged probabilities into their target leaf). */
export function applyLeafMerges(
  leaves: readonly [string, number][],
  merges: Record<string, string> | null | undefined,
): [string, number][] {
  if (!merges || !Object.keys(merges).length) return leaves.map(([n, p]) => [n, p])
  const acc = new Map<string, number>()
  for (const [name, p] of leaves) {
    const target = Object.hasOwn(merges, name) ? merges[name] : name
    acc.set(target, (acc.get(target) ?? 0) + p)
  }
  return [...acc.entries()]
}

export const shownTaxon = (name: string | undefined | null): boolean =>
  !!name && !name.startsWith('UNKNOWN') && name !== 'incertae sedis'

export interface HigherTotals {
  tribe: Map<string, number>
  subfamily: Map<string, number>
}

export function higherRanks(spMap: Map<string, number>, tax: TaxonomyData | null | undefined): HigherTotals | null {
  if (!tax) return null
  const out: HigherTotals = { tribe: new Map(), subfamily: new Map() }
  for (const [sp, p] of spMap.entries()) {
    const pair = tax.species[sp]
    if (!pair) continue
    const [tIdx, sIdx] = pair
    const tn = tIdx >= 0 ? tax.tribes[tIdx] : undefined
    const sn = sIdx >= 0 ? tax.subfamilies[sIdx] : undefined
    if (shownTaxon(tn)) out.tribe.set(tn!, (out.tribe.get(tn!) ?? 0) + p)
    if (shownTaxon(sn)) out.subfamily.set(sn!, (out.subfamily.get(sn!) ?? 0) + p)
  }
  return out
}

function bestHigher(totals: Map<string, number> | undefined): { name: string; p: number } | null {
  let best: { name: string; p: number } | null = null
  for (const [name, p] of totals ?? []) {
    if (shownTaxon(name) && (!best || p > best.p)) best = { name, p }
  }
  return best
}

export function computeHeadline(
  top: Candidate | undefined,
  genus: Map<string, number>,
  higher: HigherTotals | null,
  cuts: Cuts,
): Headline {
  if (!top) return { kind: 'unsure' }
  if (top.p >= cuts.species) return { kind: 'species', name: top.name }
  const g = genusOf(top.name)
  if ((genus.get(g) ?? 0) >= cuts.genus) return { kind: 'genus', genus: g }
  if (higher) {
    for (const kind of ['tribe', 'subfamily'] as const) {
      const b = bestHigher(higher[kind])
      if (b && b.p >= cuts.higher) return { kind, ...b }
    }
  }
  return { kind: 'unsure' }
}

export function computeGenusPair(
  said: Headline | null,
  top: Candidate | undefined,
  genus: Map<string, number>,
  bestByGenus: Map<string, Candidate>,
  cuts: Cuts,
): [GenusPick, GenusPick] | null {
  if (!said || !top || said.kind === 'species' || said.kind === 'genus') return null
  const picks: GenusPick[] = [...genus.entries()].map(([g, p]) => ({
    genus: g,
    p,
    species: bestByGenus.get(g) ?? null,
  }))
  picks.sort(
    (a, b) =>
      b.p - a.p ||
      (b.species?.p ?? 0) - (a.species?.p ?? 0) ||
      (a.genus < b.genus ? -1 : a.genus > b.genus ? 1 : 0),
  )
  const [first, second] = picks
  if (!first || !second || first.p + second.p < cuts.pair || second.p < cuts.second) return null
  const g = genusOf(top.name)
  if (first.genus !== g && second.genus !== g) return null
  return [first, second]
}

export function computeRungs(
  said: Headline | null,
  guess: Candidate | undefined,
  genus: Map<string, number>,
): Rung[] {
  if (!said || !guess || said.kind === 'species') return []
  const g = genusOf(guess.name)
  const out: Rung[] = [
    { kind: 'genus', name: g, p: genus.get(g) ?? guess.p, sure: said.kind === 'genus' && said.genus === g },
  ]
  if (said.kind === 'tribe' || said.kind === 'subfamily') {
    out.push({ kind: said.kind, name: said.name, p: said.p, sure: true })
  }
  return out
}

export function computeSubspeciesHint(
  said: Headline | null,
  top: Candidate | undefined,
  sspList: Candidate[] | undefined,
): SubspeciesHint | null {
  if (!said || !top || !sspList?.length) return null
  const [first, second] = sspList
  if (first.p < SSP_MIN || first.p < SSP_SHARE * top.p) return null
  const alt = second && second.p >= SSP_MIN && second.p >= first.p / 2 ? second : undefined
  return {
    kind: said.kind === 'species' ? 'species' : 'if',
    name: first.name,
    p: first.p,
    alt,
    only: sspList.length === 1,
  }
}

export function fmtPctCalibrated(p: number): string {
  if (!Number.isFinite(p)) return ''
  if (p > 0 && p < 0.005) return '<1%'
  if (p >= 0.995) return '>99%'
  return `${Math.round(p * 100)}%`
}

export function fmtPctFast(p: number): string {
  if (!Number.isFinite(p)) return ''
  if (p > 0 && p < 0.005) return '<1%'
  return `${Math.min(99, Math.round(p * 100))}%`
}

const OOR_LABELS: Record<string, string> = {
  coords: 'not recorded near here',
  country: 'off-region',
  region: 'off-region',
}

const OOR_TITLES: Record<string, string> = {
  coords: 'Few or no GBIF records within about 100 km',
  country: 'Few or no GBIF records in this country',
  region: 'Few or no GBIF records in this region',
}

export interface RankOptions {
  prior?: SpatialPrior | null
  taxonomy?: TaxonomyData | null
  merges?: Record<string, string> | null
  topK?: number
}

/**
 * Pure client-side ranking pipeline applied ONCE on unprioritized `raw.fullLeaves`.
 * Changing location (`Any -> Country -> Any`) re-runs this function in milliseconds with zero model re-inference.
 */
export function rankInferenceResult(raw: RawInferenceOutput, opts: RankOptions = {}): IdentifyResult {
  const topK = opts.topK ?? 8
  const prior = opts.prior ?? null
  const merged = applyLeafMerges(raw.fullLeaves, opts.merges)

  const weighted = merged.map(([name, p]) => {
    const w = prior ? prior.weight(speciesOf(name)) : 1
    return { name, p: p * w }
  })
  const sum = weighted.reduce((a, b) => a + b.p, 0) || 1
  for (const item of weighted) item.p /= sum

  const spMap = new Map<string, number>()
  const geMap = new Map<string, number>()
  const sspMap = new Map<string, number>()
  for (const { name, p } of weighted) {
    const sp = speciesOf(name)
    const ge = genusOf(name)
    spMap.set(sp, (spMap.get(sp) ?? 0) + p)
    geMap.set(ge, (geMap.get(ge) ?? 0) + p)
    if (isSubsp(name)) sspMap.set(name, (sspMap.get(name) ?? 0) + p)
  }

  let oorOf: (taxon: string) => boolean
  if (prior) {
    const genusLow = new Map<string, boolean>()
    for (const { name } of weighted) {
      const sp = speciesOf(name)
      const ge = genusOf(name)
      if (!prior.known(sp)) continue
      genusLow.set(ge, (genusLow.get(ge) ?? true) && prior.low(sp))
    }
    oorOf = (taxon: string) =>
      taxon.includes(' ') ? prior.low(speciesOf(taxon)) : genusLow.get(taxon) === true
  } else {
    oorOf = () => false
  }

  const subsAll: RankedSubspeciesRow[] = [...sspMap.entries()]
    .map(([name, p]): RankedSubspeciesRow => [name, round4(p), oorOf(name) ? 1 : 0])
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))

  const subspBySpecies = new Map<string, RankedSubspeciesRow[]>()
  for (const row of subsAll) {
    const sp = speciesOf(row[0])
    const arr = subspBySpecies.get(sp) ?? []
    arr.push(row)
    subspBySpecies.set(sp, arr)
  }

  const spSorted = [...spMap.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const bestByGenus = new Map<string, Candidate>()
  for (const [name, p] of spSorted) {
    const g = genusOf(name)
    if (!bestByGenus.has(g)) bestByGenus.set(g, { name, p, oor: oorOf(name) })
  }

  const speciesRows: RankedSpeciesRow[] = spSorted.map(([name, p]) => [
    name,
    round4(p),
    oorOf(name) ? 1 : 0,
    subspBySpecies.get(name) ?? [],
  ])
  const genusRows: RankedGenusRow[] = [...geMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, p]) => [name, round4(p), oorOf(name) ? 1 : 0])

  const topSpRaw = spSorted[0] ? { name: spSorted[0][0], p: spSorted[0][1] } : undefined
  const cuts = raw.modelKind === 'small' ? THRESHOLDS.small : THRESHOLDS.slot1
  const higher = higherRanks(spMap, opts.taxonomy)
  const headline = computeHeadline(topSpRaw, geMap, higher, cuts)
  const twoGeneraTie = computeGenusPair(headline, topSpRaw, geMap, bestByGenus, cuts)
  const rungs = computeRungs(headline, topSpRaw, geMap)

  const topSspCandidates: Candidate[] = topSpRaw
    ? (subspBySpecies.get(topSpRaw.name) ?? []).map(([name, p]) => ({ name, p }))
    : []
  const subspeciesHint = computeSubspeciesHint(headline, topSpRaw, topSspCandidates)

  const betaCal = betaCalFor(raw)
  const calibrated = betaCal !== null
  const displayConfidence = computeDisplayConfidence(betaCal, topSpRaw, geMap)
  const priorMode = prior ? prior.mode : ''

  return {
    source: raw.source,
    modelKind: raw.modelKind,
    modelVersion: raw.modelVersion,
    endpointHost: raw.endpointHost ?? null,
    scope: raw.scope,
    calibrated,
    modelBadge: raw.modelKind === 'small' ? 'fast_model' : null,
    displayConfidence,
    headline,
    twoGeneraTie,
    rungs,
    subspeciesHint,
    genus: genusRows.slice(0, topK),
    genusAll: genusRows,
    species: speciesRows.slice(0, topK),
    speciesAll: speciesRows.map(([n, p, o]) => [n, p, o]),
    subspecies: subsAll.slice(0, topK),
    subspeciesAll: subsAll,
    wingBox: raw.wingBox,
    boxes: raw.boxes,
    cropStatus: raw.cropStatus,
    attnRecrop: !!raw.attnRecrop,
    immatureId: raw.immatureId ?? null,
    lifeStage: raw.lifeStage ?? null,
    priorMode,
    oorLabel: priorMode ? OOR_LABELS[priorMode] || 'off-region' : '',
    oorTitle: priorMode ? OOR_TITLES[priorMode] || '' : '',
    ms: raw.ms,
  }
}
