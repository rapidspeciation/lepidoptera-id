/** The open Curate session: photos, decisions, batch progress and saving. One session is open at a time. */
import { computed, reactive, ref, shallowRef } from 'vue'
import { activeLocalModel, curateBusy, fullOomTripped, isOnline, notifyOomTrip, packManager, packSnapshot, runningRoute } from '../../lib/appState'
import { MAX_UPLOAD_EDGE } from '../../lib/geo/exifGps'
import type { InstalledModelId } from '../../lib/inference/types'
import { loadTaxonomyData } from '../../lib/taxonomy/taxonomyData'
import { canonical, loadTaxonNames } from '../../lib/taxonomy/taxonNames'
import { speciesOf, type TaxonVocabDoc } from '../../lib/taxonomy/taxonTree'
import { matchRows, parseFileName, parseMetadataTable } from '../io/csvImport'
import { createCurateOfflineCache } from '../io/curateOfflineCache'
import { createDemoFiles, demoAttributes, demoPrediction, demoTable } from '../io/demoDataset'
import { createFileMutations, sha256, type FileMutations, type ItemCheck, type MutationResult, type Recovery, type RenameBatch } from '../io/fileMutations'
import { calibratedJpeg, wingMaskFiles } from '../io/derivatives'
import { finalName, tableWithNames } from '../io/exports'
import { allowChanges, buildRecords, isTableName, readFolder, reconcile, reopenFolder, type OpenedFolder } from '../io/folderAccess'
import { turnOrientation } from '../io/orientation'
import { currentPath, specimenKey, splitPath, uniqueId, type RenameOp, type RenameRow } from '../io/renamePlan'
import { blobEntry, partManifest, zipPartName, zipParts, type PartLists, type ZipEntry, type ZipPart } from '../io/storeZip'
import { analyzePhoto, createDecodeQueue, decodePhoto, drawTurned, drawUpright, createThumbCache, MAX_MEMORY_THUMBS, toJpeg, UnreadablePhotoError } from '../io/thumbnailStream'
import { createBatchRunner, detectMismatch, detectSexMismatch, issueCount, openConflicts, predictionFrom, settle, type BatchState } from '../pipeline/curateBatch'
import { lutsFromWire } from '../pipeline/colorCalibration'
import { loadMimicry, mimicryOf, type MimicryTable } from '../pipeline/mimicryLookup'
import { MEASURE_EDGE, turnMeasures } from '../pipeline/morphometrics'
import { createCuratePackManager, type CuratePackManager } from '../pipeline/curatePacks'
import { createCurateScheduler, type CurateScheduler } from '../pipeline/curateScheduler'
import { findDuplicatesSoftly, findDvPairs } from '../pipeline/embeddings'
import { ID_SCHEMES, type IdSchemeChoice } from '../pipeline/idSchemes'
import { normTurn, turnBox } from '../pipeline/image'
import { OCR_EDGE, type LabelPack } from '../pipeline/labelOcr'
import { createPlaceFinder, createTaxonFinder, museumAt, structureLabel, type Gazetteer, type LabelTables, type MuseumTable } from '../pipeline/labelParsers'
import { encodeTaxon, museumSex, verifiedSpecies, type MuseumSexModel, type MuseumSexTables } from '../pipeline/museumSex'
import { planTurns, turnWing, WING_EDGE } from '../pipeline/wingAttributes'
import { qcIssues } from '../pipeline/qcFlags'
import { newRecord, phase2Fields, phase3Fields, type CurateSession, type ColorCard, type ScaleCaliper, type ReviewStatus, type SpecimenRecord, type TaggedEmbedding, type TriageFilter, type TriageSort, type TriageTone } from '../types'
import { createCurateDb, type CurateDb } from './curateDb'

const CHECKPOINT_ITEMS = 5
const CHECKPOINT_MS = 2000
const WORKER_IDLE_MS = 60_000
const natural = new Intl.Collator(undefined, { numeric: true }).compare

export const recordedSpecies = (r: SpecimenRecord): string => r.recorded.scientificName.trim()

export function needsReview(r: SpecimenRecord): boolean {
  if (r.review.flagged || openConflicts(r).length) return true
  if (r.review.status !== 'pending') return false
  return Boolean(r.problem || r.qc?.issues.length || !recordedSpecies(r))
}

export function matchesFilter(r: SpecimenRecord, f: TriageFilter): boolean {
  switch (f) {
    case 'review': return needsReview(r)
    case 'mismatch': return Boolean(r.mismatch || r.ocrMismatch || r.sexMismatch)
    case 'duplicates': return r.duplicateGroup !== null || r.dvPartner !== null
    case 'unrotated': return r.rotation !== 0 || Boolean(r.suggestedTurn?.turn)
    case 'qc': return Boolean(r.problem || r.qc?.issues.length)
    default: return true
  }
}

export function toneOf(r: SpecimenRecord): TriageTone {
  if (r.review.flagged) return 'warn'
  if (openConflicts(r).length) return 'danger'
  if (r.review.status !== 'pending') return 'ok'
  if (r.problem) return 'danger'
  return r.qc?.issues.length ? 'warn' : 'none'
}

/** Steps of a batch the person can switch off. A step whose pack is not installed never runs. */
export type CurateModule = 'field' | 'wings' | 'morphometrics' | 'colorCalibration' | 'museumSex' | 'ocr'
export type Derivative = 'color' | 'masks'
/** What the label reader looks for. The list of known numbers stays in memory: it can be private. */
export interface OcrSettings { pack: LabelPack; scheme: IdSchemeChoice; lexicon: string[] }
const OCR_SETTINGS_KEY = 'lepidoptera-id:curate-labels'
function savedOcrSettings(): OcrSettings {
  const out: OcrSettings = { pack: 'envelope', scheme: { id: 'generic', pattern: '' }, lexicon: [] }
  try {
    const old = JSON.parse(localStorage.getItem(OCR_SETTINGS_KEY) ?? '{}') as Partial<OcrSettings>
    if (old.pack === 'pinlabel') out.pack = 'pinlabel'
    if (old.scheme && old.scheme.id in ID_SCHEMES) out.scheme = { id: old.scheme.id, pattern: String(old.scheme.pattern ?? '') }
  } catch { /* first visit, or storage is blocked */ }
  return out
}
export type FileChangeError = 'denied' | 'readOnly'

