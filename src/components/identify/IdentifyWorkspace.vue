<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, toRaw, watch } from 'vue'
import {
  AlertTriangle,
  Camera,
  Check,
  Clipboard,
  Download,
  FolderOpen,
  ChevronDown,
  ChevronUp,
  Images,
  Loader2,
  RefreshCw,
  Trash2,
  Upload,
  WifiOff,
  X,
} from 'lucide-vue-next'
import InstallBanner from '../InstallBanner.vue'
import ConfirmarCard from './ConfirmarCard.vue'
import CompareStage from './CompareStage.vue'
import ImmatureCard from './ImmatureCard.vue'
import LocationFilterBar from './LocationFilterBar.vue'
import TaxonTreePanel from './TaxonTreePanel.vue'
import TopMatchCard from './TopMatchCard.vue'
import { useI18n } from '../../i18n'
import {
  aboutOpen,
  activeHasPhotos,
  activeLocalModel,
  activeRoute,
  activeServerHost,
  configuredServerHosts,
  currentRouteDecision,
  endpointRevision,
  fullOomTripped,
  hasAnyLocalModel,
  inferenceMode,
  isOnline,
  lightboxState,
  navigateTo,
  notifyOomTrip,
  openGuidesBrowse,
  packManager,
  packSnapshot,
  pendingHistoryAction,
  runningRoute,
  serverClient,
  setInferenceMode,
} from '../../lib/appState'
import { countryIn, loadCountryShapes } from '../../lib/geo/countries'
import { HeicUnsupportedError, preparePhotoForInference } from '../../lib/geo/exifGps'
import { getGeoPrior, resolvePrior } from '../../lib/geo/geoSpatial'
import { rankInferenceResult } from '../../lib/inference/calibration'
import { LEAF_MERGES_6FA6AB78 } from '../../lib/inference/offlineId'
import { calculateMissingModelBytes } from '../../lib/inference/publicModels'
import { chooseInferenceRoute, executeRoutedInference } from '../../lib/inference/router'
import type {
  CropScope,
  IdentifyResult,
  InferenceMode,
  InstalledModelId,
  LocationFilter,
  RawInferenceOutput,
  SideAndes,
} from '../../lib/inference/types'
import { useInstallPrompt } from '../../lib/pwa/useInstallPrompt'
import { getHistoryStore, type HistoryEntry } from '../../lib/storage/historyStore'
import { loadTaxonomyData } from '../../lib/taxonomy/taxonomyData'

const props = defineProps<{
  installPrompt: ReturnType<typeof useInstallPrompt>
}>()

const { t, fmtMb } = useI18n()

const fastMissingBytes = ref<number>(
  calculateMissingModelBytes('small', null, new Set(), {
    hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
  }).missingBytes,
)

async function refreshFastMissingBytes() {
  try {
    const info = await packManager.engine.getMissingBytes('small')
    fastMissingBytes.value = info.missingBytes
  } catch {
    /* keep initial dynamic estimate */
  }
}

interface SessionPhoto {
  id: string
  filename: string
  blob: Blob
  url: string
  takenAt: string | null
  exifGps: { lat: number; lon: number; iso: string | null } | null
  location: LocationFilter
  manualSide: SideAndes | null
  scope: CropScope
  pendingScope: CropScope | null
  scopeError: { scope: CropScope; message: string } | null
  status: 'pending' | 'running' | 'ready' | 'error'
  wakingAttempt: number
  slowFallbackModel: InstalledModelId | null
  errorMessage: string | null
  localFailed: boolean
  canTryFast: boolean
  canSendToServer: boolean
  /** Bound synchronously at intake when the UI promised on-device-only processing; cleared only on explicit server opt-in. */
  promisedLocalOnly: boolean
  raw: RawInferenceOutput | null
  result: IdentifyResult | null
  selectedTaxon: string | null
  /** Per-photo cache keyed by `${routeKey}:${scope}` */
  predCache: Map<string, RawInferenceOutput>
  unsavedStorage: boolean
}

function plainClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(toRaw(value))) as T
}

const abortControllers = new Map<string, AbortController>()

function abortPhoto(id: string) {
  const ctl = abortControllers.get(id)
  if (ctl) {
    ctl.abort()
    abortControllers.delete(id)
  }
}

const photos = ref<SessionPhoto[]>([])
const activeId = ref<string | null>(null)
const intakeExpanded = ref(false)
const intakeError = ref<string | null>(null)
const dragDepth = ref(0)
const isDragging = computed(() => dragDepth.value > 0)
const showAdultForImmature = ref(false)
const loadingScope = ref(false)
const statusAnnouncement = ref('')

// Shared location when idle (applied to next uploaded photo if it lacks EXIF GPS)
const defaultLocation = ref<LocationFilter>(null)
const defaultManualSide = ref<SideAndes | null>(null)

const fileInputRef = ref<HTMLInputElement | null>(null)
const cameraInputRef = ref<HTMLInputElement | null>(null)

const activePhoto = computed<SessionPhoto | null>(
  () => photos.value.find((p) => p.id === activeId.value) ?? photos.value[0] ?? null,
)

const preparingPhotos = ref(0)
watch(
  () => photos.value.length > 0 || preparingPhotos.value > 0,
  (has) => {
    activeHasPhotos.value = has
  },
  { immediate: true, flush: 'sync' },
)

const isPhoneIntake = ref(typeof window !== 'undefined' ? window.innerWidth < 768 : false)
const onWinResize = () => {
  isPhoneIntake.value = window.innerWidth < 768
}

const disclosedServerHosts = computed(() => {
  const { primary, fallback } = configuredServerHosts.value
  const active = activeServerHost.value
  if (!fallback) return active || primary
  if (active && active === fallback) {
    return t('intake.hostFallbackActive', { fallback, primary })
  }
  return t('intake.hostOrFallback', { primary, fallback })
})

const privacyLine = computed(() => {
  const mode = inferenceMode.value
  const hosts = disclosedServerHosts.value
  if (mode === 'local') return t('intake.privacyLocal')
  if (mode === 'server') return t('intake.privacyServer', { host: hosts })
  const route = currentRouteDecision.value
  if (route.kind === 'local') return t('intake.privacyAutoLocal')
  return t('intake.privacyAutoServer', { host: hosts })
})

