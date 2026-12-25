import type { EmbeddingModelId, InstalledModelId, NormBox, TaggedEmbedding } from '../lib/inference/types'

export type Sex = 'male' | 'female'
export type Side = 'dorsal' | 'ventral'

/** What the label, the imported table or the file name says about a specimen. */
export interface RecordedMeta {
  catalogNumber: string
  scientificName: string
  sex: Sex | null
  side: Side | null
  locality: string
  recordedBy: string
  eventDate: string
  source: 'table' | 'filename' | null
}

export interface ExifFacts {
  gps: { lat: number; lon: number } | null
  /** Local camera time, `YYYY-MM-DDTHH:MM:SS`. */
  takenAt: string | null
  make: string
  model: string
  orientation: number
}

export interface AiPrediction {
  modelKind: InstalledModelId | 'demo'
  modelVersion: string
  /** Species the model is sure enough to name, else null. */
  species: string | null
  genus: string | null
  /** Share of the best genus, on the same scale as `top`. */
  genusP: number
  subspecies: string | null
  /** Best three species, highest first. */
  top: { name: string; p: number }[]
  calibrated: boolean
  wingBoxes: { box: NormBox; confidence: number }[]
  /** False when no wing was detected and the model saw the middle of the photo instead. */
  wingsFound: boolean
  lifeStage: 'larva' | 'pupa' | 'egg' | null
}

export type QcIssue = 'blurry' | 'overexposed' | 'underexposed' | 'missingWings' | 'cardClipped'

export interface QcFlags {
  /** Laplacian variance of the sharpest tiles, at a fixed analysis size. */
  sharpness: number
  /** Share of pixels with every channel at 252 or above, leaving out a white backdrop that reaches the edge. */
  blownFraction: number
  /** 95th percentile of brightness, 0 to 255. */
  brightP95: number
  issues: QcIssue[]
}

export interface MismatchInfo {
  level: 'species' | 'genus'
  recorded: string
  predicted: string
  p: number
}

export type ReviewStatus = 'pending' | 'accepted_ai' | 'kept_label' | 'manual'

export interface ReviewState {
  status: ReviewStatus
  taxon: string | null
  flagged: boolean
  at: string | null
  /** The curator confirmed the species itself, which accepting an AI name does not. */
  verified?: boolean
  /** Conflicts the curator has settled, by what they said. A conflict that says something new is open again. */
  seen?: string[]
}

/** What the wings of the photo say. Turns are clockwise degrees. */
export interface WingAttributes {
  side: Side | 'mixed' | 'unsure'
  /** Probability of dorsal over all wings, or null without a usable wing. */
  pDorsal: number | null
  wings: WingFound[]
  /** Turn that sets the photo upright. Null when fewer than three wings can be read. */
  turn: 0 | 90 | 180 | 270 | null
}
export interface WingFound {
  box: NormBox
  position: WingPosition | null
  pDorsal: number
  pForewing: number
  /** Outline of the wing, as shares of the photo. Missing in sessions read before wings were measured. */
  polygon?: Point[]
  /** Share of the photo the wing covers, counted on the mask itself. */
  areaShare?: number
}
export type Point = [number, number]
export type WingPosition = 'forewing_left' | 'forewing_right' | 'hindwing_left' | 'hindwing_right'

/** The colour card of a photo. Places are shares of the photo, neutral patches go from white to black. */
export interface ColorCard {
  neutrals: { center: Point; rgb: Point3 }[]
  /** Colour patches by column (1 next to the neutrals) and row. Empty when they could not be read. */
  chromatic: { col: number; row: number; name: string; center: Point; rgb: Point3 }[]
  /** Half the side of the sampled square, as shares of the photo. */
  half: Point
  bounds: NormBox
  /** Distance between patch centres in pixels of the full photo. */
  pitchPx: number
  /** Base64 of the 18 neutral values, with the flags of the lookup table. */
  wire: [string, number]
  highlightClipped: boolean
  /** Share of the white patch at 252 or above. */
  clippedFraction: number
  /** Mean over the colour patches, which the curve never sees. Null without them. */
  deltaE2000Before: number | null
  deltaE2000After: number | null
}
export type Point3 = [number, number, number]

