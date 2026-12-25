/**
 * Shared reactive application state coordinating shell navigation, theme, inference mode,
 * pack readiness, active pack transfers, history restore/reprocess, and PhotoLightbox.
 */
import { computed, reactive, ref } from 'vue'
import { clearFullOomSentinel, consumeFullOomSentinel } from './inference/offlineEngine'
import { chooseInferenceRoute } from './inference/router'
import { createServerClient, hostOfEndpoint, loadEndpointConfig } from './inference/serverClient'
import type { InferenceMode, InstalledModelId } from './inference/types'
import { createRefPhotoClient } from './media/refPhotos'
import {
  createPackManager, mediaDefaults, readQueuedPacks,
  type PackId,
  type PackReadinessSnapshot,
} from './packs/packManager'
import { DownloadError, transferErrorCode } from './packs/resumable'
import type { NativeGuidePanel } from './confirmar/nativeGuides'
import type { HistoryEntry } from './storage/historyStore'

export type AppRoute = 'identify' | 'guides' | 'history' | 'packs' | 'curate'
export type ThemePreference = 'system' | 'light' | 'dark'

export interface LightboxItem {
  id: string
  url: string
  alt: string
  title?: string
  italicTitle?: boolean
  subtitle?: string
  credit: string
  license?: string | null
  licenseUrl?: string | null
  sourceUrl?: string | null
  isMuseum?: boolean
  isUserPhoto?: boolean
  /** Confirmar step panel: its labels and arrows are drawn over the image in the active language. */
  guidePanel?: NativeGuidePanel
}

export interface PackTransferState {
  /** Photos the source no longer has, set only once a transfer has finished and been counted. */
  skippedCount?: number
  active: boolean
  phase: 'downloading' | 'verifying' | 'waiting' | 'paused' | 'error'
  doneBytes: number
  totalBytes: number
  doneCount?: number
  totalCount?: number
  error?: string | null
}

const THEME_KEY = 'lep-id:theme'
const MODE_KEY = 'lep-id:mode'
const LOCAL_MODEL_KEY = 'lep-id:local-model'

function readSavedTheme(): ThemePreference {
  try {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem(THEME_KEY) : null
    if (v === 'light' || v === 'dark' || v === 'system') return v
  } catch {
    /* ignore */
  }
  return 'system'
}

function readSavedMode(): InferenceMode {
  try {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem(MODE_KEY) : null
    if (v === 'auto' || v === 'local' || v === 'server') return v
  } catch {
    /* ignore */
  }
  return 'auto'
}

function readSavedLocalModel(): InstalledModelId {
  try {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem(LOCAL_MODEL_KEY) : null
    if (v === 'small' || v === 'full') return v
  } catch {
    /* ignore */
  }
  return 'small'
}

function initialRouteFromHash(): AppRoute {
  if (typeof location === 'undefined') return 'identify'
  const h = location.hash.replace(/^#\/?/, '').toLowerCase()
  if (h === 'guides' || h === 'history' || h === 'packs' || h === 'identify' || h === 'curate') return h
  return 'identify'
}

// Singletons shared across all components
export const endpointRevision = ref<number>(0)
export const packManager = createPackManager()
export const serverClient = createServerClient({
  onStateChange: () => {
    endpointRevision.value++
  },
})
export const refClient = createRefPhotoClient()

export const activeRoute = ref<AppRoute>(initialRouteFromHash())
export const themePref = ref<ThemePreference>(readSavedTheme())
export const systemDark = ref<boolean>(
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false,
)
export const resolvedTheme = computed<'light' | 'dark'>(() =>
  themePref.value === 'system' ? (systemDark.value ? 'dark' : 'light') : themePref.value,
)

export const inferenceMode = ref<InferenceMode>(readSavedMode())
export const activeLocalModel = ref<InstalledModelId>(readSavedLocalModel())
export const isOnline = ref<boolean>(typeof navigator === 'undefined' ? true : navigator.onLine)
export const runningRoute = ref<null | 'local' | 'server'>(null)
export const fullOomTripped = ref<boolean>(false)
export const fullOomNotice = ref<boolean>(false)
export const activeHasPhotos = ref<boolean>(false)
/** A Curate batch is running or a decision is not saved yet. */
export const curateBusy = ref<boolean>(false)

export const aboutOpen = ref<boolean>(false)
export const modePopoverOpen = ref<boolean>(false)

export const guidesInitialSearch = ref<string>('')
export const guidesSubTab = ref<'confirmar' | 'all-taxa'>('confirmar')

export const pendingHistoryAction = ref<{
  entry: HistoryEntry
  reprocess: boolean
  seq: number
} | null>(null)
let historyActionSeq = 0

export const packSnapshot = ref<PackReadinessSnapshot>({
  shellReady: false,
  models: { small: false, full: false },
  ...mediaDefaults,
  queuedPacks: [],
})

export const packTransfers = reactive<Record<PackId, PackTransferState>>({
  model_small: { active: false, phase: 'downloading', doneBytes: 0, totalBytes: 0, error: null },
  model_full: { active: false, phase: 'downloading', doneBytes: 0, totalBytes: 0, error: null },
  museum_wings: { active: false, phase: 'downloading', doneBytes: 0, totalBytes: 0, error: null },
  field_thumbs: { active: false, phase: 'downloading', doneBytes: 0, totalBytes: 0, error: null },
  guides: { active: false, phase: 'downloading', doneBytes: 0, totalBytes: 0, error: null },
})

export const lightboxState = reactive<{
  open: boolean
  items: LightboxItem[]
  index: number
}>({
  open: false,
  items: [],
  index: 0,
})

export function openLightbox(items: LightboxItem[], index = 0): void {
  if (!items.length) return
  lightboxState.items = items
  lightboxState.index = Math.max(0, Math.min(index, items.length - 1))
  lightboxState.open = true
}

export function closeLightbox(): void {
  lightboxState.open = false
}

export function navigateTo(route: AppRoute): void {
  activeRoute.value = route
  if (typeof window !== 'undefined' && location.hash !== `#${route}`) {
    try {
      window.history.replaceState(window.history.state, '', `#${route}`)
    } catch {
      /* ignore */
    }
  }
}

export function openGuidesBrowse(query = ''): void {
  guidesSubTab.value = 'confirmar'
  if (query) guidesInitialSearch.value = query
  navigateTo('guides')
}

export function openHistoryEntry(entry: HistoryEntry, reprocess = false): void {
  pendingHistoryAction.value = { entry, reprocess, seq: ++historyActionSeq }
  navigateTo('identify')
}

export function applyThemeToDom(): void {
  if (typeof document === 'undefined') return
  const theme = resolvedTheme.value
  const root = document.documentElement
  root.setAttribute('data-theme', theme)
  root.setAttribute('data-theme-pref', themePref.value)
  root.style.colorScheme = theme
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) {
    meta.setAttribute('content', theme === 'dark' ? '#141413' : '#FAF8F3')
  }
}