const canRerankActivePhoto = computed(() => {
  const p = activePhoto.value
  if (!p || !p.result) return true
  if (!p.raw) return false
  if (p.raw.source === 'server' && !p.raw.leafDistributionComplete) return false
  return true
})

const showOfflineRecovery = computed(() => {
  const r = currentRouteDecision.value
  return r.kind === 'needs_download' || r.kind === 'offline_server_only'
})

const activeLocation = computed<LocationFilter>(() =>
  activePhoto.value ? activePhoto.value.location : defaultLocation.value,
)

const activeManualSide = computed<SideAndes | null>(() =>
  activePhoto.value ? activePhoto.value.manualSide : defaultManualSide.value,
)

const activeTopTaxon = computed<string>(() => {
  const res = activePhoto.value?.result
  if (!res) return ''
  if (res.headline.kind === 'species') return res.headline.name
  if (res.headline.kind === 'genus') return res.headline.genus
  return res.species[0]?.[0] ?? res.genus[0]?.[0] ?? ''
})

const activeSelectedTaxon = computed<string>(
  () => activePhoto.value?.selectedTaxon || activeTopTaxon.value,
)

const showImmaturePrimary = computed(() => {
  const imm = activePhoto.value?.result?.immatureId
  return Boolean(imm)
})

let photoSeq = 0
const SERVER_CONCURRENCY = 2
let runningServerCount = 0
const serverQueue: SessionPhoto[] = []
let runningLocal = false
const localQueue: SessionPhoto[] = []

async function rankAndAttach(photo: SessionPhoto, raw: RawInferenceOutput, saveToHistory = true) {
  const [tax, prior] = await Promise.all([
    loadTaxonomyData(),
    photo.location ? resolvePrior(photo.location).catch(() => null) : Promise.resolve(null),
  ])
  const ranked = rankInferenceResult(raw, {
    prior,
    taxonomy: tax,
    merges: LEAF_MERGES_6FA6AB78.merges,
  })
  photo.raw = raw
  photo.result = ranked
  photo.status = 'ready'
  photo.errorMessage = null
  photo.localFailed = false
  photo.canTryFast = false
  photo.canSendToServer = false
  photo.scopeError = null
  photo.slowFallbackModel = null
  photo.wakingAttempt = 0
  if (!photo.selectedTaxon) {
    photo.selectedTaxon =
      ranked.headline.kind === 'species'
        ? ranked.headline.name
        : ranked.headline.kind === 'genus'
          ? ranked.headline.genus
          : ranked.species[0]?.[0] ?? null
  }
  statusAnnouncement.value = `${photo.filename}: ${photo.selectedTaxon || t('results.uncertain')}`

  if (saveToHistory) {
    try {
      const store = await getHistoryStore()
      const rawLoc = photo.location ? plainClone(photo.location) : null
      const entry: HistoryEntry = {
        id: photo.id,
        at: new Date().toISOString(),
        filename: photo.filename,
        photo: toRaw(photo.blob),
        result: plainClone(ranked),
        raw: plainClone(raw),
        location: rawLoc,
        takenAt: photo.takenAt,
        modelVersion: ranked.modelVersion,
        modelKind: ranked.modelKind,
      }
      const saved = await store.save(entry)
      photo.unsavedStorage = !saved.persisted
    } catch {
      photo.unsavedStorage = true
    }
  }
}

/** Instant client-side geo re-ranking (`Any -> Country -> Any`) with ZERO model re-inference! */
async function rerankPhotoForLocation(photo: SessionPhoto) {
  if (!photo.raw) return
  if (photo.raw.source === 'server' && !photo.raw.leafDistributionComplete) return
  await rankAndAttach(photo, photo.raw, false)
}

async function runInferenceForPhoto(
  photo: SessionPhoto,
  scope: CropScope = photo.scope,
  forceLocalModel?: InstalledModelId,
  forceServer = false,
) {
  abortPhoto(photo.id)
  const ctl = new AbortController()
  abortControllers.set(photo.id, ctl)

  if (forceServer) {
    // Explicit user consent to upload this photo clears its local-only intake binding
    photo.promisedLocalOnly = false
  }

  const hadExistingResult = Boolean(photo.result)
  photo.pendingScope = scope
  photo.scopeError = null

  const forceLocalOnly = !forceServer && Boolean(forceLocalModel || photo.promisedLocalOnly)
  const routeInput = {
    mode: forceServer
      ? ('server' as InferenceMode)
      : forceLocalModel
        ? ('local' as InferenceMode)
        : inferenceMode.value,
    online: isOnline.value,
    installed: packSnapshot.value.models,
    activeLocalModel: forceLocalModel ?? activeLocalModel.value,
    fullOomTripped: fullOomTripped.value,
    forceLocalOnly,
  }
  const resolvedDecision = chooseInferenceRoute(routeInput)

  const routeKey = forceServer
    ? 'server:explicit'
    : resolvedDecision.kind === 'local'
      ? `local:${resolvedDecision.model}`
      : `${routeInput.mode}:${routeInput.activeLocalModel}:${routeInput.online ? 1 : 0}:${forceLocalOnly ? 'L' : 'A'}`
  const cacheKey = `${routeKey}:${String(scope)}`
  const cached = photo.predCache.get(cacheKey)
  if (cached) {
    photo.scope = scope
    photo.pendingScope = null
    await rankAndAttach(photo, cached, false)
    return
  }

  if (!hadExistingResult) {
    photo.status = 'running'
    photo.errorMessage = null
    photo.localFailed = false
    photo.canTryFast = false
    photo.canSendToServer = false
  } else {
    loadingScope.value = true
  }
  photo.slowFallbackModel = null
  photo.wakingAttempt = 0

  // Use raw.boxes first, falling back to result.boxes (e.g. legacy History entries without raw)
  const availableBoxes = photo.raw?.boxes?.length ? photo.raw.boxes : (photo.result?.boxes ?? [])
  const boxCoords =
    typeof scope === 'number' && availableBoxes[scope] ? availableBoxes[scope].box : null

  try {
    runningRoute.value = forceServer
      ? 'server'
      : resolvedDecision.kind === 'local'
        ? 'local'
        : resolvedDecision.kind === 'server'
          ? 'server'
          : null

    const { result: raw } = await executeRoutedInference(
      {
        runLocal: ({ blob, kind, scope: sc }) =>
          packManager.engine.runLocalInference({ blob, kind, scope: sc }),
        runServer: async (args) => {
          try {
            return await serverClient.predict(args)
          } finally {
            endpointRevision.value++
          }
        },
      },
      {
        blob: photo.blob,
        scope,
        boxCoords,
        routeInput,
        signal: ctl.signal,
        onWaking: (attempt) => {
          photo.wakingAttempt = attempt
        },
        onSlowConnection: (fallbackModel) => {
          photo.slowFallbackModel = fallbackModel
        },
        onOomFallback: () => {
          notifyOomTrip()
        },
      },
    )
    if (ctl.signal.aborted) return
    // The server lists wing boxes only on the automatic call: keep the known ones so every scope stays selectable.
    if (scope !== 'union' && !raw.boxes.length) raw.boxes = availableBoxes
    // Commit requested scope atomically ONLY on success!
    photo.scope = scope
    photo.pendingScope = null
    photo.scopeError = null
    photo.predCache.set(cacheKey, raw)
    await rankAndAttach(photo, raw, true)
  } catch (err) {
    photo.pendingScope = null
    if (ctl.signal.aborted) {
      if (photo.result) photo.status = 'ready'
      return
    }
    const typedErr = err as {
      code?: string
      canTryFast?: boolean
      canSendToServer?: boolean
    }
    const code = typedErr?.code
    const msg =
      code === 'NEEDS_DOWNLOAD' || code === 'OFFLINE_SERVER_ONLY'
        ? t('status.offlineRecoveryTitle')
        : code === 'LOCAL_FAILED'
          ? t('status.localFailedError', { detail: err instanceof Error ? err.message : String(err) })
          : err instanceof Error
            ? err.message
            : String(err)

    if (hadExistingResult && photo.result) {
      // Retain previous scope selection & existing result; show inline retry banner above CompareStage!
      photo.status = 'ready'
      photo.scopeError = { scope, message: msg }
    } else {
      photo.status = 'error'
      photo.errorMessage = msg
      photo.localFailed = code === 'LOCAL_FAILED'
      photo.canTryFast = Boolean(typedErr?.canTryFast || (code === 'LOCAL_FAILED' && packSnapshot.value.models.small))
      photo.canSendToServer = Boolean(
        typedErr?.canSendToServer && isOnline.value && inferenceMode.value !== 'local',
      )
    }
  } finally {
    loadingScope.value = false
    if (!photos.value.some((p) => p.status === 'running')) {
      runningRoute.value = null
    }
  }
}

