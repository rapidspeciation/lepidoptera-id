/**
 * Sex of museum specimens from the BioCLIP embedding. Provisional: a call is never better than "Estimated".
 * It runs only for a species the curator has verified, and never for Ithomiini.
 */
import { canonical } from '../../lib/taxonomy/taxonNames'
import { speciesOf } from '../../lib/taxonomy/taxonTree'
import type { MuseumSexCall, SpecimenRecord } from '../types'

export interface MuseumSexModel {
  aliases: Record<string, string>
  hard_abstain_genera: string[]
  genus_vocab: Record<string, number>
  species_vocab: Record<string, number>
  prior: { species: Record<string, number>; genus: Record<string, number>; family: Record<string, number>; global: number }
}
export interface MuseumSexTables {
  model: MuseumSexModel
  eligibility: { true_species: { estimated: Record<string, unknown> } }
  calibration: { true_species: { a: number; b: number }; t_estimated: number }
}
export interface MuseumSexInput {
  /** L2-normalized, one row of 1024 per view. */
  x: Float32Array
  prior_logit: Float32Array
  genus_idx: BigInt64Array
  species_idx: BigInt64Array
  views: number
}
export type MuseumSexRunner = (input: MuseumSexInput) => Promise<Float32Array>

export const MUSEUM_SEX_DIM = 1024
const EPS = 1e-4
const clip = (p: number) => Math.min(1 - EPS, Math.max(EPS, p))
const logit = (p: number) => Math.log(clip(p) / (1 - clip(p)))
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z))
const abstain = (reason: MuseumSexCall['reason'], confidence: number | null = null): MuseumSexCall => ({ tier: 'Abstain', sex: null, confidence, reason })

/** Accepting an AI name does not verify the species. A label the curator kept, a typed name or an explicit check does. */
export function verifiedSpecies(r: Pick<SpecimenRecord, 'review'>): string | null {
  const { status, taxon, verified } = r.review
  if (!taxon || status === 'pending') return null
  if (status !== 'kept_label' && status !== 'manual' && !verified) return null
  const name = speciesOf(canonical(taxon.trim()))
  return name.includes(' ') ? name : null
}

export function encodeTaxon(name: string, model: MuseumSexModel, family?: string) {
  const species = model.aliases[name] ?? name
  const genus = species.split(' ')[0]
  const p0 = model.prior.species[species] ?? model.prior.genus[genus] ?? (family ? model.prior.family[family] : undefined) ?? model.prior.global
  return {
    species,
    genus,
    hardAbstain: model.hard_abstain_genera.includes(genus),
    genusIdx: BigInt(model.genus_vocab[genus] ?? 0),
    speciesIdx: BigInt(model.species_vocab[species] ?? 0),
    priorLogit: Math.fround(logit(p0)),
  }
}

/** All views of one specimen give one call. They are averaged before the threshold, so photos that disagree abstain. */
export function decideMuseumSex(probs: ArrayLike<number>, species: string, t: MuseumSexTables): MuseumSexCall {
  const { a, b } = t.calibration.true_species
  let sum = 0
  for (let i = 0; i < probs.length; i++) sum += logit(sigmoid(a * logit(probs[i]) + b))
  if (!probs.length) return abstain('noEmbedding')
  const p = sigmoid(sum / probs.length)
  const confidence = Math.max(p, 1 - p)
  if (!Object.hasOwn(t.eligibility.true_species.estimated, species)) return abstain('ineligible')
  if (!(confidence >= t.calibration.t_estimated)) return abstain('lowConfidence', confidence)
  return { tier: 'Estimated', sex: p >= 0.5 ? 'female' : 'male', confidence, reason: null }
}

/** `species` comes from `verifiedSpecies`. Null means nobody has verified it. */
export async function museumSex(species: string | null, views: readonly Float32Array[], t: MuseumSexTables, run: MuseumSexRunner, family?: string): Promise<MuseumSexCall> {
  if (!species) return abstain('unverified')
  const taxon = encodeTaxon(species, t.model, family)
  if (taxon.hardAbstain) return abstain('ithomiini')
  if (!Object.hasOwn(t.eligibility.true_species.estimated, taxon.species)) return abstain('ineligible')
  const good = views.filter((v) => v.length === MUSEUM_SEX_DIM)
  if (!good.length) return abstain('noEmbedding')
  const x = new Float32Array(good.length * MUSEUM_SEX_DIM)
  good.forEach((v, i) => {
    const norm = Math.hypot(...v) || 1
    for (let k = 0; k < v.length; k++) x[i * MUSEUM_SEX_DIM + k] = v[k] / norm
  })
  const probs = await run({
    x,
    views: good.length,
    prior_logit: new Float32Array(good.length).fill(taxon.priorLogit),
    genus_idx: new BigInt64Array(good.length).fill(taxon.genusIdx),
    species_idx: new BigInt64Array(good.length).fill(taxon.speciesIdx),
  })
  return decideMuseumSex(probs, taxon.species, t)
}