export function setThemePref(pref: ThemePreference): void {
  themePref.value = pref
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(THEME_KEY, pref)
  } catch {
    /* ignore */
  }
  applyThemeToDom()
}

export function setInferenceMode(mode: InferenceMode): void {
  inferenceMode.value = mode
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(MODE_KEY, mode)
  } catch {
    /* ignore */
  }
}

export function setActiveLocalModel(model: InstalledModelId): void {
  activeLocalModel.value = model
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LOCAL_MODEL_KEY, model)
  } catch {
    /* ignore */
  }
}

export function notifyOomTrip(): void {
  fullOomTripped.value = true
  fullOomNotice.value = true
  if (activeLocalModel.value === 'full' && packSnapshot.value.models.small) {
    setActiveLocalModel('small')
  }
}

export const activeServerHost = computed<string>(() => {
  void endpointRevision.value
  return serverClient.activeHost() || hostOfEndpoint(loadEndpointConfig().primary)
})

export const configuredServerHosts = computed<{ primary: string; fallback: string | null }>(() => {
  void endpointRevision.value
  return serverClient.configuredHosts()
})

export const currentRouteDecision = computed(() =>
  chooseInferenceRoute({
    mode: inferenceMode.value,
    online: isOnline.value,
    installed: packSnapshot.value.models,
    activeLocalModel: activeLocalModel.value,
    fullOomTripped: fullOomTripped.value,
  }),
)

export const isOfflineReady = computed<boolean>(() => {
  const s = packSnapshot.value
  return s.shellReady && (s.models.small || s.models.full)
})

export const hasAnyLocalModel = computed<boolean>(
  () => packSnapshot.value.models.small || packSnapshot.value.models.full,
)

let refreshSequence = 0
export async function refreshPackSnapshot(includeMedia = true): Promise<PackReadinessSnapshot> {
  const sequence = ++refreshSequence
  const snap = await packManager.snapshot(includeMedia)
  if (sequence !== refreshSequence) {
    if (includeMedia) {
      const { museum, field, guides, mediaKnown } = snap
      Object.assign(packSnapshot.value, { museum, field, guides, mediaKnown })
    }
    return packSnapshot.value
  }
  packSnapshot.value = snap
  if (snap.models.full && !snap.models.small && !fullOomTripped.value) {
    setActiveLocalModel('full')
  } else if (snap.models.small && !snap.models.full) {
    setActiveLocalModel('small')
  }
  return snap
}

const generations = new Map<PackId, number>()
const pendingWrites = ref(0)
export const updateBlocked = computed(() => activeHasPhotos.value || curateBusy.value || pendingWrites.value > 0 ||
  Object.values(packTransfers).some((tr) => tr.active))

function nextGeneration(id: PackId) {
  const generation = (generations.get(id) ?? 0) + 1
  generations.set(id, generation)
  return () => generations.get(id) === generation
}