function drainQueue() {
  while (runningServerCount < SERVER_CONCURRENCY && serverQueue.length > 0) {
    const next = serverQueue.shift()!
    if (!photos.value.some((p) => p.id === next.id)) continue
    runningServerCount++
    void runInferenceForPhoto(next).finally(() => {
      runningServerCount = Math.max(0, runningServerCount - 1)
      drainQueue()
    })
  }
}

function drainLocalQueue() {
  if (runningLocal || localQueue.length === 0) return
  const next = localQueue.shift()!
  if (!photos.value.some((p) => p.id === next.id)) {
    drainLocalQueue()
    return
  }
  runningLocal = true
  void runInferenceForPhoto(next).finally(() => {
    runningLocal = false
    drainLocalQueue()
  })
}

function enqueuePhoto(photo: SessionPhoto) {
  if (photo.promisedLocalOnly) {
    localQueue.push(photo)
    drainLocalQueue()
    return
  }
  const decision = currentRouteDecision.value
  if (decision.kind === 'server') {
    serverQueue.push(photo)
    drainQueue()
  } else {
    localQueue.push(photo)
    drainLocalQueue()
  }
}

async function ingestFiles(files: FileList | File[]) {
  preparingPhotos.value++
  try {
    await prepareBatch(files)
  } finally {
    preparingPhotos.value--
  }
}

async function prepareBatch(files: FileList | File[]) {
  intakeError.value = null
  const list = Array.from(files)
  if (!list.length) return

  // Capture local-only promise synchronously at intake BEFORE any async image prep/queueing
  // so every photo in the batch honors the "no upload" promise even if Full OOMs on photo 1!
  const intakeDecision = currentRouteDecision.value
  const batchPromisedLocalOnly =
    inferenceMode.value === 'local' || intakeDecision.kind === 'local'

  const shapesPromise = loadCountryShapes().catch(() => null)
  // Warm geo prior in background
  void getGeoPrior().catch(() => null)

  for (const file of list) {
    if (file.type && !file.type.startsWith('image/') && !/\.hei[cf]$/i.test(file.name)) {
      intakeError.value = t('intake.unsupportedFile')
      continue
    }
    try {
      const prepared = await preparePhotoForInference(file, file.name || 'photo.jpg')
      const shapes = await shapesPromise
      let initialLoc: LocationFilter = defaultLocation.value
      let exifGps: SessionPhoto['exifGps'] = null
      if (prepared.meta.gps) {
        const iso = shapes ? countryIn(shapes, prepared.meta.gps.lat, prepared.meta.gps.lon) : null
        exifGps = { lat: prepared.meta.gps.lat, lon: prepared.meta.gps.lon, iso }
        initialLoc = {
          mode: 'coords',
          lat: prepared.meta.gps.lat,
          lon: prepared.meta.gps.lon,
          iso,
          source: 'exif',
          elev: defaultLocation.value?.elev ?? null,
        }
      }

      const photo: SessionPhoto = {
        id: `p-${Date.now()}-${++photoSeq}`,
        filename: prepared.filename,
        blob: prepared.blob,
        url: URL.createObjectURL(prepared.blob),
        takenAt: prepared.meta.takenAt,
        exifGps,
        location: initialLoc,
        manualSide: defaultManualSide.value,
        scope: 'union',
        pendingScope: null,
        scopeError: null,
        status: 'pending',
        wakingAttempt: 0,
        slowFallbackModel: null,
        errorMessage: null,
        localFailed: false,
        canTryFast: false,
        canSendToServer: false,
        promisedLocalOnly: batchPromisedLocalOnly,
        raw: null,
        result: null,
        selectedTaxon: null,
        predCache: new Map(),
        unsavedStorage: false,
      }

      photos.value.push(photo)
      const reactivePhoto = photos.value[photos.value.length - 1]
      if (!activeId.value) activeId.value = reactivePhoto.id
      intakeExpanded.value = false
      enqueuePhoto(reactivePhoto)
    } catch (err) {
      if (err instanceof HeicUnsupportedError) {
        intakeError.value = t('intake.heicError')
      } else {
        intakeError.value = t('intake.unsupportedFile')
      }
    }
  }
}