export function createCurateStore(db: CurateDb = createCurateDb(), parts: { packs?: CuratePackManager; scheduler?: CurateScheduler } = {}) {
  const packs = parts.packs ?? createCuratePackManager()
  const scheduler = parts.scheduler ?? createCurateScheduler({
    fieldRoute: runningRoute,
    releaseField: () => packManager.engine.disposeWorker(),
    baseUrl: typeof location === 'undefined' ? 'http://localhost/' : new URL(import.meta.env.BASE_URL, location.href).href,
  })
  const modules = reactive<Record<CurateModule, boolean>>({ field: true, wings: true, morphometrics: true, colorCalibration: true, museumSex: true, ocr: true })
  const ocrSettings = reactive<OcrSettings>(savedOcrSettings())
  function setOcrSettings(next: Partial<OcrSettings>): void {
    Object.assign(ocrSettings, next)
    try { localStorage.setItem(OCR_SETTINGS_KEY, JSON.stringify({ pack: ocrSettings.pack, scheme: ocrSettings.scheme })) } catch { /* kept for this visit */ }
  }
  /** Set while files in the folder change. */
  const changing = ref<{ kind: 'rename' | 'rotate' | 'export'; done: number; total: number } | null>(null)
  /** A rename that a crash or an error left half done. */
  const recovery = shallowRef<Recovery | null>(null)
  /** Files the folder's own logs can still give their first name or turn back. */
  const undoable = shallowRef({ renamed: 0, rotated: 0 })
  const session = shallowRef<CurateSession | null>(null)
  const saved = shallowRef<CurateSession[]>([])
  const records = ref<SpecimenRecord[]>([])
  const byId = computed(() => new Map(records.value.map((r) => [r.id, r])))
  const filter = ref<TriageFilter>('all')
  const sort = ref<TriageSort>('name')
  const search = ref('')
  const opening = ref(false)
  const batch = reactive({ state: 'idle' as BatchState, done: 0, total: 0 })
  /** Photos whose original file is not connected, after a reload. */
  const connected = ref(0)
  const saveFailed = ref(false)
  const thumbUrls = reactive(new Map<string, string>())
  const vocab = shallowRef<TaxonVocabDoc | null>(null)

  const files = new Map<string, File>()
  /** RAW files that ride along with a photo, by path. */
  const raws = new Map<string, File>()
  const embeddings = new Map<string, TaggedEmbedding[]>()
  const queue = createDecodeQueue()
  const thumbs = createThumbCache(undefined, (id) => thumbUrls.delete(id))
  /** Photos the large model has read in this visit, even if it gave no vector. */
  const triedFull = new Set<string>()
  /** Pixels per tick of confirmed rulers whose photo was turned since, so the new measure keeps the confirmation. */
  const confirmedTicks = new Map<string, number>()
  /** Photos on screen, whose previews must stay in memory. */
  const onScreen = new Set<string>()
  const photoJobs = new Map<string, { forAi: boolean; cancels: (() => boolean)[]; done: Promise<Blob | null> }>()
  const dirty = new Set<string>()
  /** Changes a full or blocked storage refused, sent again with the next save. */
  const refused = new Set<string>()
  let savesRunning = 0
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let saving: Promise<void> = Promise.resolve()
  let leaves = new Set<string>()
  /** Goes up when a session closes, so work still running for it never lands in the next one. */
  let visit = 0
  let batchJob: { visit: number; done: Promise<void> } | null = null

  const known = (species: string) => !leaves.size || leaves.has(species)
  const updateBusy = () => { curateBusy.value = changing.value !== null || batch.state !== 'idle' || dirty.size > 0 || savesRunning > 0 }

  let mimicryTable: MimicryTable | null = null
  /** The table arrives with the offline set, which can still be on its way when the first folder opens. */
  async function loadRings(): Promise<void> {
    if (mimicryTable || typeof caches === 'undefined') return
    mimicryTable = await loadMimicry(async (path) => createCurateOfflineCache().readTable(path))
    if (mimicryTable) for (const r of records.value) { const had = r.mimicry?.status; refresh(r); if (r.mimicry?.status !== had) touch(r.id) }
  }

  async function loadReference(): Promise<void> {
    await loadRings()
    await loadTaxonNames().catch(() => false)
    if (vocab.value) return
    try {
      const res = await fetch(`${import.meta.env.BASE_URL}data/taxon_vocab.json`)
      if (!res.ok) return
      const doc = (await res.json()) as TaxonVocabDoc
      leaves = new Set(doc.leaves.map(speciesOf))
      vocab.value = doc
    } catch { /* names can still be typed by hand */ }
  }

  // ---- saving ----
  function checkpoint(): Promise<void> {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = null
    const opened = session.value
    if (!opened || !dirty.size) return saving
    const ids = [...new Set([...refused, ...dirty])]
    // Emptied before the save, so a decision made while it runs goes into the next one.
    dirty.clear()
    refused.clear()
    savesRunning++
    saving = saving.then(async () => {
      const s = session.value?.id === opened.id ? session.value : opened
      const list = ids.map((id) => byId.value.get(id)).filter((r): r is SpecimenRecord => Boolean(r))
      try {
        if (s.mode !== 'demo') {
          s.updatedAt = new Date().toISOString()
          s.total = records.value.length
          s.reviewed = records.value.filter((r) => r.review.status !== 'pending').length
          await db.saveBoth(s, JSON.parse(JSON.stringify(list)) as SpecimenRecord[])
        }
        saveFailed.value = false
      } catch {
        // Storage is full or blocked. Work goes on, and the person is told to export.
        saveFailed.value = true
        for (const id of ids) refused.add(id)
      }
      savesRunning--
      updateBusy()
    })
    return saving
  }
  function touch(id: string): void {
    dirty.add(id)
    updateBusy()
    if (dirty.size >= CHECKPOINT_ITEMS) void checkpoint()
    else saveTimer ??= setTimeout(() => void checkpoint(), CHECKPOINT_MS)
  }

  // ---- relations between photos ----
  async function relate(): Promise<void> {
    const look = (id: string) => embeddings.get(id)
    const mine = visit
    const alike = await findDuplicatesSoftly(records.value, look)
    if (mine !== visit) return
    const group = new Map(alike.flatMap((g) => g.members.map((m) => [m, g.id] as const)))
    const partner = new Map(findDvPairs(records.value, look).flatMap((p) => [[p.dorsal, p.ventral], [p.ventral, p.dorsal]] as const))
    for (const r of records.value) {
      const g = group.get(r.id) ?? null
      const p = partner.get(r.id) ?? null
      if (g !== r.duplicateGroup || p !== r.dvPartner) {
        r.duplicateGroup = g
        r.dvPartner = p
        touch(r.id)
      }
    }
  }
  function refresh(r: SpecimenRecord): void {
    r.mismatch = detectMismatch(recordedSpecies(r), r.ai, known)
    r.ocrMismatch = recordedSpecies(r) ? null : detectMismatch(r.ocr?.scientificName?.value ?? '', r.ai, known)
    r.sexMismatch = detectSexMismatch(r)
    if (r.qc) r.qc.issues = [...qcIssues(r.qc, r.ai ? r.ai.wingBoxes.length : null), ...(r.colorCard && r.colorCard.highlightClipped ? ['cardClipped' as const] : [])]
    const name = finalName(r)
    r.mimicry = mimicryTable ? (name ? mimicryOf(name, mimicryTable) : null) : r.mimicry
  }

  // ---- photos ----
  async function analyze(r: SpecimenRecord, forAi: boolean): Promise<Blob | null> {
    const file = files.get(r.id)
    const mine = visit
    if (!file) return null
    try {
      const a = await analyzePhoto(file, r.kind, forAi ? MAX_UPLOAD_EDGE : 0)
      // Tells a copied file with a new date from another photo later on.
      const contentHash = r.contentHash ?? (await sha256(file).catch(() => null))
      if (mine !== visit) return null
      Object.assign(r, { contentHash, width: a.width, height: a.height, exif: a.exif, qc: a.qc, dHash: a.dHash, colors: a.colors, problem: null })
      refresh(r)
      // A long batch must not push the previews on screen out of memory.
      if (onScreen.has(r.id) || thumbs.size < MAX_MEMORY_THUMBS) thumbUrls.set(r.id, thumbs.set(r.id, a.thumb))
      if (session.value && session.value.mode !== 'demo') await db.saveThumb(session.value.id, r.id, a.thumb).catch(() => {})
      return a.forAi
    } catch (err) {
      if (!(err instanceof UnreadablePhotoError)) throw err
      if (mine === visit) r.problem = 'unreadable'
      return null
    } finally {
      if (mine === visit) touch(r.id)
    }
  }
  /** One decode per photo, shared by its card and the batch when both ask at once. */
  function analyzeOnce(r: SpecimenRecord, forAi: boolean, cancelled: () => boolean = () => false): Promise<Blob | null> {
    const running = photoJobs.get(r.id)
    if (running && (running.forAi || !forAi)) {
      running.cancels.push(cancelled)
      return running.done
    }
    if (running) return running.done.catch(() => null).then(() => analyzeOnce(r, forAi, cancelled))
    const cancels = [cancelled]
    const job = { forAi, cancels, done: queue.add(() => analyze(r, forAi), () => cancels.every((c) => c())) }
    photoJobs.set(r.id, job)
    const clear = () => { if (photoJobs.get(r.id) === job) photoJobs.delete(r.id) }
    job.done.then(clear, clear)
    return job.done
  }

  /** Preview for a card: from memory, else saved, else decoded. `cancelled` drops cards that scrolled away. */
  async function ensureThumb(id: string, cancelled: () => boolean): Promise<void> {
    const cached = thumbs.get(id)
    if (cached) { thumbUrls.set(id, cached); return }
    const r = byId.value.get(id)
    if (!r || r.problem) return
    const mine = visit
    const gone = () => cancelled() || mine !== visit
    try {
      if (r.dHash && session.value && session.value.mode !== 'demo') {
        const sid = session.value.id
        const stored = await queue.add(() => db.thumb(sid, id).catch(() => null), gone)
        if (gone()) return
        if (stored) { thumbUrls.set(id, thumbs.set(id, stored)); return }
      }
      await analyzeOnce(r, false, gone)
      // The batch may have measured it without keeping the preview, because the card was not on screen yet.
      if (!gone() && !thumbs.get(id) && r.dHash && session.value) {
        const saved = await db.thumb(session.value.id, id).catch(() => null)
        if (saved && !gone()) thumbUrls.set(id, thumbs.set(id, saved))
      }
    } catch { /* scrolled away before its turn */ }
  }
  function watchCard(id: string, visible: boolean): void {
    if (!visible) { onScreen.delete(id); return }
    onScreen.add(id)
    void ensureThumb(id, () => !onScreen.has(id))
  }
  /** A preview as a file, for the printable report. */
  async function thumbBlob(id: string): Promise<Blob | null> {
    const kept = thumbs.blob(id) ?? (session.value && (await db.thumb(session.value.id, id).catch(() => null)))
    const file = files.get(id)
    const r = byId.value.get(id)
    if (kept || !file || !r || r.problem) return kept ?? null
    return queue.add(() => analyzePhoto(file, r.kind)).then((a) => a.thumb, () => null)
  }

  // ---- batch ----
  function localModel(): InstalledModelId | null {
    const { small, full } = packSnapshot.value.models
    if (full && !fullOomTripped.value && (activeLocalModel.value === 'full' || !small)) return 'full'
    return small ? 'small' : null
  }
  /** Photos never leave the computer: Curate only ever uses a model installed on it. */
  const hasModel = computed(() => localModel() !== null)

  const wingsOn = () => modules.wings && packs.states.curate_attributes.installed && session.value?.mode !== 'demo'
  const fieldPending = (r: SpecimenRecord) => (session.value?.mode === 'demo' ? !r.ai : !r.dHash || (hasModel.value && modules.field && !r.ai) || needsFull(r))
  const wingsPending = (r: SpecimenRecord) => wingsOn() && !r.ai?.lifeStage && (!r.attributes || (modules.morphometrics && r.attributes.wings.some((w) => !w.polygon)))
  const cardPending = (r: SpecimenRecord) => modules.colorCalibration && r.colorCard === null
  const measurePending = (r: SpecimenRecord) => cardPending(r) || (modules.morphometrics && (!r.morphometrics || wingsPending(r)))

  const ocrPack = computed(() => (ocrSettings.pack === 'envelope' ? 'curate_ocr_envelope' as const : 'curate_ocr_pinlabel' as const))
  const ocrOn = () => modules.ocr && packs.states[ocrPack.value].installed && session.value?.mode !== 'demo'
  const ocrPending = (r: SpecimenRecord) => ocrOn() && r.ocr?.pack !== ocrSettings.pack

  async function imageOf(r: SpecimenRecord, file: File, edge: number) {
    const p = await decodePhoto(file, r.kind)
    let canvas: HTMLCanvasElement | null = null
    try {
      canvas = drawUpright(p, edge)
      const { width, height, data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
      return { width, height, data }
    } finally {
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
      p.bitmap.close()
    }
  }

  let labelTables: Promise<LabelTables & { museums: MuseumTable | null }> | null = null
  /** Without the place table, as on a development server, a label simply gives no locality. */
  const loadLabelTables = () => (labelTables ??= (async () => {
    const names = await fetch(`${import.meta.env.BASE_URL}data/taxon_name_map.json`).then((res) => (res.ok ? res.json() : null)).catch(() => null) as { species?: Record<string, string>; leaves?: Record<string, string> } | null
    const gazetteer = await (async () => createCurateOfflineCache().readTable<Gazetteer>('curate/gazetteer.json'))().catch(() => null)
    const museums = await (async () => createCurateOfflineCache().readTable<MuseumTable>('curate/museum_hq.json'))().catch(() => null)
    const tagger = packs.states.curate_ocr_pinlabel.installed ? await packs.readJson<{ weights: number[] }>('compact_locality_tagger_full_dev400.json').catch(() => null) : null
    return {
      taxon: vocab.value && createTaxonFinder({ leaves: vocab.value.leaves, synonyms: { ...names?.species, ...names?.leaves } }),
      place: gazetteer && createPlaceFinder(gazetteer),
      tagger: tagger?.weights ?? null,
      museums,
    }
  })())
  async function readLabelOf(r: SpecimenRecord, signal: AbortSignal): Promise<void> {
    const file = files.get(r.id)
    const mine = visit
    if (!file || !ocrPending(r) || r.problem) return
    const pack = ocrSettings.pack
    const [chars, tables] = [await packs.readJson<string[]>('envelope_reader_rec_chars.json'), await loadLabelTables()]
    if (!chars) return
    const image = await imageOf(r, file, OCR_EDGE)
    const options = { scheme: { ...ocrSettings.scheme }, lexicon: [...ocrSettings.lexicon], chars }
    const reading = await scheduler.run(ocrPack.value, { type: pack, image, options }, signal)
    if (mine !== visit || files.get(r.id) !== file) return
    r.ocr = structureLabel(reading, tables, image.width / image.height)
    if (r.exif?.gps && tables.museums) r.ocr.atMuseum = museumAt(r.exif.gps, tables.museums)
    refresh(r)
    touch(r.id)
  }
  /** Drops what the labels said, so the next batch reads them again with the present settings. */
  function readLabelsAgain(): void {
    for (const r of records.value) if (r.ocr) { r.ocr = null; refresh(r); touch(r.id) }
    void runBatch()
  }

  async function readWingsOf(r: SpecimenRecord, signal: AbortSignal): Promise<void> {
    const file = files.get(r.id)
    const mine = visit
    if (!file || !wingsPending(r) || r.problem) return
    const image = await imageOf(r, file, WING_EDGE)
    const attributes = await scheduler.run('curate_attributes', { type: 'wings', image }, signal)
    if (mine !== visit || files.get(r.id) !== file) return
    r.attributes = attributes
    r.morphometrics = null
    touch(r.id)
  }

  /** Colour card first, because its curves make the light on the wings comparable. One decode serves both. */
  async function measureOne(r: SpecimenRecord, signal: AbortSignal): Promise<void> {
    const file = files.get(r.id)
    const mine = visit
    if (!file || !measurePending(r) || r.problem) return
    const image = await imageOf(r, file, MEASURE_EDGE)
    const gone = () => mine !== visit || files.get(r.id) !== file
    if (cardPending(r)) {
      const card = await scheduler.run('curate_attributes', { type: 'card', image, fullWidth: r.width }, signal)
      if (gone()) return
      r.colorCard = card ?? false
      if (card) r.morphometrics = null
    }
    if (modules.morphometrics && !r.morphometrics) {
      // A photo on its side is measured upright. The turn is known only when the wings are sure of it.
      const plain = JSON.parse(JSON.stringify({ wings: r.attributes?.wings ?? [], card: r.colorCard || null, turn: r.attributes?.turn ?? 0 }))
      const out = await scheduler.run<'measure'>('curate_attributes', { type: 'measure', image, fullWidth: r.width, ...plain }, signal)
      if (gone()) return
      // What was confirmed until now was the card, not these ticks.
      if (out.ruler) r.scaleConfirmed = Math.abs(out.ruler.pxPerTick / (confirmedTicks.get(r.id) ?? 0) - 1) < 0.02
      confirmedTicks.delete(r.id)
      r.morphometrics = out
    }
    refresh(r)
    touch(r.id)
  }
  function setCaliper(id: string, caliper: ScaleCaliper | null): void {
    const r = byId.value.get(id)
    if (!r) return
    r.scaleCaliper = caliper
    touch(id)
  }
  /** What the unit of a photo rests on, leaving out a line drawn by hand. */
  const unitOf = (r: SpecimenRecord) => (r.morphometrics?.ruler ? 'ruler' : r.colorCard ? 'card' : null)
  /** The curator vouches for the unit: a tick is 1 mm, or the card has the standard size. `all` does it for every photo with the same kind of scale. */
  function confirmMetricRuler(id: string, opts: { all?: boolean; value?: boolean } = {}): void {
    const one = byId.value.get(id)
    const unit = one && unitOf(one)
    if (!unit) return
    const value = opts.value ?? true
    for (const r of opts.all ? records.value : [one]) {
      if (unitOf(r) !== unit || r.scaleConfirmed === value) continue
      r.scaleConfirmed = value
      touch(r.id)
    }
  }

  /** Proposes a turn for every photo that has none chosen, camera by camera. */
  function suggestTurns(): void {
    const plan = planTurns(records.value.map((r) => ({
      id: r.id,
      wings: r.attributes?.turn ?? null,
      wingCount: r.attributes?.wings.length ?? null,
      label: r.ocr?.turnSure ? r.ocr.turn ?? null : null,
      landscape: r.width && r.width !== r.height ? r.width > r.height : null,
      orientation: r.exif?.orientation ?? null,
      camera: `${r.exif?.make ?? ''} ${r.exif?.model ?? ''}`.trim(),
    })))
    for (const r of records.value) {
      const next = plan.get(r.id) ?? null
      if (JSON.stringify(next) === JSON.stringify(r.suggestedTurn)) continue
      r.suggestedTurn = next
      touch(r.id)
    }
  }

  let sexTables: Promise<MuseumSexTables | null> | null = null
  const sexRules = shallowRef<MuseumSexTables | null>(null)
  const loadSexTables = () => (sexTables ??= Promise.all([
    packs.readJson<MuseumSexModel>('model.json'),
    packs.readJson<MuseumSexTables['eligibility']>('eligibility.json'),
    packs.readJson<MuseumSexTables['calibration']>('calibration.json'),
  ]).then(([model, eligibility, calibration]) => (sexRules.value = model && eligibility && calibration ? { model, eligibility, calibration } : null)))
  const sexOn = () => modules.museumSex && packs.states.curate_museum_sex.installed && session.value?.mode !== 'demo'

  const bySpecimen = computed(() => {
    const map = new Map<string, SpecimenRecord[]>()
    for (const r of records.value) {
      const key = specimenKey(r).trim().toLowerCase()
      const group = map.get(key)
      if (group) group.push(r)
      else if (key) map.set(key, [r])
    }
    return map
  })
  const specimenOf = (r: SpecimenRecord): SpecimenRecord[] => bySpecimen.value.get(specimenKey(r).trim().toLowerCase()) ?? [r]
  const sexVector = (id: string) => embeddings.get(id)?.find((e) => e.modelId === 'bioclip25h')
  /** All photos of the specimen speak together, checked or not. Only one verified as another species stays out. */
  const sexViews = (r: SpecimenRecord, species: string) =>
    specimenOf(r).filter((x) => sexVector(x.id) && (verifiedSpecies(x) ?? species) === species)
  /** True when the estimate rests on another species or on other photos than it would now. */
  function sexIsStale(r: SpecimenRecord): boolean {
    const [call, species] = [r.museumSex, verifiedSpecies(r)]
    if (!call) return false
    if (!species || call.reason === 'unverified') return !species !== (call.reason === 'unverified')
    if (call.reason === 'ineligible' || call.reason === 'ithomiini') return false
    return sexViews(r, species).map((x) => x.id).join('\n') !== (call.views ?? []).join('\n')
  }
  function dropSex(r: SpecimenRecord): void {
    r.museumSex = null
    refresh(r)
    touch(r.id)
  }

  /** The estimate needs the vector of the large model, so photos read by the small one are read once more. */
  function needsFull(r: SpecimenRecord): boolean {
    if (!sexOn() || !modules.field || !packSnapshot.value.models.full || fullOomTripped.value || r.ai?.lifeStage) return false
    if (triedFull.has(r.id) || sexVector(r.id)) return false
    const species = specimenOf(r).map(verifiedSpecies).find(Boolean)
    if (!species) return false
    const rules = sexRules.value
    if (!rules) return true
    const taxon = encodeTaxon(species, rules.model)
    return !taxon.hardAbstain && Object.hasOwn(rules.eligibility.true_species.estimated, taxon.species)
  }

  /** One estimate for all photos of a specimen, from the species the curator verified. Only photos with that species get it. */
  async function estimateSex(id: string, signal?: AbortSignal): Promise<void> {
    const r = byId.value.get(id)
    const mine = visit
    if (!r || !sexOn()) return
    const tables = await loadSexTables()
    if (!tables) { sexTables = null; return }
    if (mine !== visit) return
    const species = verifiedSpecies(r)
    const now = () => (species ? sexViews(r, species).map((x) => ({ id: x.id, of: sexVector(x.id)! })) : [])
    const views = now()
    const call = await museumSex(species, views.map((v) => Float32Array.from(v.of.vector)), tables, (input) => scheduler.run('curate_museum_sex', { type: 'museumSex', input }, signal))
    // A decision on any photo of the specimen may have come in while the model ran. That change asked for its own estimate.
    if (mine !== visit || verifiedSpecies(r) !== species) return
    const same = now()
    if (same.length !== views.length || same.some((v, i) => v.id !== views[i].id || v.of !== views[i].of)) return
    for (const x of specimenOf(r)) {
      if (x !== r && (!species || verifiedSpecies(x) !== species)) continue
      x.museumSex = { ...call, views: views.map((v) => v.id) }
      refresh(x)
      touch(x.id)
    }
  }
  const estimateQuietly = (id: string) => estimateSex(id).catch((err) => console.warn('Curate could not estimate the sex', id, err))
  /** For species verified before the pack was installed or before the photo had been read, and for photos that came later. */
  async function estimateMissing(): Promise<void> {
    if (!sexOn()) return
    const mine = visit
    for (const r of [...records.value]) {
      if (mine !== visit) return
      if (verifiedSpecies(r) && (!r.museumSex || sexIsStale(r))) await estimateQuietly(r.id)
    }
  }
  /** Runs at once, with or without the pack: an estimate never outlives the species it was made for. */
  function sexAfterDecision(r: SpecimenRecord, before: string | null): void {
    if (verifiedSpecies(r) !== before || sexIsStale(r)) dropSex(r)
    const mates = specimenOf(r).filter((x) => x !== r)
    for (const x of mates) if (sexIsStale(x)) dropSex(x)
    void (async () => {
      if (!r.museumSex) await estimateQuietly(r.id)
      for (const x of mates) if (!x.museumSex && verifiedSpecies(x)) await estimateQuietly(x.id)
    })()
  }

  /** Jobs are `step/photo id`, so every photo finishes one step before the models of the next one load. */
  async function processJob(job: string, signal: AbortSignal): Promise<void> {
    const cut = job.indexOf('/')
    const id = job.slice(cut + 1)
    const r = byId.value.get(id)
    if (job.slice(0, cut) === 'field') return processOne(id, signal)
    if (r && job.startsWith('measure/')) return measureOne(r, signal)
    if (r) return job.startsWith('wings/') ? readWingsOf(r, signal) : readLabelOf(r, signal)
  }

  async function processOne(id: string, signal: AbortSignal): Promise<void> {
    const r = byId.value.get(id)
    const mine = visit
    if (!r) return
    const demo = session.value?.mode === 'demo'
    let kind: InstalledModelId | null = demo || !modules.field ? null : needsFull(r) ? 'full' : r.ai ? null : localModel()
    const input = !r.dHash || kind ? await analyzeOnce(r, Boolean(kind)) : null
    if (signal.aborted || mine !== visit) return
    if (demo) { r.ai = demoPrediction(r.fileName); r.attributes = demoAttributes(r.fileName) }
    while (kind && input) {
      try {
        const [blob, use] = [input, kind]
        const raw = await scheduler.field(() => packManager.engine.runLocalInference({ blob, kind: use, returnEmbeddings: true }), signal)
        const taxonomy = await loadTaxonomyData()
        if (mine !== visit) return
        if (use === 'full') triedFull.add(id)
        if (raw.embeddings?.length) {
          // Vectors of the other model stay, because photos are compared within one encoder.
          const all = [...raw.embeddings, ...(embeddings.get(id)?.filter((old) => !raw.embeddings!.some((e) => e.modelId === old.modelId)) ?? [])]
          embeddings.set(id, all)
          if (session.value) await db.saveEmbeddings(session.value.id, id, all).catch(() => {})
          if (mine !== visit) return
        }
        r.ai = predictionFrom(raw, taxonomy)
        break
      } catch (err) {
        // The large model ran out of memory: note it once and go on with the small one.
        if (kind !== 'full') throw err
        notifyOomTrip()
        kind = r.ai ? null : localModel()
        if (kind === 'full') throw err
      }
    }
    refresh(r)
    touch(id)
  }

  const runner = createBatchRunner({
    process: processJob,
    onState: (s) => { batch.state = s; updateBusy() },
    onProgress: (done, total) => { batch.done = done; batch.total = total },
    onError: (id, err) => console.warn('Curate could not process a photo', id, err),
  })

  /** Photos with work left: checks for all of them, and the AI when a model is installed. */
  const pendingIds = computed(() => {
    if (!connected.value) return []
    return records.value.filter((r) => files.has(r.id) && !r.problem && (fieldPending(r) || wingsPending(r) || measurePending(r) || ocrPending(r))).map((r) => r.id)
  })

  /** `only` leaves other waiting photos alone. */
  async function runBatch(only?: readonly string[]): Promise<void> {
    const mine = visit
    if (batchJob?.visit === mine) return batchJob.done
    await batchJob?.done
    if (mine !== visit || batchJob) return batchJob?.done
    if (idleTimer) clearTimeout(idleTimer)
    await packs.refresh().catch(() => {})
    labelTables = null
    if (sexOn()) await loadSexTables().then((t) => { if (!t) sexTables = null }, () => { sexTables = null })
    // Another click may have started the batch in the meantime.
    if (mine !== visit || batchJob || changing.value) return (batchJob as { done: Promise<void> } | null)?.done
    const todo = pendingIds.value.filter((id) => !only || only.includes(id)).map((id) => byId.value.get(id)!)
    const jobs = [...todo.filter(fieldPending).map((r) => `field/${r.id}`), ...todo.filter(wingsPending).map((r) => `wings/${r.id}`), ...todo.filter(measurePending).map((r) => `measure/${r.id}`), ...todo.filter(ocrPending).map((r) => `ocr/${r.id}`)]
    const done = runner.start(jobs).finally(() => { batchJob = null })
    batchJob = { visit: mine, done }
    await done
    if (mine === visit) {
      await relate()
      if (mine !== visit) return
      suggestTurns()
      await loadRings()
      await estimateMissing()
      await checkpoint()
    }
    // Frees the model's memory, unless Identify is using the same worker.
    idleTimer = setTimeout(() => { if (batch.state === 'idle' && !runningRoute.value) packManager.engine.disposeWorker() }, WORKER_IDLE_MS)
  }

  // ---- sessions ----
  function reset(): void {
    visit++
    runner.cancel()
    onScreen.clear()
    photoJobs.clear()
    files.clear()
    raws.clear()
    triedFull.clear()
    confirmedTicks.clear()
    embeddings.clear()
    thumbs.clear()
    thumbUrls.clear()
    dirty.clear()
    refused.clear()
    saveFailed.value = false
    recovery.value = null
    undoable.value = { renamed: 0, rotated: 0 }
    mutations = null
    records.value = []
    session.value = null
    connected.value = 0
    filter.value = 'all'
    search.value = ''
    updateBusy()
  }
  function attach(map: Iterable<[string, File]>): void {
    for (const [id, f] of map) files.set(id, f)
    connected.value = files.size
    for (const id of onScreen) if (!thumbUrls.has(id)) void ensureThumb(id, () => !onScreen.has(id))
  }

  /** New records and all RAW files, each under its own path. */
  function connect(list: readonly SpecimenRecord[], all: OpenedFolder['files']): void {
    const at = new Map(all.map((f) => [f.relativePath, f.file]))
    for (const c of records.value.flatMap((r) => r.companions)) if (at.has(c)) raws.set(c, at.get(c)!)
    attach(list.flatMap((r) => (at.has(currentPath(r)) ? [[r.id, at.get(currentPath(r))!] as [string, File]] : [])))
  }

  async function importTable(text: string): Promise<{ matched: number; unmatched: number } | null> {
    let table: ReturnType<typeof parseMetadataTable>
    try { table = parseMetadataTable(text) } catch { return null }
    if (!table.rows.length) return null
    const { matched, unmatchedRows } = matchRows(table.rows, records.value)
    for (const [id, meta] of matched) {
      const r = byId.value.get(id)!
      r.recorded = meta
      refresh(r)
      touch(id)
    }
    // A new catalog number can bring other photos together.
    for (const r of records.value) if (sexIsStale(r)) dropSex(r)
    await relate()
    if (batch.state === 'idle') void estimateMissing()
    return { matched: matched.size, unmatched: unmatchedRows }
  }

  async function openFolder(src: OpenedFolder, mode: CurateSession['mode'] = src.handle ? 'handle' : 'files'): Promise<number> {
    if (!buildRecords(src.files).length) return 0
    await checkpoint()
    reset()
    opening.value = true
    try {
      await loadReference()
      const now = new Date().toISOString()
      session.value = { id: now.replace(/\W/g, ''), name: src.name, mode, handle: src.handle, createdAt: now, updatedAt: now, total: 0, reviewed: 0 }
      await checkRecovery()
      const log = await fileTools()?.batches().catch(() => null)
      const half = recovery.value
      const places = half ? placesOf(half.checks) : new Map<string, string>()
      // A fresh session opened mid-copy must skip duplicate half-copies and leftovers so each photo gets one record.
      const extraHalfCopies = new Set<string>()
      if (half) {
        for (const c of half.checks) {
          for (const p of c.leftover) extraHalfCopies.add(p)
          const chosen = places.get(c.item.src)
          if (chosen) {
            for (const slot of c.at) {
              const p = c.item[slot]
              if (p && p !== chosen) extraHalfCopies.add(p)
            }
          }
        }
      }
      const list = buildRecords(extraHalfCopies.size ? src.files.filter((f) => !extraHalfCopies.has(f.relativePath)) : src.files)
      const genera = vocab.value ? new Set(vocab.value.genera.map((g) => g.toLowerCase())) : undefined
      for (const r of list) r.recorded = parseFileName(r.fileName, genera)
      // The photos were found under the names they have now, so earlier renames are never applied to them again.
      session.value = {
        ...session.value,
        total: list.length,
        ...(log ? { lastRenameBatchId: lastDone(log), openRename: half && { batchId: half.batch.batchId, places: [...places] } } : {}),
      }
      records.value = list
      connect(list, src.files)
      for (const f of src.files) if (isTableName(f.file.name)) await importTable(await f.file.text())
      for (const r of list) dirty.add(r.id)
      await checkpoint()
    } finally {
      opening.value = false
    }
    void runBatch()
    return records.value.length
  }

  async function openDemo(): Promise<void> {
    opening.value = true
    try {
      const demo = await createDemoFiles()
      demo.push({ file: new File([demoTable()], 'demo.csv', { type: 'text/csv' }), relativePath: 'demo.csv' })
      await openFolder({ name: 'Demo', handle: null, files: demo }, 'demo')
    } finally {
      opening.value = false
    }
  }

  async function loadSaved(): Promise<void> {
    saved.value = await db.sessions().catch(() => [])
  }

  /** Opens a saved session right away with its saved previews. Originals follow with `reconnect`. */
  async function resume(s: CurateSession): Promise<void> {
    await checkpoint()
    reset()
    await loadReference()
    const list = (await db.records(s.id)).map((r) => ({ ...phase2Fields(), ...phase3Fields(), ...r }))
    for (const [id, e] of await db.embeddings(s.id).catch(() => new Map<string, TaggedEmbedding[]>())) embeddings.set(id, e)
    records.value = list.sort((a, b) => natural(a.id, b.id))
    session.value = s
    // Sessions saved before the ring table existed get their rings now.
    for (const r of records.value) if (!r.mimicry) { refresh(r); if (r.mimicry) touch(r.id) }
    suggestTurns()
  }

  const lastDone = (list: readonly RenameBatch[]) => list.filter((b) => b.status === 'completed').at(-1)?.batchId ?? null
  /**
   * Finished renames this session has not followed: from a tab that closed before it saved, or from another tab. Each is
   * applied once, in order, to the names the records have now. True when a record got another name.
   */
  async function catchUp(all?: OpenedFolder['files']): Promise<boolean> {
    const list = (await fileTools()?.batches().catch(() => null)) ?? []
    const start = session.value
    if (!start || !list.length) return false
    const done = list.filter((b) => b.status === 'completed')
    const { lastRenameBatchId: last, openRename: open } = start
    // Older sessions do not say what they followed. Their own records show it.
    const reflected = (b: RenameBatch) => b.createdAt < start.createdAt || b.items.some((i) => { const r = byId.value.get(i.recordId); return r && currentPath(r) === i.dst })
    const seen = last === null ? -1 : last === undefined ? done.map(reflected).lastIndexOf(true) : done.findIndex((b) => b.batchId === last)
    // Another folder has another log, which says nothing about these records.
    const unseen = last && seen < 0 ? [] : done.slice(seen + 1)
    const status = open && list.find((b) => b.batchId === open.batchId)?.status
    const settled = open && status !== 'in_progress'
    if (!unseen.length && !settled) return false
    const onDisk = new Set((all ?? (await readFolder(start.handle!)).files).map((f) => f.relativePath))
    /** An unfinished rename may have moved the file on. That one is followed next. */
    for (const { item } of recovery.value?.checks ?? []) onDisk.add(item.src)
    // Names taken from the middle of a rename go back to its start first.
    const home = new Map(settled && (status === 'completed' || status === 'rolled_back') ? open.places.map(([src, now]) => [now, src]) : [])
    const back = (path: string) => home.get(path) ?? path
    const names = records.value.map((r) => ({ r, path: back(currentPath(r)), companions: r.companions.map(back) }))
    for (const b of unseen) {
      const from = new Map(b.items.map((i) => [i.src, i]))
      const claimed = new Set(names.filter((x) => from.get(x.path)?.recordId === x.r.id).map((x) => x.path))
      for (const x of names) {
        const item = from.get(x.path)
        x.companions = x.companions.map((c) => from.get(c)?.dst ?? c)
        // The same name with another record and another size is another photo.
        if (item && (item.recordId === x.r.id || (item.size === x.r.size && !claimed.has(x.path)))) x.path = item.dst
      }
    }
    // No waiting from here on, so that a save finds the names and the mark of the last rename together.
    let changed = false
    for (const { r, path, companions } of names) {
      const next = companions.map((c, i) => (onDisk.has(c) ? c : r.companions[i]))
      const to = onDisk.has(path) ? path : currentPath(r)
      if (to === currentPath(r) && next.join('\n') === r.companions.join('\n')) continue
      place(r, to)
      r.companions = next
      dirty.add(r.id)
      changed = true
    }
    session.value = { ...session.value!, lastRenameBatchId: unseen.length ? lastDone(list) : last, openRename: settled ? null : open }
    void checkpoint()
    return changed
  }
  /** The file is another version now. Decisions and the table stay, everything read from the old photo goes. */
  async function forget(r: SpecimenRecord): Promise<void> {
    const { id, fileName, size, lastModified, kind, companions, recorded, review, path } = r
    Object.assign(r, newRecord({ relativePath: id, file: { name: fileName, size, lastModified } as File }, kind, companions), { recorded, review, path })
    embeddings.delete(id)
    triedFull.delete(id)
    confirmedTicks.delete(id)
    thumbs.drop(id)
    thumbUrls.delete(id)
    refresh(r)
    if (session.value) await db.forgetPhoto(session.value.id, id).catch(() => {})
  }

  async function reconnect(src: OpenedFolder): Promise<{ missing: string[]; added: number }> {
    await checkpoint()
    if (session.value && src.handle && session.value.handle !== src.handle) {
      session.value = { ...session.value, handle: src.handle, mode: 'handle' }
      mutations = null
      await db.saveSession(session.value).catch(() => {})
    }
    await checkRecovery()
    await catchUp(src.files)
    // After a rename that was cut off, some photos wait under a name the session does not know yet.
    if (recovery.value) await follow(placesOf(recovery.value.checks), recovery.value.batch.batchId)
    const { matched, places, missing, added } = reconcile(records.value, src.files)
    const onDisk = new Set(src.files.map((f) => f.relativePath))
    for (const [id, place] of places) {
      const r = byId.value.get(id)!
      const file = matched.get(id)!
      const same = r.size === file.size && r.lastModified === file.lastModified
      // Copying a folder can give every file a new date. Only another content voids what was read from the photo.
      if (r.size !== file.size || (!same && r.contentHash && (await sha256(file).catch(() => r.contentHash)) !== r.contentHash)) await forget(r)
      if (place !== currentPath(r)) {
        // RAW files moved together with their photo.
        const to = splitPath(place)
        r.companions = r.companions.map((c) => { const next = to.dir + to.stem + splitPath(c).ext; return !onDisk.has(c) && onDisk.has(next) ? next : c })
      } else if (same) continue
      Object.assign(r, { path: place === r.id ? null : place, fileName: splitPath(place).name, size: file.size, lastModified: file.lastModified })
      touch(id)
    }
    for (const r of records.value) if (sexIsStale(r)) dropSex(r)
    // A half-made copy of an unfinished rename is no new photo.
    const owned = new Set([...records.value.flatMap((r) => r.companions), ...(recovery.value?.checks ?? []).flatMap((c) => [...c.leftover, ...c.at.map((p) => c.item[p]!)])])
    const fresh = buildRecords(added.filter((f) => !owned.has(f.relativePath)))
    for (const r of fresh) {
      r.recorded = parseFileName(r.fileName)
      // Another photo had this name when the session began, and its record keeps it as its id.
      const id = uniqueId(r.id, (x) => byId.value.has(x))
      if (id !== r.id) Object.assign(r, { path: r.id, id })
    }
    if (fresh.length) {
      records.value.push(...fresh)
      for (const r of fresh) touch(r.id)
    }
    connect(fresh, src.files)
    attach(matched)
    void runBatch()
    return { missing: missing.map((r) => r.id), added: fresh.length }
  }

  /** From a click. Null when the browser needs the folder chosen again. */
  async function reconnectSaved(): Promise<{ missing: string[]; added: number } | null> {
    const h = session.value?.handle
    const src = h ? await reopenFolder(h).catch(() => null) : null
    return src ? reconnect(src) : null
  }

  async function closeSession(): Promise<void> {
    await checkpoint()
    reset()
    scheduler.release()
    await loadSaved()
  }
  async function deleteSaved(id: string): Promise<void> {
    await db.deleteSession(id)
    await loadSaved()
  }

  // ---- changes to files ----
  let mutations: FileMutations | null = null
  const fileTools = (): FileMutations | null => {
    const s = session.value
    return s?.mode === 'handle' && s.handle ? (mutations ??= createFileMutations(s.handle, db.mirror(s.id))) : null
  }
  async function checkRecovery(): Promise<void> {
    const m = fileTools()
    recovery.value = (await m?.recovery().catch(() => null)) ?? null
    undoable.value = { renamed: (await m?.renamedCount().catch(() => 0)) ?? 0, rotated: (await m?.rotatedCount().catch(() => 0)) ?? 0 }
  }

  async function fileAt(path: string): Promise<File> {
    const { dir, name } = splitPath(path)
    let d = session.value!.handle!
    for (const p of dir.split('/').filter(Boolean)) d = await d.getDirectoryHandle(p)
    return (await d.getFileHandle(name)).getFile()
  }
  /** Takes over what changed on disk: name, size, date and the file itself. */
  function place(r: SpecimenRecord, path: string, file?: File | null): void {
    Object.assign(r, { path: path === r.id ? null : path, fileName: splitPath(path).name })
    if (!file) return
    files.set(r.id, file)
    Object.assign(r, { size: file.size, lastModified: file.lastModified })
  }
  /**
   * `places` maps every file of one rename from its name before it to where it is now. `open` is that rename while it is
   * unfinished. Its files can move again, so the session keeps where it found them.
   */
  async function follow(places: ReadonlyMap<string, string>, open: string | null): Promise<void> {
    const last = lastDone(await fileTools()!.batches())
    const known = session.value!.openRename?.places ?? []
    const home = new Map(known.map(([src, now]) => [now, src]))
    const to = open ? new Map([...known, ...places]) : places
    const move = (path: string) => to.get(home.get(path) ?? path) ?? path
    const found = new Map<string, File | null>()
    for (const r of records.value) if (to.has(home.get(currentPath(r)) ?? currentPath(r))) found.set(r.id, await fileAt(move(currentPath(r))).catch(() => null))
    // No waiting from here on, so that a save finds the names and the mark of the last rename together.
    for (const r of records.value) {
      const companions = r.companions.map(move)
      if (!found.has(r.id) && companions.join('\n') === r.companions.join('\n')) continue
      place(r, move(currentPath(r)), found.get(r.id))
      r.companions = companions
      dirty.add(r.id)
    }
    session.value = { ...session.value!, lastRenameBatchId: last, openRename: open ? { batchId: open, places: [...to] } : null }
    updateBusy()
    void checkpoint()
  }
  /** Runs one change with the batch stopped and updates of the app held back. Asks for write access first, inside the click. */
  async function change<T>(kind: 'rename' | 'rotate' | 'export', job: (m: FileMutations, step: (done: number, total: number) => void) => Promise<T>): Promise<T | FileChangeError> {
    const m = fileTools()
    if (!m || changing.value) return 'readOnly'
    if (!(await allowChanges(session.value!.handle!))) return 'denied'
    runner.cancel()
    await batchJob?.done
    await checkpoint()
    changing.value = { kind, done: 0, total: 0 }
    updateBusy()
    try {
      return await job(m, (done, total) => { changing.value = { kind, done, total } })
    } finally {
      await checkRecovery()
      changing.value = null
      await checkpoint()
      updateBusy()
    }
  }
  /** Where every file of an unfinished batch is. The folder decides, not the log. */
  const placesOf = (checks: readonly ItemCheck[]) => {
    // A copy that was cut off after its check is the same photo in both places, and either will do.
    const sure = checks.filter((c) => c.at.length === 1 || c.state === 'copied_both_exist').map((c) => [c.item.src, c.item[c.at[0]]!] as const)
    // Equal copies: one file that could be two photos is followed for neither.
    const claims = new Map<string, number>()
    for (const [, now] of sure) claims.set(now, (claims.get(now) ?? 0) + 1)
    return new Map(sure.filter(([, now]) => claims.get(now) === 1))
  }

  const planRename = async (ops: readonly RenameOp[]) => (await fileTools()?.plan(ops, 'preview')) ?? null
  const applyRename = (ops: readonly RenameOp[]) => change('rename', async (m, step): Promise<MutationResult> => {
    // Another tab renamed photos of this session, so the names in the plan are out of date.
    if (await catchUp()) return { done: 0, failed: ops.map((o) => ({ name: o.src, error: 'missing' })) }
    const { ops: safe } = await m.plan(ops, new Date().toISOString().replace(/\D/g, ''))
    if (!safe.length) return { done: 0, failed: [] }
    let out: MutationResult | null = null
    try {
      return (out = await m.rename(safe, step))
    } finally {
      const left = await m.recovery()
      if (left) await follow(placesOf(left.checks), left.batch.batchId)
      else if (out) await follow(new Map(safe.map((o) => [o.src, o.dst])), null)
    }
  })
  const undoRename = () => change('rename', async (m, step) => {
    await catchUp()
    const out = await m.undoRenames(step)
    const left = await m.recovery()
    if (left) await follow(placesOf(left.checks), left.batch.batchId)
    else await follow(new Map(out.moves.map((o) => [o.src, o.dst])), null)
    return out
  })
  /** Finishes an interrupted rename or takes it back. Files the session could not see before are added afterwards. */
  async function recover(how: 'finish' | 'rollback'): Promise<MutationResult | FileChangeError> {
    const out = await change('rename', async (m, step) => {
      await catchUp()
      const before = await m.recovery()
      const res = await m.recover(how, step)
      const goal = how === 'finish' ? 'dst' : 'src'
      if (before && !res.failed.length) await follow(new Map(before.batch.items.map((i) => [i.src, i[goal]])), null)
      return res
    })
    if (typeof out !== 'string' && session.value?.handle) await reconnect(await readFolder(session.value.handle))
    return out
  }
  const abandonRecovery = () => change('rename', (m) => m.abandon())

  /** After the Orientation tag changed: a new preview, and boxes that fit the photo as it shows now. */
  async function afterTurn(r: SpecimenRecord): Promise<void> {
    const before = r.exif?.orientation ?? 1
    place(r, currentPath(r), await fileAt(currentPath(r)))
    await photoJobs.get(r.id)?.done.catch(() => null)
    r.contentHash = null
    thumbs.drop(r.id)
    await analyzeOnce(r, false)
    const turn = [90, 180, 270].find((t) => turnOrientation(before, t) === (r.exif?.orientation ?? 1)) ?? 0
    turnMeasures(r, turn)
    if (turn && r.morphometrics) {
      // Left and right are other wings now, so the light through them is measured again.
      if (r.scaleConfirmed && r.morphometrics.ruler) {
        confirmedTicks.set(r.id, r.morphometrics.ruler.pxPerTick)
        r.scaleConfirmed = false
      }
      r.morphometrics = null
    }
    if (r.ai) r.ai.wingBoxes = r.ai.wingBoxes.map((w) => ({ ...w, box: turnBox(w.box, turn) }))
    if (r.attributes) {
      const left = r.attributes.turn === null ? null : normTurn(r.attributes.turn - turn)
      r.attributes = { ...r.attributes, turn: left, wings: r.attributes.wings.map((w) => turnWing(w, turn)) }
    }
    if (r.ocr) {
      const flip = <T extends { box: [number, number, number, number] | null }>(f: T): T => (f.box ? { ...f, box: turnBox(f.box, turn) } : f)
      const { ocr } = r
      r.ocr = {
        ...ocr, lines: ocr.lines.map(flip), turn: ocr.turn === undefined ? undefined : normTurn(ocr.turn - turn),
        catalogNumber: ocr.catalogNumber && flip(ocr.catalogNumber), scientificName: ocr.scientificName && flip(ocr.scientificName),
        locality: ocr.locality && flip(ocr.locality), date: ocr.date && flip(ocr.date), sex: ocr.sex && flip(ocr.sex),
      }
    }
    r.rotation = 0
    touch(r.id)
  }
  function rotate(id: string, clockwise: number): void {
    const r = byId.value.get(id)
    if (!r) return
    r.rotation = normTurn(r.rotation + clockwise)
    touch(id)
  }
  /** Photos whose wings or label show how they should be turned, and that nobody has turned yet. */
  const suggested = computed(() => records.value.filter((r) => !r.rotation && r.suggestedTurn?.turn && r.suggestedTurn.sure))
  function acceptTurns(): void {
    for (const r of suggested.value) rotate(r.id, r.suggestedTurn!.turn)
  }
  /** Writes the turns chosen here into the files. Photos without an Orientation tag keep theirs for the export. */
  const applyRotations = async (ids?: readonly string[]) => measureAgain(await change('rotate', async (m, step) => {
    const list = records.value.filter((r) => r.rotation && files.has(r.id) && (!ids || ids.includes(r.id)))
    const out = await m.rotate(list.map((r) => ({ recordId: r.id, path: currentPath(r), companions: r.companions, clockwise: r.rotation })), step)
    for (const id of out.untagged) { byId.value.get(id)!.exportOnlyRotation = true; touch(id) }
    for (const id of out.rotated) await afterTurn(byId.value.get(id)!)
    suggestTurns()
    return out
  }), (out) => out.rotated)
  const undoRotations = async () => measureAgain(await change('rotate', async (m) => {
    const out = await m.undoRotations()
    for (const id of out.recordIds) if (byId.value.has(id)) await afterTurn(byId.value.get(id)!)
    suggestTurns()
    return out
  }), (out) => out.recordIds)
  function measureAgain<T extends object>(out: T | FileChangeError, turned: (out: T) => readonly string[]): T | FileChangeError {
    if (typeof out !== 'string' && turned(out).length) void runBatch(turned(out))
    return out
  }

  // ---- turned copies and ZIP files ----
  /** Photos whose turn cannot go into the file itself. In a folder opened read-only that is every turned photo. */
  const bakeable = computed(() => records.value.filter((r) => r.rotation && files.has(r.id) && !r.problem && (r.exportOnlyRotation || session.value?.mode !== 'handle')))
  async function turnedCopy(r: SpecimenRecord): Promise<Blob> {
    const p = await decodePhoto(files.get(r.id)!, r.kind)
    let canvas: HTMLCanvasElement | null = null
    try {
      canvas = drawTurned(p, r.rotation)
      return await toJpeg(canvas, 0.95)
    } finally {
      if (canvas) { canvas.width = 0; canvas.height = 0 }
      p.bitmap.close()
    }
  }
  const turnedPath = (path: string) => { const { dir, stem, ext } = splitPath(path); return `rotated/${dir}${stem}${/^\.jpe?g$/i.test(ext) ? ext : `${ext.replace('.', '_')}.jpg`}` }
  /** Writes turned copies below `exports/rotated/`. The originals stay as they are. */
  const exportRotated = () => change('rotate', async (m, step) => {
    const list = [...bakeable.value]
    for (const [i, r] of list.entries()) {
      await m.writeExport(turnedPath(currentPath(r)), await turnedCopy(r))
      step(i + 1, list.length)
    }
    return list.length
  })
  /**
   * Every part opens on its own: it lists its files and has the table rows of just those photos. With `rest`, photos
   * without a file in any part are listed in the last one, so that no row is lost.
   */
  function partLists(names: ReadonlyMap<string, string>, rest: boolean): PartLists {
    const packed: Set<string | undefined>[] = []
    return (list, part) => {
      packed[part.index] = new Set(list.map((f) => f.recordId))
      const before = packed.slice(0, part.index)
      const rows = records.value.filter((r) => packed[part.index].has(r.id) || (rest && part.last && !before.some((ids) => ids.has(r.id))))
      // Numbered when there are several, so that unpacking all of them into one folder loses none.
      const mark = part.index || !part.last ? `_${zipPartName(part.index).replace(/^.*_|\.zip$/g, '')}` : ''
      const table = `curate_dwc${mark}.csv`
      return [blobEntry(table, new Blob([tableWithNames(rows, names)])), blobEntry(`manifest${mark}.json`, new Blob([partManifest(list, part, table)]))]
    }
  }
  /** For folders the browser cannot write to: tables, turned photos and, when asked for, renamed copies of the originals. */
  async function* zipExport(rows: readonly RenameRow[], withOriginals: boolean, partBytes?: number): AsyncGenerator<ZipPart> {
    const plan = new Map(rows.map((x) => [x.recordId, x]))
    const turned = new Set(bakeable.value.map((r) => r.id))
    const entries: ZipEntry[] = []
    for (const r of records.value) {
      const file = files.get(r.id)
      if (!file) continue
      const path = plan.get(r.id)?.to ?? currentPath(r)
      if (turned.has(r.id)) entries.push({ path: turnedPath(path), size: file.size * 2, open: () => turnedCopy(r), recordId: r.id })
      if (!withOriginals) continue
      entries.push(blobEntry(path, file, file.lastModified, r.id))
      const names = new Map(plan.get(r.id)?.companions.map((x) => [x.from, x.to]))
      for (const c of r.companions) {
        const raw = raws.get(c)
        if (raw) entries.push(blobEntry(names.get(c) ?? c, raw, raw.lastModified, r.id))
      }
    }
    yield* zipParts(entries, partLists(new Map(rows.map((x) => [x.recordId, x.to])), true), partBytes)
  }

  // ---- calibrated colours and wing masks ----
  const derivable = (kind: Derivative) => records.value.filter((r) => files.has(r.id) && !r.problem && (kind === 'color' ? r.colorCard && lutsFromWire(r.colorCard.wire) : r.attributes?.wings.some((w) => w.position && w.polygon)))
  const derivables = computed(() => ({ color: derivable('color').length, masks: derivable('masks').length }))
  async function derivedFiles(kind: Derivative, r: SpecimenRecord): Promise<{ path: string; blob: Blob }[]> {
    const p = await decodePhoto(files.get(r.id)!, r.kind)
    let canvas: HTMLCanvasElement | null = null
    try {
      canvas = drawTurned(p, r.rotation)
      const { dir, stem, ext } = splitPath(currentPath(r))
      const base = `${dir}${stem}${/^\.jpe?g$/i.test(ext) ? '' : ext.replace('.', '_')}`
      if (kind === 'color') return [{ path: `color_calibrated/${base}.jpg`, blob: await calibratedJpeg(canvas, lutsFromWire((r.colorCard as ColorCard).wire)!) }]
      const { overlay, mask } = await wingMaskFiles(canvas, r.attributes!.wings, r.rotation)
      return [{ path: `wing_masks/${base}_mask.png`, blob: mask }, { path: `wing_masks/${base}_overlay.jpg`, blob: overlay }]
    } finally {
      if (canvas) { canvas.width = 0; canvas.height = 0 }
      p.bitmap.close()
    }
  }
  /** New files below `exports/`. The originals are only read. */
  const exportDerived = (kind: Derivative) => change('export', async (m, step) => {
    const list = derivable(kind)
    for (const [i, r] of list.entries()) {
      for (const f of await derivedFiles(kind, r)) await m.writeExport(f.path, f.blob)
      step(i + 1, list.length)
    }
    return list.length
  })
  /** The same files for a folder the browser cannot write to. */
  async function* zipDerived(kind: Derivative, partBytes?: number): AsyncGenerator<ZipPart> {
    const entries: ZipEntry[] = derivable(kind).flatMap((r) => {
      // Both files of a photo come from one decode.
      let made: Promise<{ path: string; blob: Blob }[]> | null = null
      const { dir, stem, ext } = splitPath(currentPath(r))
      const base = `${dir}${stem}${/^\.jpe?g$/i.test(ext) ? '' : ext.replace('.', '_')}`
      const size = files.get(r.id)!.size * 2
      const get = (i: number, last: boolean) => async () => { const out = (await (made ??= derivedFiles(kind, r)))[i].blob; if (last) made = null; return out }
      return kind === 'color' ? [{ path: `color_calibrated/${base}.jpg`, size, open: get(0, true), recordId: r.id }]
        : [{ path: `wing_masks/${base}_mask.png`, size, open: get(0, false), recordId: r.id }, { path: `wing_masks/${base}_overlay.jpg`, size, open: get(1, true), recordId: r.id }]
    })
    yield* zipParts(entries, partLists(new Map(), false), partBytes)
  }

  // ---- decisions ----
  function decide(id: string, status: ReviewStatus, taxon: string | null): void {
    const r = byId.value.get(id)
    if (!r) return
    const before = verifiedSpecies(r)
    r.review = { ...r.review, status, taxon, at: new Date().toISOString(), verified: false }
    refresh(r)
    r.review.seen = settle(r, 'label', status !== 'pending')
    touch(id)
    sexAfterDecision(r, before)
  }
  function acceptAi(id: string): boolean {
    // What the screen shows as the prediction. A list of unsure options is not one.
    const ai = byId.value.get(id)?.ai
    const name = ai?.species ?? ai?.genus
    if (name) decide(id, 'accepted_ai', name)
    return Boolean(name)
  }
  function keepLabel(id: string): boolean {
    const r = byId.value.get(id)
    const name = r?.recorded.scientificName || r?.ocr?.scientificName?.value
    if (name) decide(id, 'kept_label', name)
    return Boolean(name)
  }
  const setTaxon = (id: string, taxon: string) => decide(id, 'manual', canonical(taxon.trim()))
  const undoDecision = (id: string) => decide(id, 'pending', null)
  /** Accepting an AI name is not enough for the sex estimate. The curator says so here. */
  function setVerified(id: string, verified: boolean): void {
    const r = byId.value.get(id)
    if (!r) return
    const before = verifiedSpecies(r)
    r.review = { ...r.review, verified }
    touch(id)
    sexAfterDecision(r, before)
  }
  /** The curator has seen that the sexes differ, and leaves it so. */
  function dismissSexMismatch(id: string, dismissed = true): void {
    const r = byId.value.get(id)
    if (!r) return
    r.review = { ...r.review, seen: settle(r, 'sex', dismissed) }
    touch(id)
  }
  function toggleFlag(id: string): void {
    const r = byId.value.get(id)
    if (!r) return
    r.review = { ...r.review, flagged: !r.review.flagged }
    touch(id)
  }

  // ---- list ----
  const counts = computed<Record<TriageFilter, number>>(() => {
    const c = { all: 0, review: 0, mismatch: 0, duplicates: 0, qc: 0, unrotated: 0 }
    for (const r of records.value) for (const f of Object.keys(c) as TriageFilter[]) if (matchesFilter(r, f)) c[f]++
    return c
  })
  const shown = computed(() => {
    const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const list = records.value.filter((r) => {
      if (!matchesFilter(r, filter.value)) return false
      const text = [r.id, r.recorded.catalogNumber, r.recorded.scientificName, r.recorded.locality, r.review.taxon, r.ai?.top[0]?.name, r.ocr?.catalogNumber?.value, r.ocr?.scientificName?.value].join(' ').toLowerCase()
      return words.every((w) => text.includes(w))
    })
    const name = (a: SpecimenRecord, b: SpecimenRecord) => natural(a.id, b.id)
    const taxon = (r: SpecimenRecord) => r.review.taxon || r.recorded.scientificName || '\uffff'
    // Members of a group stay side by side, whatever the sort.
    if (filter.value === 'duplicates') {
      const key = (r: SpecimenRecord) => r.duplicateGroup ?? [r.id, r.dvPartner ?? r.id].sort()[0]
      return list.sort((a, b) => key(a).localeCompare(key(b)) || name(a, b))
    }
    if (sort.value === 'issues') list.sort((a, b) => issueCount(b) - issueCount(a) || name(a, b))
    else if (sort.value === 'taxon') list.sort((a, b) => taxon(a).localeCompare(taxon(b)) || name(a, b))
    else if (sort.value === 'date') list.sort((a, b) => (a.exif?.takenAt ?? '\uffff').localeCompare(b.exif?.takenAt ?? '\uffff') || name(a, b))
    else list.sort(name)
    return list
  })

  return {
    session, saved, records, byId, filter, sort, search, opening, batch, connected, saveFailed, thumbUrls, vocab, isOnline,
    counts, shown, hasModel, pendingIds,
    openFolder, openDemo, loadSaved, resume, reconnect, reconnectSaved, closeSession, deleteSaved, importTable,
    runBatch, pause: runner.pause, resumeBatch: runner.resume, cancelBatch: runner.cancel,
    ensureThumb, watchCard, thumbBlob, relate, fileOf: (id: string) => files.get(id) ?? null, checkpoint,
    acceptAi, keepLabel, setTaxon, undoDecision, toggleFlag, setVerified, dismissSexMismatch, known,
    packs, modules, ocrSettings, setOcrSettings, readLabelsAgain, changing, recovery, undoable, suggested, acceptTurns, planRename, applyRename, undoRename, recover, abandonRecovery, rotate, applyRotations, undoRotations, bakeable, exportRotated, zipExport, estimateSex,
    setCaliper, confirmMetricRuler, loadRings, derivables, exportDerived, zipDerived,
  }
}
export type CurateStore = ReturnType<typeof createCurateStore>