/** Evenly spaced ticks. Nothing here says what distance a tick stands for. */
export interface RulerReading {
  /** Ends of the tick row, and the way the ticks point, as shares of the photo. */
  from: Point
  to: Point
  /** First tick after `from`, and the step, as shares of the row. */
  offset: number
  step: number
  /** Which of ten ticks is a long one. */
  major: number
  /** In pixels of the full photo. */
  pxPerTick: number
}
export interface ScaleCaliper { x1: number; y1: number; x2: number; y2: number; mm: number }
export type TransparencyReason = 'noWings' | 'singleBackground' | 'whiteClipped' | 'misaligned' | 'noLocalBackground' | 'tooSmall'
export type Transparency =
  | { status: 'ok'; pct: number; hyalineFrac: number; iou: number }
  | { status: 'abstain'; reason: TransparencyReason }
export interface Morphometrics { ruler: RulerReading | null; transparency: Transparency }

export interface MimicryRing {
  ring: string | null
  status: 'monomorphic' | 'polymorphic' | 'sex_dependent' | 'unknown'
  rings?: string[]
  source: 'Doré et al. (2022)'
}

/** Provisional by contract: there is no stronger tier than `Estimated`. */
export interface MuseumSexCall {
  tier: 'Estimated' | 'Abstain'
  sex: Sex | null
  confidence: number | null
  reason: 'unverified' | 'ithomiini' | 'ineligible' | 'lowConfidence' | 'noEmbedding' | null
  /** Photos that went into it. */
  views?: string[]
}

export interface OcrField { value: string; confidence: number; box: NormBox | null }
export interface OcrResult {
  pack: 'envelope' | 'pinlabel'
  lines: { text: string; confidence: number; box: NormBox }[]
  catalogNumber: OcrField | null
  scientificName: OcrField | null
  locality: OcrField | null
  /** ISO code of the country the label names, when the place table knows it. */
  countryCode?: string | null
  date: OcrField | null
  /** Pin labels: from the two sex models only. Envelopes: from the text. */
  sex: (OcrField & { value: Sex }) | null
  /** Clockwise turn that makes the text upright. */
  turn?: 0 | 90 | 180 | 270
  turnSure?: boolean
  /** Museum the camera position lies at, so it is not taken for the place of collection. */
  atMuseum?: string | null
}

/** Turn proposed for a photo that has not been turned yet. `camera` means the usual turn of the same camera. */
export interface TurnSuggestion { turn: 0 | 90 | 180 | 270; by: 'wings' | 'label' | 'camera'; sure: boolean }

export interface SexMismatch { recorded: Sex; predicted: Sex; source: 'ocr' | 'ai' }

export interface SpecimenRecord {
  /** Path inside the chosen folder, unique in a session. */
  id: string
  fileName: string
  size: number
  lastModified: number
  /** SHA-256 of the file everything below was read from. Null until it was read, and in older sessions. */
  contentHash: string | null
  kind: 'image' | 'raw' | 'heic'
  /** RAW files that belong to the same shot as this JPEG. */
  companions: string[]
  width: number
  height: number
  recorded: RecordedMeta
  exif: ExifFacts | null
  ai: AiPrediction | null
  qc: QcFlags | null
  dHash: string | null
  /** Colours of the same 9 x 8 copy the hash comes from, as hex digits. */
  colors: string | null
  mismatch: MismatchInfo | null
  duplicateGroup: string | null
  dvPartner: string | null
  review: ReviewState
  /** Where the file is now, once renamed. `id` stays the path it was opened with. */
  path: string | null
  /** Clockwise turn chosen here and not yet in the file. */
  rotation: 0 | 90 | 180 | 270
  /** The file has no Orientation tag, so its rotation can only go into an export. */
  exportOnlyRotation: boolean
  attributes: WingAttributes | null
  suggestedTurn: TurnSuggestion | null
  museumSex: MuseumSexCall | null
  ocr: OcrResult | null
  /** Species read on the label against the AI, when the table has none. */
  ocrMismatch: MismatchInfo | null
  sexMismatch: SexMismatch | null
  /** False once a photo was searched and has no card. Null before. */
  colorCard: ColorCard | false | null
  morphometrics: Morphometrics | null
  scaleCaliper: ScaleCaliper | null
  /** The curator said that a tick is 1 mm, or that the card has the standard size. */
  scaleConfirmed: boolean
  mimicry: MimicryRing | null
  /** `unreadable` when neither the browser nor the RAW preview reader could open the photo. */
  problem: 'unreadable' | null
}