function onFileChange(e: Event) {
  const input = e.target as HTMLInputElement
  if (input.files?.length) {
    void ingestFiles(input.files)
    input.value = ''
  }
}

async function pasteFromClipboard() {
  intakeError.value = null
  try {
    if (!navigator.clipboard?.read) {
      intakeError.value = t('intake.clipboardError')
      return
    }
    const items = await navigator.clipboard.read()
    const files: File[] = []
    for (const item of items) {
      const imgType = item.types.find((tp) => tp.startsWith('image/'))
      if (imgType) {
        const blob = await item.getType(imgType)
        files.push(new File([blob], 'pasted-photo.jpg', { type: imgType }))
      }
    }
    if (!files.length) {
      intakeError.value = t('intake.clipboardError')
      return
    }
    await ingestFiles(files)
  } catch {
    intakeError.value = t('intake.clipboardError')
  }
}

const isWorkspaceActive = ref(false)
let intakeListenersBound = false

function isModalBlockingIntake(): boolean {
  if (aboutOpen.value || lightboxState.open || props.installPrompt.showIosSheet.value) return true
  if (typeof document !== 'undefined' && document.querySelector('[role="dialog"][aria-modal="true"]')) {
    return true
  }
  return false
}

function onGlobalPaste(e: ClipboardEvent) {
  if (!isWorkspaceActive.value || activeRoute.value !== 'identify' || isModalBlockingIntake()) return
  const target = e.target as HTMLElement | null
  if (
    target &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  ) {
    return
  }
  const dt = e.clipboardData
  if (!dt) return
  const files: File[] = []
  for (const item of Array.from(dt.items)) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const f = item.getAsFile()
      if (f) files.push(f)
    }
  }
  if (files.length) {
    e.preventDefault()
    void ingestFiles(files)
  }
}

function onDragEnter(e: DragEvent) {
  if (!isWorkspaceActive.value || activeRoute.value !== 'identify' || isModalBlockingIntake()) return
  if (e.dataTransfer?.types.includes('Files')) {
    e.preventDefault()
    dragDepth.value++
  }
}

function onDragOver(e: DragEvent) {
  if (!isWorkspaceActive.value || activeRoute.value !== 'identify' || isModalBlockingIntake()) return
  if (e.dataTransfer?.types.includes('Files')) {
    e.preventDefault()
  }
}

function onDragLeave() {
  dragDepth.value = Math.max(0, dragDepth.value - 1)
}

function onDrop(e: DragEvent) {
  if (!isWorkspaceActive.value || activeRoute.value !== 'identify' || isModalBlockingIntake()) {
    dragDepth.value = 0
    return
  }
  e.preventDefault()
  dragDepth.value = 0
  if (e.dataTransfer?.files?.length) {
    void ingestFiles(e.dataTransfer.files)
  }
}

function bindGlobalIntakeListeners() {
  isWorkspaceActive.value = true
  if (!intakeListenersBound && typeof window !== 'undefined') {
    window.addEventListener('paste', onGlobalPaste)
    intakeListenersBound = true
  }
}

function unbindGlobalIntakeListeners() {
  isWorkspaceActive.value = false
  dragDepth.value = 0
  if (intakeListenersBound && typeof window !== 'undefined') {
    window.removeEventListener('paste', onGlobalPaste)
    intakeListenersBound = false
  }
}

function removePhoto(id: string) {
  const idx = photos.value.findIndex((p) => p.id === id)
  if (idx < 0) return
  const [removed] = photos.value.splice(idx, 1)
  abortPhoto(removed.id)
  URL.revokeObjectURL(removed.url)
  if (activeId.value === id) {
    activeId.value = photos.value[Math.min(idx, photos.value.length - 1)]?.id ?? null
  }
  if (photos.value.length === 0) {
    intakeExpanded.value = false
  }
}

function onLocationUpdate(nextLoc: LocationFilter) {
  if (activePhoto.value) {
    activePhoto.value.location = nextLoc
    void rerankPhotoForLocation(activePhoto.value)
  } else {
    defaultLocation.value = nextLoc
  }
}

function onManualSideUpdate(nextSide: SideAndes | null) {
  if (activePhoto.value) {
    activePhoto.value.manualSide = nextSide
  } else {
    defaultManualSide.value = nextSide
  }
}

function onScopeChange(scope: CropScope) {
  if (!activePhoto.value) return
  void runInferenceForPhoto(activePhoto.value, scope)
}

function onSelectTaxon(taxon: string) {
  if (!activePhoto.value) return
  activePhoto.value.selectedTaxon = taxon
}

function onRestoreTop() {
  if (!activePhoto.value) return
  activePhoto.value.selectedTaxon = activeTopTaxon.value
}

function cancelAndSwitchLocal(photo: SessionPhoto, model: InstalledModelId) {
  abortPhoto(photo.id)
  photo.promisedLocalOnly = true
  setInferenceMode('local')
  void runInferenceForPhoto(photo, photo.scope, model)
}

function cancelPhotoRun(photo: SessionPhoto) {
  abortPhoto(photo.id)
  photo.status = photo.result ? 'ready' : 'error'
  if (!photo.result) photo.errorMessage = t('status.cancel')
}

async function queueFastAndOpenPacks() {
  packManager.queuePackWhileOffline('model_small')
  navigateTo('packs')
}

