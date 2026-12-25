/**
 * ImmLep-v1 immature-stage (caterpillar, pupa, egg) payload validation and card view model.
 * Never exposes internal route scores, raw scores, thresholds, or model versions to the UI.
 */
import type {
  ImmatureGenusCandidate,
  ImmatureIdResult,
  ImmatureTaxonProb,
  ImmatureTriggeredBase,
} from './types'

export type ImmatureCardRank = 'species' | 'genus' | 'family'

export interface ImmatureCardStep {
  rank: 'family' | 'genus'
  name: string
  italic: boolean
}

export interface ImmatureCardAlt {
  name: string
  family: string | null
  p: number
}

export type ImmatureCardView =
  | {
      kind: 'taxon'
      stage: 'larva' | 'pupa'
      rank: ImmatureCardRank
      name: string
      italic: boolean
      p: number
      path: ImmatureCardStep[]
      altLabel: 'likely' | 'other'
      alternatives: ImmatureCardAlt[]
    }
  | { kind: 'abstain'; stage: 'larva' | 'pupa' }
  | { kind: 'egg'; stage: 'egg' }

export type ImmatureLogSummary =
  | { stage: 'larva' | 'pupa'; rank: ImmatureCardRank; name: string; p: number }
  | { stage: 'larva' | 'pupa'; rank: 'abstain' }
  | { stage: 'egg'; rank: 'unsupported_stage' }

/** Validate and normalize an immature_id payload from the server or offline engine. */
export function parseImmatureId(raw: unknown): ImmatureIdResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const modelVersion = typeof r.model_version === 'string' && r.model_version ? r.model_version : null
  if (!modelVersion) return null
  if (r.triggered === false) {
    if (r.stage !== 'egg' || r.decision_rank !== 'unsupported_stage') return null
    return {
      triggered: false,
      stage: 'egg',
      decision_rank: 'unsupported_stage',
      model_version: modelVersion,
      abstain_reason: 'unsupported_stage',
    }
  }
  if (r.triggered !== true) return null
  if (r.stage !== 'larva' && r.stage !== 'pupa') return null
  if (
    r.decision_rank !== 'species' &&
    r.decision_rank !== 'genus' &&
    r.decision_rank !== 'family' &&
    r.decision_rank !== 'abstain'
  ) {
    return null
  }
  const prob = (v: unknown): number | null => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 && n <= 1 ? Math.round(n * 1e4) / 1e4 : null
  }
  const routeScore = prob(r.route_score)
  if (routeScore === null) return null
  const taxon = (v: unknown): ImmatureTaxonProb | null => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null
    const o = v as Record<string, unknown>
    if (typeof o.name !== 'string' || !o.name) return null
    const p = prob(o.prob)
    const rp = prob(o.raw_prob)
    return p !== null && rp !== null ? { name: o.name, prob: p, raw_prob: rp } : null
  }
  const isAbstain = r.decision_rank === 'abstain'
  const abstainReason = isAbstain
    ? r.abstain_reason === 'inconsistent_taxonomy'
      ? ('inconsistent_taxonomy' as const)
      : ('below_family_threshold' as const)
    : null

  let family: ImmatureTaxonProb | null = null
  let genus: ImmatureTaxonProb | null = null
  let species: ImmatureTaxonProb | null = null
  if (abstainReason === 'inconsistent_taxonomy') {
    if (r.family !== null && r.family !== undefined && !taxon(r.family)) return null
    if (r.genus !== null && r.genus !== undefined && !taxon(r.genus)) return null
    if (r.species !== null && r.species !== undefined && !taxon(r.species)) return null
  } else if (isAbstain) {
    family = r.family === null ? null : taxon(r.family)
    genus = r.genus === null ? null : taxon(r.genus)
    species = r.species === null ? null : taxon(r.species)
    if ((r.family !== null && !family) || (r.genus !== null && !genus) || (r.species !== null && !species)) {
      return null
    }
  } else {
    family = taxon(r.family)
    genus = taxon(r.genus)
    species = taxon(r.species)
    if (!family || !genus || !species) return null
  }

  if (!Array.isArray(r.top3_genera) || !r.top3_genera.length) return null
  const top3: ImmatureGenusCandidate[] = []
  for (const item of r.top3_genera.slice(0, 3)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const o = item as Record<string, unknown>
    if (typeof o.name !== 'string' || !o.name || typeof o.family !== 'string' || !o.family) return null
    const p = prob(o.prob)
    const rp = prob(o.raw_prob)
    if (p === null || rp === null) return null
    top3.push({ name: o.name, family: o.family, prob: p, raw_prob: rp })
  }
  const cut = r.cutoffs as Record<string, unknown> | undefined
  if (!cut || typeof cut !== 'object') return null
  const cSp = Number(cut.species)
  const cGen = Number(cut.genus)
  const cFam = Number(cut.family)
  if (![cSp, cGen, cFam].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) return null

  const base: ImmatureTriggeredBase = {
    triggered: true,
    stage: r.stage,
    route_score: routeScore,
    top3_genera: top3,
    cutoffs: { species: cSp, genus: cGen, family: cFam },
    model_version: modelVersion,
  }
  if (r.decision_rank === 'abstain') {
    return { ...base, decision_rank: 'abstain', family, genus, species, abstain_reason: abstainReason! }
  }
  return {
    ...base,
    decision_rank: r.decision_rank,
    family: family!,
    genus: genus!,
    species: species!,
    abstain_reason: null,
  }
}

export function immatureCard(r: ImmatureIdResult | null | undefined): ImmatureCardView | null {
  if (!r) return null
  if (r.triggered === false) return r.stage === 'egg' ? { kind: 'egg', stage: 'egg' } : null
  if (r.stage !== 'larva' && r.stage !== 'pupa') return null
  if (r.decision_rank === 'abstain') return { kind: 'abstain', stage: r.stage }
  const rank = r.decision_rank
  if (rank !== 'species' && rank !== 'genus' && rank !== 'family') return null
  const taxon = r[rank]
  const path: ImmatureCardStep[] = []
  if (rank !== 'family') path.push({ rank: 'family', name: r.family.name, italic: false })
  if (rank === 'species') path.push({ rank: 'genus', name: r.genus.name, italic: true })
  const named = rank === 'family' ? null : r.genus.name
  const alternatives = r.top3_genera
    .filter((g) => g.name !== named)
    .map((g) => ({ name: g.name, family: g.family !== r.family.name ? g.family : null, p: g.prob }))
  return {
    kind: 'taxon',
    stage: r.stage,
    rank,
    name: taxon.name,
    italic: rank !== 'family',
    p: taxon.prob,
    path,
    altLabel: rank === 'family' ? 'likely' : 'other',
    alternatives,
  }
}

export function immatureSummary(r: ImmatureIdResult | null | undefined): ImmatureLogSummary | null {
  const v = immatureCard(r)
  if (!v) return null
  if (v.kind === 'egg') return { stage: 'egg', rank: 'unsupported_stage' }
  if (v.kind === 'abstain') return { stage: v.stage, rank: 'abstain' }
  return { stage: v.stage, rank: v.rank, name: v.name, p: v.p }
}