/** `automatic` marks a queued pack that starts by itself, which a pause or cancel in any tab still stops. */
export async function startPackTransfer(packId: PackId, automatic = false): Promise<void> {
  const tr = packTransfers[packId]
  if (tr.active) return
  if (
    (packId === 'model_small' && packTransfers.model_full.active) ||
    (packId === 'model_full' && packTransfers.model_small.active)
  ) {
    return
  }
  if (packId === 'guides') {
    if (!automatic) packManager.releaseGuides()
    else if (packManager.guidesHeld()) return
  }
  const current = nextGeneration(packId)
  if (!isOnline.value) {
    packManager.queuePackWhileOffline(packId)
    packSnapshot.value.queuedPacks = readQueuedPacks()
    return
  }
  packManager.dequeuePack(packId)
  packSnapshot.value.queuedPacks = readQueuedPacks()
  pendingWrites.value++
  tr.active = true
  tr.phase = 'downloading'
  tr.doneCount = 0
  tr.doneBytes = 0
  tr.totalBytes = 0
  tr.error = null
  tr.skippedCount = 0
  let skipped = 0

  try {
    if (packId === 'model_small' || packId === 'model_full') {
      const kind: InstalledModelId = packId === 'model_small' ? 'small' : 'full'
      await packManager.startModelDownload(kind, (p) => {
        if (!current()) return
        tr.doneBytes = p.doneBytes
        tr.totalBytes = p.totalBytes
        tr.phase = p.phase
      })
    } else {
      await packManager.startMediaDownload(packId, (p) => {
        if (!current()) return
        tr.doneBytes = p.doneBytes
        tr.totalBytes = p.totalBytes
        tr.doneCount = p.doneCount
        tr.totalCount = p.totalCount
        skipped = Math.max(skipped, p.skippedCount ?? 0)
        tr.phase = p.waiting ? 'waiting' : 'downloading'
      }, automatic)
    }
    if (!current()) return
    tr.active = false
    tr.error = null
    await refreshPackSnapshot(!packId.startsWith('model_'))
    if (current()) tr.skippedCount = skipped
  } catch (err) {
    if (!current()) return
    tr.active = false
    if (err instanceof DownloadError && err.kind === 'cancelled') {
      if ((tr.phase as string) !== 'paused') {
        tr.doneBytes = 0
        tr.totalBytes = 0
      }
      return
    }
    tr.phase = 'error'
    tr.error = transferErrorCode(err)
    console.warn(`Pack ${packId} failed`, err)
    if (!packId.startsWith('model_')) await refreshPackSnapshot()
  } finally {
    pendingWrites.value--
  }
}

export function pausePackTransfer(packId: PackId): void {
  const tr = packTransfers[packId]
  nextGeneration(packId)
  tr.phase = 'paused'
  tr.active = false
  packManager.pausePack(packId)
  packSnapshot.value.queuedPacks = readQueuedPacks()
}

export async function cancelPackTransfer(packId: PackId, remove = false): Promise<void> {
  const current = nextGeneration(packId)
  pendingWrites.value++
  const tr = packTransfers[packId]
  tr.active = false
  tr.phase = 'downloading'
  tr.doneCount = 0
  tr.doneBytes = 0
  tr.totalBytes = 0
  tr.error = null
  tr.skippedCount = 0
  try {
    if (remove) await packManager.removePack(packId)
    else await packManager.cancelPack(packId)
    if (current()) await refreshPackSnapshot(!packId.startsWith('model_'))
  } finally {
    pendingWrites.value--
  }
}

export function deletePackById(packId: PackId) {
  return cancelPackTransfer(packId, true)
}

async function resumeQueue() {
  // Pausing, cancelling or removing the guides in any open tab holds this back until the next start.
  await packManager.upgradeGuides().catch(() => {})
  packSnapshot.value.queuedPacks = readQueuedPacks()
  await drainQueue()
}

let draining = false
async function drainQueue() {
  if (draining || !isOnline.value) return
  draining = true
  try {
    for (const id of readQueuedPacks()) {
      if (!isOnline.value) break
      if (readQueuedPacks().includes(id)) await startPackTransfer(id, true)
    }
  } finally {
    draining = false
  }
}

let initialized = false

export function initAppState(): void {
  if (initialized) return
  initialized = true

  if (consumeFullOomSentinel()) {
    fullOomTripped.value = true
    fullOomNotice.value = true
    if (activeLocalModel.value === 'full') {
      setActiveLocalModel('small')
    }
  }

  applyThemeToDom()

  if (typeof window !== 'undefined') {
    if (typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      const onThemeChange = (e: MediaQueryListEvent) => {
        systemDark.value = e.matches
        if (themePref.value === 'system') applyThemeToDom()
      }
      mq.addEventListener?.('change', onThemeChange)
    }

    window.addEventListener('hashchange', () => {
      activeRoute.value = initialRouteFromHash()
    })

    // A normal reload or close during a Full run is not a crash. A crashed tab never fires this.
    window.addEventListener('pagehide', () => clearFullOomSentinel())

    window.addEventListener('online', () => {
      isOnline.value = true
      void resumeQueue()
    })
    window.addEventListener('offline', () => {
      isOnline.value = false
    })
  }

  packManager.onOtherTabChange(() => { void refreshPackSnapshot() })
  void refreshPackSnapshot(false).then(resumeQueue)
}