// Restore or reprocess photo opened from HistoryView
watch(
  () => pendingHistoryAction.value,
  (action) => {
    if (!action) return
    const { entry, reprocess } = action
    pendingHistoryAction.value = null
    const existing = photos.value.find((p) => p.id === entry.id)
    if (existing) {
      activeId.value = existing.id
      intakeExpanded.value = false
      if (reprocess) void runInferenceForPhoto(existing)
      return
    }
    const photo: SessionPhoto = {
      id: entry.id,
      filename: entry.filename,
      blob: entry.photo,
      url: URL.createObjectURL(entry.photo),
      takenAt: entry.takenAt,
      exifGps:
        entry.location?.mode === 'coords' && entry.location.source === 'exif'
          ? { lat: entry.location.lat, lon: entry.location.lon, iso: entry.location.iso ?? null }
          : null,
      location: entry.location,
      manualSide: null,
      scope: entry.result.scope ?? 'union',
      pendingScope: null,
      scopeError: null,
      status: 'ready',
      wakingAttempt: 0,
      slowFallbackModel: null,
      errorMessage: null,
      localFailed: false,
      canTryFast: false,
      canSendToServer: false,
      promisedLocalOnly: inferenceMode.value === 'local' || currentRouteDecision.value.kind === 'local',
      raw: entry.raw ?? null,
      result: entry.result,
      selectedTaxon:
        entry.result.headline.kind === 'species'
          ? entry.result.headline.name
          : entry.result.headline.kind === 'genus'
            ? entry.result.headline.genus
            : entry.result.species[0]?.[0] ?? null,
      predCache: new Map(),
      unsavedStorage: false,
    }
    photos.value.unshift(photo)
    const reactivePhoto = photos.value[0]
    activeId.value = reactivePhoto.id
    intakeExpanded.value = false
    if (reprocess) {
      void runInferenceForPhoto(reactivePhoto)
    }
  },
  { immediate: true },
)

watch(
  () => [packSnapshot.value.models.small, packSnapshot.value.models.full],
  () => {
    void refreshFastMissingBytes()
  },
)

onMounted(() => {
  window.addEventListener('resize', onWinResize)
})

onActivated(() => {
  bindGlobalIntakeListeners()
  void refreshFastMissingBytes()
})

onDeactivated(() => {
  unbindGlobalIntakeListeners()
})

onBeforeUnmount(() => {
  unbindGlobalIntakeListeners()
  window.removeEventListener('resize', onWinResize)
  for (const p of photos.value) {
    abortPhoto(p.id)
    URL.revokeObjectURL(p.url)
  }
})
</script>