export interface CurateSession {
  id: string
  name: string
  mode: 'handle' | 'files' | 'demo'
  handle: FileSystemDirectoryHandle | null
  createdAt: string
  updatedAt: string
  total: number
  reviewed: number
  /**
   * Newest finished rename of the folder that the saved names already reflect. Null when there was none yet.
   * Absent in sessions saved before this was kept, and in those opened without access to the folder's log.
   */
  lastRenameBatchId?: string | null
  /** An unfinished rename whose files the names follow: the first name of each file in it, and where it was found. */
  openRename?: { batchId: string; places: [src: string, now: string][] } | null
}

export interface DuplicateGroup {
  id: string
  members: string[]
}

export interface DvPair {
  dorsal: string
  ventral: string
  basis: 'catalogNumber' | 'similarity'
}

export interface StoredEmbedding {
  recordId: string
  embeddings: TaggedEmbedding[]
}

export type { EmbeddingModelId, TaggedEmbedding }

export interface SourceFile {
  file: File
  relativePath: string
}

export interface ExportColumnConfig {
  key: string
  value: (r: SpecimenRecord) => string | number | null | undefined
}

export type TriageFilter = 'all' | 'review' | 'mismatch' | 'duplicates' | 'qc' | 'unrotated'
export type TriageSort = 'name' | 'issues' | 'taxon' | 'date'
export type TriageTone = 'ok' | 'warn' | 'danger' | 'none'

export const emptyRecorded = (): RecordedMeta => ({
  catalogNumber: '', scientificName: '', sex: null, side: null, locality: '', recordedBy: '', eventDate: '', source: null,
})

export const phase3Fields = (): Pick<SpecimenRecord, 'contentHash' | 'colorCard' | 'morphometrics' | 'scaleCaliper' | 'scaleConfirmed' | 'mimicry'> => ({
  contentHash: null, colorCard: null, morphometrics: null, scaleCaliper: null, scaleConfirmed: false, mimicry: null,
})

/** Also fills records saved before these fields existed. */
export const phase2Fields = (): Pick<SpecimenRecord, 'path' | 'rotation' | 'exportOnlyRotation' | 'attributes' | 'suggestedTurn' | 'museumSex' | 'ocr' | 'ocrMismatch' | 'sexMismatch'> => ({
  path: null, rotation: 0, exportOnlyRotation: false, attributes: null, suggestedTurn: null, museumSex: null, ocr: null, ocrMismatch: null, sexMismatch: null,
})

export function newRecord(src: SourceFile, kind: SpecimenRecord['kind'], companions: string[] = []): SpecimenRecord {
  return {
    id: src.relativePath,
    fileName: src.file.name,
    size: src.file.size,
    lastModified: src.file.lastModified,
    kind,
    companions,
    width: 0,
    height: 0,
    recorded: emptyRecorded(),
    exif: null,
    ai: null,
    qc: null,
    dHash: null,
    colors: null,
    mismatch: null,
    duplicateGroup: null,
    dvPartner: null,
    review: { status: 'pending', taxon: null, flagged: false, at: null },
    ...phase2Fields(),
    ...phase3Fields(),
    problem: null,
  }
}
