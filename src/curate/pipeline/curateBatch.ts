/** Runs a session's photos through the checks and, when a local model is installed, the AI: one photo at a time. */
import { rankInferenceResult } from '../../lib/inference/calibration'
import type { InstalledModelId, RawInferenceOutput, TaxonomyData } from '../../lib/inference/types'
import { canonical } from '../../lib/taxonomy/taxonNames'
import { genusOf, speciesOf } from '../../lib/taxonomy/taxonTree'
import type { AiPrediction, MismatchInfo, SexMismatch, SpecimenRecord } from '../types'

/** Photos wait for no location: the GPS in a museum photo is the museum, not the place of collection. */
export function predictionFrom(raw: RawInferenceOutput, taxonomy: TaxonomyData | null): AiPrediction {
  const r = rankInferenceResult(raw, { taxonomy })
  const species = r.headline.kind === 'species' ? r.headline.name : null
  const genus = r.genus[0]
  return {
    modelKind: raw.modelKind as InstalledModelId,
    modelVersion: raw.modelVersion,
    species,
    genus: species ? genusOf(species) : r.headline.kind === 'genus' ? r.headline.genus : null,
    genusP: genus?.[1] ?? 0,
    subspecies: r.subspeciesHint?.kind === 'species' ? r.subspeciesHint.name : null,
    top: r.species.slice(0, 3).map(([name, p]) => ({ name, p })),
    calibrated: r.calibrated,
    wingBoxes: raw.boxes.map(({ box, confidence }) => ({ box, confidence })),
    wingsFound: raw.boxes.length > 0,
    lifeStage: raw.immatureId?.stage ?? null,
  }
}

/** `known` tells whether the AI can name a species at all, so an unknown label is not called wrong. */
export function detectMismatch(recorded: string, ai: AiPrediction | null, known: (species: string) => boolean = () => true): MismatchInfo | null {
  const label = canonical(recorded.trim())
  if (!ai || !label || ai.lifeStage) return null
  const labelSpecies = label.includes(' ') ? canonical(speciesOf(label)) : null
  const guess = ai.species && canonical(ai.species)
  const genus = guess ? genusOf(guess) : ai.genus
  if (genus && genus !== genusOf(labelSpecies ?? label)) {
    return { level: guess ? 'species' : 'genus', recorded, predicted: guess ?? genus, p: guess ? ai.top[0]?.p ?? 0 : ai.genusP }
  }
  if (!guess || !labelSpecies || guess === labelSpecies || !known(labelSpecies)) return null
  return { level: 'species', recorded, predicted: guess, p: ai.top[0]?.p ?? 0 }
}

export type LabelVerdict = 'agree' | 'disagree' | 'outside' | 'genus' | 'notCompared'
/** What the name on the label and the AI say together. No mismatch is not yet agreement: that takes the same species. */
export function labelVerdict(r: Pick<SpecimenRecord, 'recorded' | 'ocr' | 'ai' | 'mismatch' | 'ocrMismatch'>, known: (species: string) => boolean = () => true): LabelVerdict | null {
  if (r.mismatch || r.ocrMismatch) return 'disagree'
  const label = canonical((r.recorded.scientificName || r.ocr?.scientificName?.value || '').trim())
  if (!label || !(r.ai?.species ?? r.ai?.genus)) return null
  const species = label.includes(' ') ? canonical(speciesOf(label)) : null
  if (species && r.ai?.species && canonical(speciesOf(canonical(r.ai.species))) === species) return 'agree'
  if (r.ai?.lifeStage) return 'notCompared'
  return species && !known(species) ? 'outside' : 'genus'
}

export type BatchState = 'idle' | 'running' | 'paused'

export interface BatchHooks {
  /** Does all the work for one photo. */
  process: (id: string, signal: AbortSignal) => Promise<void>
  onState: (state: BatchState) => void
  onProgress: (done: number, total: number) => void
  onError?: (id: string, err: unknown) => void
}

export function createBatchRunner(hooks: BatchHooks) {
  let state: BatchState = 'idle'
  let abort: AbortController | null = null
  let wake: (() => void) | null = null
  const set = (s: BatchState) => { state = s; hooks.onState(s) }

  async function start(ids: readonly string[]): Promise<void> {
    if (state !== 'idle' || !ids.length) return
    const ctl = (abort = new AbortController())
    set('running')
    hooks.onProgress(0, ids.length)
    try {
      for (let i = 0; i < ids.length; i++) {
        if ((state as BatchState) === 'paused') await new Promise<void>((ok) => { wake = ok })
        if (ctl.signal.aborted) break
        try {
          await hooks.process(ids[i], ctl.signal)
        } catch (err) {
          if (ctl.signal.aborted) break
          hooks.onError?.(ids[i], err)
        }
        hooks.onProgress(i + 1, ids.length)
      }
    } finally {
      abort = null
      set('idle')
    }
  }
  function resume(): void {
    if (state !== 'paused') return
    set('running')
    wake?.()
    wake = null
  }
  return {
    start,
    pause: () => { if (state === 'running') set('paused') },
    resume,
    cancel: () => { abort?.abort(); if (state === 'paused') resume() },
    get state() { return state },
  }
}

/** The recorded sex against the label, or else against the estimate. */
export function detectSexMismatch(r: Pick<SpecimenRecord, 'recorded' | 'ocr' | 'museumSex'>): SexMismatch | null {
  const recorded = r.recorded.sex
  const label = r.ocr?.sex?.value ?? null
  const estimate = r.museumSex?.tier === 'Estimated' ? r.museumSex.sex : null
  if (recorded && label && recorded !== label) return { recorded, predicted: label, source: 'ocr' }
  const known = recorded ?? label
  return known && estimate && known !== estimate ? { recorded: known, predicted: estimate, source: 'ai' } : null
}

const labelKey = (m: MismatchInfo) => `label:${m.recorded}`
const sexKey = (m: SexMismatch) => `sex:${m.source}:${m.recorded}>${m.predicted}`
export type Conflict = 'species' | 'label' | 'sex'
/** What a curator still has to decide. A name settles the species, but never the sex, nor a label read after the decision. */
export function openConflicts(r: SpecimenRecord): Conflict[] {
  const settled = (key: string) => r.review.seen?.includes(key) ?? false
  return [
    ...(r.mismatch && r.review.status === 'pending' ? ['species' as const] : []),
    ...(r.ocrMismatch && !settled(labelKey(r.ocrMismatch)) ? ['label' as const] : []),
    ...(r.sexMismatch && !settled(sexKey(r.sexMismatch)) ? ['sex' as const] : []),
  ]
}
/** The settled conflicts after a decision on the name, or on the sex. */
export function settle(r: SpecimenRecord, what: 'label' | 'sex', done: boolean): string[] {
  const now = what === 'label' ? r.ocrMismatch && labelKey(r.ocrMismatch) : r.sexMismatch && sexKey(r.sexMismatch)
  return [...(r.review.seen ?? []).filter((k) => !k.startsWith(`${what}:`)), ...(done && now ? [now] : [])]
}

export const issueCount = (r: SpecimenRecord): number =>
  (r.mismatch || r.ocrMismatch ? 2 : 0) + (r.sexMismatch ? 2 : 0) + (r.qc?.issues.length ?? 0) + (r.duplicateGroup ? 1 : 0) + (r.problem ? 2 : 0)