<template>
  <div
    class="identify-workspace"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <!-- Hidden file inputs -->
    <input
      ref="fileInputRef"
      type="file"
      accept="image/*"
      multiple
      class="sr-only"
      @change="onFileChange"
    />
    <input
      ref="cameraInputRef"
      type="file"
      accept="image/*"
      capture="environment"
      class="sr-only"
      @change="onFileChange"
    />

    <!-- Full-workspace drag-drop dashed overlay -->
    <div v-if="isDragging" class="drop-overlay" aria-hidden="true">
      <div class="drop-overlay__box">
        <Upload :size="36" :stroke-width="2" />
        <span class="text-section">{{ t('intake.dropHint') }}</span>
      </div>
    </div>

    <!-- Polite completion live region -->
    <div class="sr-only" aria-live="polite">{{ statusAnnouncement }}</div>

    <!-- ACTIVE PHOTO STRIP (when photos exist) -->
    <section v-if="photos.length > 0" class="photo-strip card" :aria-label="t('compare.userPhoto')">
      <div class="photo-strip__thumbs" role="list">
        <div
          v-for="p in photos"
          :key="p.id"
          role="listitem"
          class="thumb-wrap"
        >
          <button
            type="button"
            class="thumb-btn"
            :class="{
              'is-active': activePhoto?.id === p.id,
              'is-error': p.status === 'error',
            }"
            :aria-current="activePhoto?.id === p.id ? 'true' : undefined"
            :aria-label="p.filename"
            @click="activeId = p.id; showAdultForImmature = false"
          >
            <img :src="p.url" :alt="p.filename" class="thumb-img" />
            <span v-if="p.status === 'running'" class="thumb-badge thumb-badge--spin">
              <Loader2 :size="12" class="spin-icon" aria-hidden="true" />
            </span>
            <span v-else-if="p.status === 'error'" class="thumb-badge thumb-badge--err">
              <AlertTriangle :size="12" aria-hidden="true" />
            </span>
            <span v-else-if="activePhoto?.id === p.id" class="thumb-badge thumb-badge--ok">
              <Check :size="12" :stroke-width="3" aria-hidden="true" />
            </span>
          </button>
        </div>
      </div>

      <div class="photo-strip__actions">
        <button
          type="button"
          class="icon-btn strip-btn"
          :aria-label="t('intake.camera')"
          :title="t('intake.camera')"
          @click="cameraInputRef?.click()"
        >
          <Camera :size="20" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="btn btn--subtle strip-btn"
          :aria-label="t('intake.gallery')"
          :title="t('intake.gallery')"
          @click="fileInputRef?.click()"
        >
          <Images :size="18" :stroke-width="2" aria-hidden="true" />
          <span class="strip-btn__label">{{ t('intake.gallery') }}</span>
        </button>
        <button
          v-if="activePhoto"
          type="button"
          class="icon-btn strip-btn"
          :aria-label="t('intake.removePhoto')"
          :title="t('intake.removePhoto')"
          @click="removePhoto(activePhoto.id)"
        >
          <Trash2 :size="18" :stroke-width="2" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="icon-btn strip-btn"
          :aria-expanded="intakeExpanded"
          :aria-label="intakeExpanded ? t('intake.collapseIntake') : t('intake.expandIntake')"
          :title="intakeExpanded ? t('intake.collapseIntake') : t('intake.expandIntake')"
          @click="intakeExpanded = !intakeExpanded"
        >
          <ChevronUp v-if="intakeExpanded" :size="20" :stroke-width="2" aria-hidden="true" />
          <ChevronDown v-else :size="20" :stroke-width="2" aria-hidden="true" />
        </button>
      </div>
    </section>

    <!-- IDLE OR EXPANDED INTAKE -->
    <section
      v-if="photos.length === 0 || intakeExpanded"
      class="intake-shell"
      :class="{ 'intake-shell--idle': photos.length === 0 }"
    >
      <div class="intake-drop card">
        <!-- Wing-shaped focus reticle SVG -->
        <svg
          class="wing-reticle"
          viewBox="0 0 120 76"
          width="92"
          height="58"
          fill="none"
          aria-hidden="true"
        >
          <path d="M12 22 V10 H24 M96 10 H108 V22 M108 54 V66 H96 M24 66 H12 V54" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" />
          <path d="M56 36 Q46 18 32 18 Q27 31 39 40 L56 42 Z" fill="var(--bg-recessed)" stroke="currentColor" stroke-width="2" />
          <path d="M56 45 L40 43 Q32 53 45 61 Q54 60 56 45 Z" fill="var(--accent-warm)" fill-opacity="0.22" stroke="var(--accent-warm)" stroke-width="1.8" />
          <path d="M64 36 Q74 18 88 18 Q93 31 81 40 L64 42 Z" fill="var(--bg-recessed)" stroke="currentColor" stroke-width="2" />
          <path d="M64 45 L80 43 Q88 53 75 61 Q66 60 64 45 Z" fill="var(--accent-warm)" fill-opacity="0.22" stroke="var(--accent-warm)" stroke-width="1.8" />
          <path d="M60 28 Q64 38 60 56 Q56 38 60 28 Z" fill="currentColor" />
        </svg>

        <h1 class="intake-heading">{{ t('intake.heading') }}</h1>

        <!-- Phone layout: Camera primary, Gallery + Paste beneath; Desktop: Choose photos primary + Camera + Paste -->
        <div class="intake-actions" :class="{ 'intake-actions--phone': isPhoneIntake }">
          <template v-if="isPhoneIntake">
            <button
              type="button"
              class="btn btn--primary intake-primary-btn"
              @click="cameraInputRef?.click()"
            >
              <Camera :size="20" :stroke-width="2" aria-hidden="true" />
              <span>{{ t('intake.camera') }}</span>
            </button>
            <div class="intake-phone-row">
              <button type="button" class="btn" @click="fileInputRef?.click()">
                <FolderOpen :size="18" :stroke-width="2" aria-hidden="true" />
                <span>{{ t('intake.gallery') }}</span>
              </button>
              <button type="button" class="btn" @click="pasteFromClipboard">
                <Clipboard :size="18" :stroke-width="2" aria-hidden="true" />
                <span>{{ t('intake.paste') }}</span>
              </button>
            </div>
          </template>
          <template v-else>
            <button
              type="button"
              class="btn btn--primary"
              @click="fileInputRef?.click()"
            >
              <FolderOpen :size="20" :stroke-width="2" aria-hidden="true" />
              <span>{{ t('intake.choosePhotos') }}</span>
            </button>
            <button type="button" class="btn" @click="cameraInputRef?.click()">
              <Camera :size="20" :stroke-width="2" aria-hidden="true" />
              <span>{{ t('intake.camera') }}</span>
            </button>
            <button type="button" class="btn" @click="pasteFromClipboard">
              <Clipboard :size="20" :stroke-width="2" aria-hidden="true" />
              <span>{{ t('intake.paste') }}</span>
              <kbd class="kbd-hint">{{ t('intake.pasteShortcut') }}</kbd>
            </button>
          </template>
        </div>

        <p v-if="intakeError" class="intake-error card card--danger" role="alert">
          <AlertTriangle :size="18" :stroke-width="2" style="flex-shrink: 0" aria-hidden="true" />
          <span>{{ intakeError }}</span>
        </p>
      </div>

      <!-- 3-segment mode switch row -->
      <div class="intake-row">
        <div class="mode-segments" role="radiogroup" :aria-label="t('status.modeLabel')">
          <button
            v-for="m in [
              { id: 'auto' as InferenceMode, label: t('status.modeAuto') },
              { id: 'local' as InferenceMode, label: t('status.modeLocal') },
              { id: 'server' as InferenceMode, label: t('status.modeServer') },
            ]"
            :key="m.id"
            type="button"
            role="radio"
            :aria-checked="inferenceMode === m.id"
            class="mode-seg"
            :class="{ 'is-active': inferenceMode === m.id }"
            @click="setInferenceMode(m.id)"
          >
            {{ m.label }}
          </button>
        </div>
      </div>

      <!-- Location controls row (idle) -->
      <LocationFilterBar
        v-if="photos.length === 0"
        :location="defaultLocation"
        :manual-side="defaultManualSide"
        :exif-gps="null"
        :raw-leaves="null"
        @update:location="onLocationUpdate"
        @update:manual-side="onManualSideUpdate"
      />

      <!-- Offline no-model recovery card -->
      <div v-if="showOfflineRecovery" class="card card--warn recovery-card" role="status">
        <div class="recovery-card__head">
          <WifiOff :size="20" :stroke-width="2" class="icon-warn" aria-hidden="true" />
          <h2 class="text-control" style="margin: 0; font-weight: 700">
            {{ t('status.offlineRecoveryTitle') }}
          </h2>
        </div>
        <p class="text-meta" style="margin: 0">{{ t('status.offlineRecoveryBody') }}</p>
        <div class="recovery-card__actions">
          <button
            v-if="!isOnline"
            type="button"
            class="btn btn--primary"
            @click="queueFastAndOpenPacks"
          >
            <Download :size="18" :stroke-width="2" aria-hidden="true" />
            <span>{{ t('status.queueFastDownload', { size: fmtMb(fastMissingBytes) }) }}</span>
          </button>
          <button
            v-else
            type="button"
            class="btn btn--primary"
            @click="navigateTo('packs')"
          >
            <Download :size="18" :stroke-width="2" aria-hidden="true" />
            <span>{{ t('status.goToPacks') }}</span>
          </button>
          <button type="button" class="btn btn--subtle" @click="openGuidesBrowse()">
            {{ t('status.openGuides') }}
          </button>
        </div>
      </div>

      <!-- Route-specific privacy line -->
      <p class="privacy-line text-meta">{{ privacyLine }}</p>

      <!-- Install bar beneath idle intake (never shown while comparing) -->
      <InstallBanner
        v-if="photos.length === 0"
        :show="props.installPrompt.shouldShowBanner.value"
        @install="props.installPrompt.triggerInstall()"
        @dismiss="props.installPrompt.dismissFor14Days()"
      />
    </section>

    <!-- ACTIVE RESULTS WORKSPACE -->
    <template v-if="activePhoto">
      <LocationFilterBar
        :location="activeLocation"
        :manual-side="activeManualSide"
        :exif-gps="activePhoto.exifGps"
        :raw-leaves="activePhoto.raw?.fullLeaves ?? null"
        :rerank-disabled="!canRerankActivePhoto"
        @update:location="onLocationUpdate"
        @update:manual-side="onManualSideUpdate"
        @reprocess="runInferenceForPhoto(activePhoto)"
      />

      <div v-if="activePhoto.unsavedStorage" class="card card--warn unsaved-note" role="status">
        <AlertTriangle :size="18" :stroke-width="2" class="icon-warn" aria-hidden="true" />
        <span class="text-meta">{{ t('history.storageFailed') }}</span>
      </div>

      <!-- Running state (before first result) -->
      <section v-if="activePhoto.status === 'running' && !activePhoto.result" class="running-card card">
        <div class="running-card__preview">
          <img :src="activePhoto.url" :alt="activePhoto.filename" class="running-thumb" />
          <div class="running-card__body">
            <div class="running-card__title">
              <Loader2 :size="20" class="spin-icon" aria-hidden="true" />
              <span class="text-section">
                {{
                  activePhoto.wakingAttempt > 0
                    ? t('status.startingServer')
                    : runningRoute === 'local'
                      ? t('status.localRunning')
                      : t('status.serverRunning')
                }}
              </span>
            </div>
            <p v-if="activePhoto.slowFallbackModel" class="text-meta" style="margin: 4px 0 0">
              {{ t('status.serverSlowNotice') }}
            </p>
            <div class="running-card__actions">
              <button
                v-if="activePhoto.slowFallbackModel"
                type="button"
                class="btn btn--primary"
                @click="cancelAndSwitchLocal(activePhoto, activePhoto.slowFallbackModel)"
              >
                {{ t('status.switchToLocal') }}
              </button>
              <button
                type="button"
                class="btn btn--subtle"
                @click="cancelPhotoRun(activePhoto)"
              >
                <X :size="18" :stroke-width="2" aria-hidden="true" />
                <span>{{ t('status.cancel') }}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- Isolated item error with Retry, explicit local/server recovery, or Remove -->
      <section v-else-if="activePhoto.status === 'error' && !activePhoto.result" class="card card--danger error-card" role="alert">
        <div class="error-card__head">
          <AlertTriangle :size="20" :stroke-width="2" style="color: var(--semantic-danger); flex-shrink: 0" aria-hidden="true" />
          <p class="text-control" style="margin: 0">{{ activePhoto.errorMessage }}</p>
        </div>
        <div class="error-card__actions">
          <button type="button" class="btn btn--primary" @click="runInferenceForPhoto(activePhoto)">
            <RefreshCw :size="18" :stroke-width="2" aria-hidden="true" />
            <span>{{ t('intake.retry') }}</span>
          </button>
          <button
            v-if="activePhoto.localFailed && activePhoto.canTryFast && packSnapshot.models.small"
            type="button"
            class="btn"
            @click="runInferenceForPhoto(activePhoto, activePhoto.scope, 'small')"
          >
            {{ t('status.tryFastModel') }}
          </button>
          <button
            v-if="activePhoto.localFailed && activePhoto.canSendToServer"
            type="button"
            class="btn"
            @click="runInferenceForPhoto(activePhoto, activePhoto.scope, undefined, true)"
          >
            {{ t('status.sendToServer') }}
          </button>
          <button
            v-if="!activePhoto.localFailed && hasAnyLocalModel"
            type="button"
            class="btn"
            @click="cancelAndSwitchLocal(activePhoto, activeLocalModel)"
          >
            {{ t('status.switchToLocal') }}
          </button>
          <button type="button" class="btn btn--subtle" @click="navigateTo('packs')">
            {{ t('status.goToPacks') }}
          </button>
          <button type="button" class="btn btn--danger" @click="removePhoto(activePhoto.id)">
            {{ t('intake.removePhoto') }}
          </button>
        </div>
      </section>

      <!-- READY RESULTS GRID -->
      <template v-else-if="activePhoto.result">
        <div class="results-grid">
          <!-- Left column: TopMatch/Immature + inline scope retry + sticky CompareStage -->
          <div class="results-left">
            <ImmatureCard
              v-if="showImmaturePrimary && activePhoto.result.immatureId"
              :immature-id="activePhoto.result.immatureId"
              @select-taxon="onSelectTaxon"
              @toggle-adult-alternatives="(open) => (showAdultForImmature = open)"
            />

            <TopMatchCard
              v-if="!showImmaturePrimary || showAdultForImmature"
              :result="activePhoto.result"
              :selected-taxon="activeSelectedTaxon"
              @select-taxon="onSelectTaxon"
              @restore-top="onRestoreTop"
            />

            <div
              v-if="activePhoto.scopeError"
              class="card card--danger scope-error-banner"
              role="alert"
            >
              <AlertTriangle :size="18" :stroke-width="2" style="color: var(--semantic-danger); flex-shrink: 0" aria-hidden="true" />
              <span class="text-meta" style="flex: 1">{{ activePhoto.scopeError.message }}</span>
              <button
                type="button"
                class="btn btn--primary scope-retry-btn"
                @click="runInferenceForPhoto(activePhoto, activePhoto.scopeError.scope)"
              >
                <RefreshCw :size="15" :stroke-width="2" aria-hidden="true" />
                <span>{{ t('intake.retry') }}</span>
              </button>
              <button
                type="button"
                class="icon-btn"
                :aria-label="t('status.dismiss')"
                @click="activePhoto.scopeError = null"
              >
                <X :size="16" :stroke-width="2" aria-hidden="true" />
              </button>
            </div>

            <CompareStage
              :photo-url="activePhoto.url"
              :photo-filename="activePhoto.filename"
              :result="activePhoto.result"
              :selected-taxon="activeSelectedTaxon"
              :scope="activePhoto.scope"
              :location="activePhoto.location"
              :loading-scope="loadingScope"
              :adult-reference="showImmaturePrimary"
              @change-scope="onScopeChange"
              @select-taxon="onSelectTaxon"
            />
          </div>

          <!-- Right column: Candidate Tree -->
          <div class="results-right">
            <TaxonTreePanel
              v-if="!showImmaturePrimary || showAdultForImmature"
              :result="activePhoto.result"
              :selected-taxon="activeSelectedTaxon"
              @select-taxon="onSelectTaxon"
            />
          </div>
        </div>

        <!-- Full-width Confirmar Field Guide opening row below comparison -->
        <ConfirmarCard
          v-if="!showImmaturePrimary || showAdultForImmature"
          :result="activePhoto.result"
          :selected-taxon="activeSelectedTaxon"
          :location="activePhoto.location"
          :manual-side="activePhoto.manualSide"
          @update:manual-side="onManualSideUpdate"
        />

        <!-- Honest server host readout once a server result arrives (below fold, zero clutter) -->
        <p
          v-if="activePhoto.result.endpointHost"
          class="result-host-note text-meta"
          :data-endpoint-host="activePhoto.result.endpointHost"
        >
          {{ t('results.serverHostNote', { host: activePhoto.result.endpointHost }) }}
        </p>
      </template>
    </template>
  </div>
