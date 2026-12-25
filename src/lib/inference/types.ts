export type InferenceMode = 'auto' | 'local' | 'server'
export type InstalledModelId = 'small' | 'full'

/** Crop scope: union of all detected wings, a 0-based wing box index, or the whole image without wing cropping. */
export type CropScope = 'union' | number | 'whole'

export type SideAndes = 'East' | 'West'
export type EcRegion = 'Costa' | 'Sierra' | 'Oriente' | 'Galapagos'

export interface RgbaImage {
  width: number
  height: number
  data: Uint8ClampedArray | Uint8Array
}

/** Normalized upright bounding box [x1, y1, x2, y2] in [0, 1]. */
export type NormBox = [number, number, number, number]

export interface WingBox {
  index: number
  box: NormBox
  confidence: number
}

export type LocationFilter =
  | null
  | { mode: 'country'; iso: string; name?: string; elev?: number | null }
  | { mode: 'region'; region: EcRegion; elev?: number | null }
  | { mode: 'coords'; lat: number; lon: number; iso?: string | null; source?: 'exif' | 'map' | 'manual'; elev?: number | null }

export interface BetaDisplayParams {
  a: number
  b: number
  c: number
}

export interface BetaDisplayCal {
  species: BetaDisplayParams
  genus: BetaDisplayParams
  method?: string
}

export interface DisplayConfidence {
  species: number
  genus: number
  genusName: string
  genera: Record<string, number>
  method: string
}

export type ImmatureStage = 'larva' | 'pupa'
export type ImmatureDecisionRank = 'species' | 'genus' | 'family' | 'abstain'

export interface ImmatureTaxonProb {
  name: string
  prob: number
  raw_prob: number
}

export interface ImmatureGenusCandidate {
  name: string
  family: string
  prob: number
  raw_prob: number
}

export interface ImmatureTriggeredBase {
  triggered: true
  stage: ImmatureStage
  route_score: number
  top3_genera: ImmatureGenusCandidate[]
  cutoffs: { species: number; genus: number; family: number }
  model_version: string
}

export interface ImmatureConfirmedResult extends ImmatureTriggeredBase {
  decision_rank: 'species' | 'genus' | 'family'
  family: ImmatureTaxonProb
  genus: ImmatureTaxonProb
  species: ImmatureTaxonProb
  abstain_reason: null
}

export interface ImmatureAbstainResult extends ImmatureTriggeredBase {
  decision_rank: 'abstain'
  family: ImmatureTaxonProb | null
  genus: ImmatureTaxonProb | null
  species: ImmatureTaxonProb | null
  abstain_reason: 'below_family_threshold' | 'inconsistent_taxonomy'
}

export type ImmatureTriggeredResult = ImmatureConfirmedResult | ImmatureAbstainResult

export interface ImmatureUnsupportedStageResult {
  triggered: false
  stage: 'egg'
  decision_rank: 'unsupported_stage'
  model_version: string
  abstain_reason: 'unsupported_stage'
}

export type ImmatureIdResult = ImmatureTriggeredResult | ImmatureUnsupportedStageResult

export interface LifeStageFlag {
  flag: string
  notAdult: number
}

export type CropStatus =
  | 'success'
  | 'centre_crop_fallback'
  | 'whole_image'
  | 'single_box'
  | 'reviewed_full_image_override'

/**
 * Unprioritized raw output returned identically by Fast local, Full local, and Server inference.
 * `fullLeaves` is display-merged (48 Option 1A merges + canonical names), unprioritized, and sums to 1.
 */
/** Encoder an embedding came from. Similarities only mean something between two of the same encoder. */
export type EmbeddingModelId = 'student_W2' | 'bioclip25h' | 'w1c_dinov2' | 'w1d_dinov3'

export interface TaggedEmbedding {
  modelId: EmbeddingModelId
  /** L2-normalized. */
  vector: Float32Array
}

export interface RawInferenceOutput {
  source: 'local' | 'server'
  modelKind: InstalledModelId | 'server'
  modelVersion: string
  endpointHost?: string | null
  scope: CropScope
  /** Unprioritized, Option 1A merged leaf probability distribution [taxonName, prob]. */
  fullLeaves: [string, number][]
  leafDistributionComplete: boolean
  /** Upright normalized union box of detected wings, or null if centre-crop fallback / whole. */
  wingBox: NormBox | null
  /** Upright normalized individual wing boxes BEFORE union (for numbered overlays and per-wing scope). */
  boxes: WingBox[]
  cropStatus: CropStatus
  attnRecrop?: boolean
  immatureId?: ImmatureIdResult | null
  lifeStage?: LifeStageFlag | null
  betaCal?: BetaDisplayCal | null
  /** Only when the request set `returnEmbeddings`. */
  embeddings?: TaggedEmbedding[]
  ms: number
}

export interface Candidate {
  name: string
  p: number
  oor?: boolean
}

export type Headline =
  | { kind: 'species'; name: string }
  | { kind: 'genus'; genus: string }
  | { kind: 'tribe' | 'subfamily'; name: string; p: number }
  | { kind: 'unsure' }

export interface GenusPick {
  genus: string
  p: number
  species: Candidate | null
}

export interface Rung {
  kind: 'genus' | 'tribe' | 'subfamily'
  name: string
  p: number
  sure: boolean
}

export interface SubspeciesHint {
  kind: 'species' | 'if'
  name: string
  p: number
  alt?: Candidate
  only: boolean
}

export type RankedSubspeciesRow = [name: string, prob: number, oor: 0 | 1]
export type RankedSpeciesRow = [name: string, prob: number, oor: 0 | 1, subspecies: RankedSubspeciesRow[]]
export type RankedGenusRow = [name: string, prob: number, oor: 0 | 1]

export interface IdentifyResult {
  source: 'local' | 'server'
  modelKind: InstalledModelId | 'server'
  modelVersion: string
  endpointHost?: string | null
  scope: CropScope
  /** True ONLY for Slot 1 Full + Immature and Server; strictly false for Fast (`small`). */
  calibrated: boolean
  /** Plain model badge: `'fast_model'` for Fast student, null for calibrated Slot 1. */
  modelBadge: 'fast_model' | null
  displayConfidence: DisplayConfidence | null
  headline: Headline
  twoGeneraTie: [GenusPick, GenusPick] | null
  rungs: Rung[]
  subspeciesHint: SubspeciesHint | null
  genus: RankedGenusRow[]
  genusAll: RankedGenusRow[]
  species: RankedSpeciesRow[]
  speciesAll: [string, number, 0 | 1][]
  subspecies: RankedSubspeciesRow[]
  subspeciesAll: RankedSubspeciesRow[]
  wingBox: NormBox | null
  boxes: WingBox[]
  cropStatus: RawInferenceOutput['cropStatus']
  attnRecrop: boolean
  immatureId: ImmatureIdResult | null
  lifeStage: LifeStageFlag | null
  priorMode: '' | 'coords' | 'country' | 'region'
  oorLabel: string
  oorTitle: string
  ms: number
}

export interface TaxonomyData {
  head: string
  tribes: string[]
  subfamilies: string[]
  species: Record<string, [number, number]>
}