</template>

<style scoped>
.identify-workspace {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.drop-overlay {
  position: fixed;
  inset: 0;
  z-index: 70;
  background-color: var(--scrim);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-5);
  pointer-events: none;
}

.drop-overlay__box {
  width: 100%;
  max-width: 560px;
  min-height: 240px;
  border: 3px dashed var(--accent-primary);
  border-radius: var(--radius-dialog);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  padding: var(--space-5);
  text-align: center;
}

/* Photo strip */
.photo-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: 2px var(--space-2);
  min-height: 48px;
}

.photo-strip__thumbs {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  scrollbar-width: thin;
  padding: 0;
  min-width: 0;
  flex: 1;
}

.thumb-wrap {
  flex-shrink: 0;
}

.thumb-btn {
  position: relative;
  width: var(--touch-target);
  height: var(--touch-target);
  padding: 0;
  border: 2px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background-color: var(--bg-recessed);
  overflow: hidden;
  cursor: pointer;
}

.thumb-btn.is-active {
  border-color: var(--accent-primary);
  box-shadow: 0 0 0 1px var(--accent-primary);
}

.thumb-btn.is-error {
  border-color: var(--semantic-danger);
}

.thumb-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.thumb-badge {
  position: absolute;
  right: 1px;
  bottom: 1px;
  width: 16px;
  height: 16px;
  border-radius: 3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--accent-primary-ink);
}

.thumb-badge--ok {
  background-color: var(--semantic-ok);
}

.thumb-badge--err {
  background-color: var(--semantic-danger);
}

.thumb-badge--spin {
  background-color: var(--bg-surface);
  color: var(--ink-primary);
}

.photo-strip__actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.strip-btn {
  min-height: var(--touch-target);
  padding: 4px 10px;
}

@media (max-width: 379px) {
  .strip-btn__label {
    display: none;
  }
}

/* Idle intake */
.intake-shell {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  max-width: 780px;
  width: 100%;
  margin: var(--space-2) auto 0;
}

.intake-drop {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: var(--space-3);
  padding: var(--space-5) var(--space-4);
  min-height: 248px;
  border: 2px dashed var(--border-control);
}

.wing-reticle {
  color: var(--accent-primary);
}

.intake-heading {
  margin: 0;
  font-size: var(--text-title);
  line-height: var(--lh-title);
  font-weight: 700;
  color: var(--ink-primary);
}

/* Before the first photo a laptop screen is otherwise empty, so the drop area grows and sits lower */
@media (min-width: 1000px) {
  .intake-shell--idle {
    width: min(100%, 960px);
    max-width: none;
    margin-block-start: clamp(16px, 8dvh, 88px);
  }

  .intake-shell--idle .intake-drop {
    min-height: clamp(264px, 38dvh, 360px);
  }
}

@media (min-width: 1000px) and (max-height: 699px) {
  .intake-shell--idle {
    margin-block-start: 12px;
  }

  .intake-shell--idle .intake-drop {
    min-height: 224px;
  }
}

@media (max-width: 767px) {
  .intake-drop {
    min-height: 224px;
    padding: var(--space-4) var(--space-3);
  }

  .intake-heading {
    font-size: var(--text-section);
    line-height: var(--lh-section);
  }
}

.intake-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.intake-actions--phone {
  width: 100%;
  flex-direction: column;
}

.intake-primary-btn {
  width: 100%;
}

.intake-phone-row {
  width: 100%;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-2);
}

.kbd-hint {
  font-family: var(--font-mono);
  font-size: 0.75rem;
  padding: 1px 5px;
  border-radius: var(--radius-tag);
  border: 1px solid var(--border-subtle);
  background-color: var(--bg-recessed);
  color: var(--ink-secondary);
}

.intake-error {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  text-align: left;
  font-size: var(--text-meta);
  margin: 0;
  padding: var(--space-2) var(--space-3);
}

.intake-row {
  display: flex;
  align-items: center;
  justify-content: center;
}

.mode-segments {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  width: 100%;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  overflow: hidden;
  background-color: var(--bg-surface);
}

.mode-seg {
  min-height: var(--touch-target);
  border: 0;
  background: transparent;
  color: var(--ink-secondary);
  font-family: var(--font-sans);
  font-size: var(--text-control);
  font-weight: 600;
  cursor: pointer;
  padding: var(--space-2);
}

.mode-seg + .mode-seg {
  border-left: 1px solid var(--border-subtle);
}

.mode-seg.is-active {
  background-color: var(--bg-recessed);
  color: var(--accent-primary);
  box-shadow: var(--selected-bar);
}

.privacy-line {
  max-inline-size: 68ch;
  margin: 0 auto;
  text-align: center;
}

.recovery-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.recovery-card__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.recovery-card__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.icon-warn {
  color: var(--semantic-warn);
  flex-shrink: 0;
}

.unsaved-note {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
}

/* Running & Error cards */
.running-card__preview {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  flex-wrap: wrap;
}

.running-thumb {
  width: 96px;
  height: 96px;
  object-fit: contain;
  border-radius: var(--radius-control);
  background-color: var(--bg-recessed);
  border: 1px solid var(--border-subtle);
}

.running-card__body {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  flex: 1;
  min-width: 0;
}

.running-card__title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.running-card__actions,
.error-card__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-1);
}

.error-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.error-card__head {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
}

.scope-error-banner {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 6px var(--space-3);
}

.scope-retry-btn {
  min-height: var(--touch-target);
  padding: 4px 12px;
  font-size: var(--text-meta);
}

.result-host-note {
  margin: 2px 0 0;
  text-align: right;
}

.spin-icon {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* Desktop: comparison takes the free width, candidates keep 320 to 460px */
.results-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) clamp(320px, 32vw, 460px);
  gap: var(--space-4);
  align-items: start;
}

.results-left {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.results-right {
  min-width: 0;
}

@media (max-width: 999px) {
  .identify-workspace {
    gap: 4px;
  }

  .results-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 4px;
  }

  .results-left {
    gap: 4px;
  }
}
</style>
