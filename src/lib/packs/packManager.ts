/**
 * Unified Offline Pack Manager coordinating:
 * - Local AI Models (Fast / Full + Immature, dynamic missing bytes incl. ORT runtime & WebGPU)
 * - Museum Wings (154 sanitized wing-only WebPs)
 * - Field Thumbnails (curated verified iNat S3 small.jpg with credits)
 * - Confirmar Field Guides (one bilingual pack of language-neutral step panels and previews)
 * - Storage quota estimate, persistence request on first download, pause/resume/cancel/delete,
 *   and queued-while-offline handling (never marks a queued pack ready!).
 */
import { createOfflineEngine, type ModelProgressCallback } from '../inference/offlineEngine'
import type { InstalledModelId } from '../inference/types'
import { createGuidePackManager, type GuidePackStatus } from './guidePack'
import { DownloadError } from './resumable'
import { createThumbnailPackManager, type MediaPackProgress } from './thumbnailPack'

export type PackId = 'model_small' | 'model_full' | 'museum_wings' | 'field_thumbs' | 'guides'

export type PersistenceState = 'protected' | 'may_clear' | 'unknown'

export interface StorageSummary {
  usageBytes: number | null
  quotaBytes: number | null
  remainingBytes: number | null
  persistence: PersistenceState
}

export interface PackReadinessSnapshot {
  mediaKnown: boolean
  shellReady: boolean
  models: Record<InstalledModelId, boolean>
  museum: { cached: number; cachedBytes?: number; total: number; totalBytes: number }
  field: { cached: number; cachedBytes?: number; total: number; estimatedBytes: number }
  /** `cached` and `total` count guides; the bytes also cover images of partly saved guides. */
  guides: GuidePackStatus
  queuedPacks: PackId[]
}

export const mediaDefaults = {
  mediaKnown: false,
  museum: { cached: 0, total: 154, totalBytes: 1_350_000 },
  field: { cached: 0, total: 578, estimatedBytes: 16_556_730 },
  guides: { cached: 0, total: 91, totalBytes: 6_298_884 } as GuidePackStatus,
}

const PACK_IDS: readonly PackId[] = ['model_small', 'model_full', 'museum_wings', 'field_thumbs', 'guides']

const QUEUED_PACKS_KEY = 'lep-id:queued-packs'

/** Tells the other open tabs that saved files changed. The storage key serves browsers without channels. */
export const PACKS_CHANNEL = 'lepidoptera-id-packs'
export const PACKS_CHANGED_KEY = 'lep-id:packs-changed'

/**
 * "<generation> held" after someone paused, cancelled or removed the guides, "<generation> open" once they
 * ask for them again. It lives beside the queue so every open tab reads both, in the order they were written.
 */
export const GUIDES_HOLD_KEY = 'lep-id:guides-hold'

function readGuidesHold(): string {
  try {
    return localStorage.getItem(GUIDES_HOLD_KEY) ?? ''
  } catch {
    return ''
  }
}

function writeGuidesHold(state: 'held' | 'open'): void {
  try {
    localStorage.setItem(GUIDES_HOLD_KEY, `${(parseInt(readGuidesHold(), 10) || 0) + 1} ${state}`)
  } catch {
    /* without storage there is no queue either, so nothing starts by itself */
  }
}

export function readQueuedPacks(): PackId[] {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(QUEUED_PACKS_KEY) : null
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    // Older versions queued one guides pack per language.
    const ids = arr.map((x) => (x === 'guides_en' || x === 'guides_es' ? 'guides' : x))
    return [...new Set(ids)].filter((x): x is PackId => PACK_IDS.includes(x))
  } catch {
    return []
  }
}

export function writeQueuedPacks(list: PackId[]): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(QUEUED_PACKS_KEY, JSON.stringify([...new Set(list)]))
    }
  } catch {
    /* ignore */
  }
}

export async function getStorageSummary(): Promise<StorageSummary> {
  let usageBytes: number | null = null
  let quotaBytes: number | null = null
  let remainingBytes: number | null = null
  let persistence: PersistenceState = 'unknown'

  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      const est = await navigator.storage.estimate()
      if (typeof est.usage === 'number') usageBytes = est.usage
      if (typeof est.quota === 'number') quotaBytes = est.quota
      if (usageBytes !== null && quotaBytes !== null) {
        remainingBytes = Math.max(0, quotaBytes - usageBytes)
      }
    }
    if (typeof navigator !== 'undefined' && navigator.storage?.persisted) {
      const persisted = await navigator.storage.persisted()
      persistence = persisted ? 'protected' : 'may_clear'
    }
  } catch {
    /* storage API unavailable */
  }
  return { usageBytes, quotaBytes, remainingBytes, persistence }
}

export async function requestStoragePersistence(): Promise<PersistenceState> {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      const granted = await navigator.storage.persist()
      return granted ? 'protected' : 'may_clear'
    }
  } catch {
    /* ignore */
  }
  return 'unknown'
}

/**
 * Check whether estimated free storage covers `requiredBytes` (including a 10% temporary safety margin).
 * Returns `{ ok: true, shortfallBytes: 0 }` when storage estimate is unavailable so downloads aren't blocked.
 */
export function checkSpaceForBytes(
  summary: StorageSummary,
  requiredBytes: number,
  marginFactor = 1.1,
): { ok: boolean; shortfallBytes: number } {
  if (summary.remainingBytes === null) return { ok: true, shortfallBytes: 0 }
  const needed = Math.ceil(requiredBytes * marginFactor)
  if (summary.remainingBytes >= needed) return { ok: true, shortfallBytes: 0 }
  return { ok: false, shortfallBytes: needed - summary.remainingBytes }
}

export function isDesktopRecommendedForFull(): boolean {
  if (typeof navigator === 'undefined') return false
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  if (typeof mem === 'number' && mem < 8) return true
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (window.matchMedia('(pointer: coarse)').matches) return true
  }
  return false
}

export function createPackManager(opts: {
  baseUrl?: string
  cacheStorage?: CacheStorage
  fetchImpl?: typeof fetch
  hasWebGpu?: boolean
  /** Defaults to `navigator.locks`; `null` means the browser has no Web Locks. */
  locks?: Pick<LockManager, 'request'> | null
} = {}) {
  const locks = opts.locks === undefined ? globalThis.navigator?.locks : opts.locks
  const engine = createOfflineEngine(opts)
  const thumbs = createThumbnailPackManager(opts)
  const guides = createGuidePackManager(opts)
  const activeControllers = new Map<PackId, AbortController>()
  const activePromises = new Map<PackId, Promise<void>>()
  const queueTails = new Map<PackId | 'models', Promise<void>>()
  const self = `${Date.now()}-${Math.random()}`
  let revision: string | undefined
  /** A hold from before this tab opened no longer counts: the automatic upgrade returns on the next start. */
  const holdAtStart = readGuidesHold()

  /** Whether the guides may not download by themselves in this tab. An explicit request always may. */
  function guidesHeld(): boolean {
    const hold = readGuidesHold()
    return hold !== holdAtStart && hold.endsWith('held')
  }

  function releaseGuides(): void {
    writeGuidesHold('open')
  }

  async function queryActiveSwMeta(): Promise<{ cacheName: string; criticalAssets: string[] } | null> {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null
    const ctrl = navigator.serviceWorker.controller
    if (!ctrl || typeof MessageChannel === 'undefined') return null
    return new Promise((resolve) => {
      const ch = new MessageChannel()
      const timer = setTimeout(() => {
        ch.port1.close()
        resolve(null)
      }, 800)
      ch.port1.onmessage = (ev: MessageEvent) => {
        clearTimeout(timer)
        ch.port1.close()
        const d = ev.data as { cacheName?: unknown; criticalAssets?: unknown } | null
        if (d && typeof d.cacheName === 'string' && Array.isArray(d.criticalAssets)) {
          resolve({
            cacheName: d.cacheName,
            criticalAssets: d.criticalAssets.filter((x): x is string => typeof x === 'string'),
          })
        } else {
          resolve(null)
        }
      }
      try {
        ctrl.postMessage({ type: 'GET_SHELL_META' }, [ch.port2])
      } catch {
        clearTimeout(timer)
        ch.port1.close()
        resolve(null)
      }
    })
  }

  async function isShellReady(): Promise<boolean> {
    try {
      const cachesApi = opts.cacheStorage ?? globalThis.caches
      if (!cachesApi) return false

      const controller = typeof navigator !== 'undefined' && navigator.serviceWorker?.controller
      const swMeta = controller ? await queryActiveSwMeta() : null
      if ((controller || !opts.cacheStorage) && !swMeta) return false
      const keys = await cachesApi.keys()
      const shellKey = swMeta?.cacheName ?? keys.find((k) => k.startsWith('lepidoptera-id-shell-'))
      if (!shellKey?.startsWith('lepidoptera-id-shell-') || !keys.includes(shellKey)) return false

      const cache = await cachesApi.open(shellKey)
      const hitIndex = (await cache.match('./index.html')) || (await cache.match('./'))
      if (hitIndex?.status !== 200) return false

      // Check every critical asset (index.html, JS/CSS entry & worker chunk) recorded for this build
      let criticalList = swMeta?.criticalAssets ?? null
      if (!criticalList) {
        const metaRes = await cache.match('./__shell_meta.json')
        if (metaRes) {
          const parsed = (await metaRes.json()) as { criticalAssets?: unknown }
          if (Array.isArray(parsed.criticalAssets)) {
            criticalList = parsed.criticalAssets.filter((x): x is string => typeof x === 'string')
          }
        }
      }

      if (!criticalList?.length) return false
      for (const asset of criticalList) {
        if ((await cache.match(asset))?.status !== 200) return false
      }
      if (controller && controller !== navigator.serviceWorker.controller) return false
      revision = shellKey
      return true
    } catch {
      return false
    }
  }

  let inventoryRun = 0
  let inventory = mediaDefaults
  let inventoryKey: string | null = null
  async function snapshot(includeMedia = true): Promise<PackReadinessSnapshot> {
    const run = includeMedia ? ++inventoryRun : inventoryRun
    const [shellReady, models] = await Promise.all([isShellReady(), engine.readyMap().catch(() => ({ small: false, full: false }))])
    const key = shellReady && revision ? 'lep-id:inventory:' + revision : null
    if (key && inventoryKey !== key) {
      inventoryKey = key
      inventory = mediaDefaults
      try {
        const data = JSON.parse(localStorage.getItem(key) || 'null')
        if (data?.museum && data.field && data.guides) inventory = data
      } catch { /* optional storage */ }
    }
    if (includeMedia) {
      const [museum, field, guidesStatus] = await Promise.all([
        thumbs.museumStatus().catch(() => null),
        thumbs.fieldStatus().catch(() => null),
        guides.status().catch(() => null),
      ])
      if (run === inventoryRun) {
        inventory = {
          mediaKnown: Boolean(museum && field && guidesStatus),
          museum: museum ?? mediaDefaults.museum,
          field: field ?? mediaDefaults.field,
          guides: guidesStatus ?? mediaDefaults.guides,
        }
        if (key && inventory.mediaKnown) {
          try { localStorage.setItem(key, JSON.stringify(inventory)) } catch { /* optional */ }
        }
      }
    }
    return { ...inventory, shellReady, models, queuedPacks: readQueuedPacks() }
  }

  function queuePackWhileOffline(packId: PackId): void {
    const cur = readQueuedPacks()
    if (!cur.includes(packId)) writeQueuedPacks([...cur, packId])
  }

  function dequeuePack(packId: PackId): void {
    writeQueuedPacks(readQueuedPacks().filter((p) => p !== packId))
  }

  function pausePack(id: PackId): void {
    // Before the queue changes, so no tab sees the entry gone without the hold.
    if (id === 'guides') writeGuidesHold('held')
    dequeuePack(id)
    activeControllers.get(id)?.abort()
  }

  // Install a new tail synchronously. Cleanup and restarts both wait for all prior writes.
  // Both models share one queue: they share the detector, the ORT runtime and stored.json.
  // Other tabs share those files too, so each model or guides task also holds one origin-wide lock from
  // its first read to its last write.
  function serialize(id: PackId, task: () => Promise<void>, lock = true): Promise<void> {
    const queue = id === 'model_small' || id === 'model_full' ? 'models' : id
    const run = lock && locks && (queue === 'models' || queue === 'guides')
      ? async () => { await locks.request(`lepidoptera-id-${queue}`, { mode: 'exclusive' }, task) }
      : task
    const next = Promise.resolve(queueTails.get(queue)).catch(() => {}).then(run).finally(() => {
      if (activePromises.get(id) === next) activePromises.delete(id)
      if (queueTails.get(queue) === next) queueTails.delete(queue)
    })
    activePromises.set(id, next)
    queueTails.set(queue, next)
    return next
  }

  function cancelPack(id: PackId): Promise<void> {
    pausePack(id)
    return serialize(id, async () => {
      if (id === 'model_small') await engine.cleanupUncommittedModel('small')
      if (id === 'model_full') await engine.cleanupUncommittedModel('full')
      // Cancelling guides only waits for this tab's own writes, never for another tab's download.
    }, id !== 'guides')
  }

  function announceChange(): void {
    try {
      if (typeof BroadcastChannel === 'function') {
        const channel = new BroadcastChannel(PACKS_CHANNEL)
        channel.postMessage(self)
        channel.close()
      } else {
        localStorage.setItem(PACKS_CHANGED_KEY, `${self} ${Date.now()}`)
      }
    } catch { /* the other tabs refresh when their view opens */ }
  }

  /** Calls back when another tab saved or deleted pack files. Returns the unsubscribe function. */
  function onOtherTabChange(changed: () => void): () => void {
    if (typeof BroadcastChannel === 'function') {
      const channel = new BroadcastChannel(PACKS_CHANNEL)
      channel.onmessage = (event: MessageEvent) => { if (event.data !== self) changed() }
      return () => channel.close()
    }
    if (typeof window === 'undefined') return () => {}
    const onStorage = (event: StorageEvent) => { if (event.key === PACKS_CHANGED_KEY) changed() }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }

  /**
   * Someone who saved the guides with an older version keeps those files until this version's pack is
   * complete. Until then the pack waits in the queue, so it downloads by itself once there is a connection.
   */
  async function upgradeGuides(): Promise<void> {
    if (guidesHeld()) return
    const hold = readGuidesHold()
    const state = await guides.upgradeState()
    if (state === 'incomplete') {
      await serialize('guides', async () => {
        // Someone may have cancelled, or another tab may have finished the pack, since the first look.
        if (readGuidesHold() !== hold || (await guides.upgradeState()) !== 'incomplete') return
        if (readGuidesHold() === hold) queuePackWhileOffline('guides')
      })
    }
    if (state === 'complete') {
      await serialize('guides', () => guides.pruneSuperseded())
      announceChange()
    }
  }

  function download<T>(id: PackId, progress: (p: T) => void,
    run: (report: (p: T) => void, signal: AbortSignal) => Promise<unknown>, automatic = false): Promise<void> {
    activeControllers.get(id)?.abort()
    const ctl = new AbortController()
    activeControllers.set(id, ctl)
    const current = () => activeControllers.get(id) === ctl && !ctl.signal.aborted
    return serialize(id, async () => {
      try {
        if (!current()) throw new DownloadError('cancelled')
        await requestStoragePersistence()
        if (!current()) throw new DownloadError('cancelled')
        // While this waited for the lock, another tab may have cancelled or removed the guides.
        if (automatic && id === 'guides' && guidesHeld()) throw new DownloadError('cancelled')
        await run((p) => { if (current()) progress(p) }, ctl.signal)
        if (!current()) throw new DownloadError('cancelled')
        dequeuePack(id)
      } catch (err) {
        if (!current()) throw new DownloadError('cancelled')
        throw err
      } finally {
        if (activeControllers.get(id) === ctl) activeControllers.delete(id)
        announceChange()
      }
    })
  }

  async function startModelDownload(kind: InstalledModelId, progress: ModelProgressCallback): Promise<void> {
    const other = kind === 'small' ? 'model_full' : 'model_small'
    if (activePromises.has(other)) throw new DownloadError('refused', 'another-model-download-active')
    return download(kind === 'small' ? 'model_small' : 'model_full', progress,
      (report, signal) => engine.downloadModel(kind, report, signal))
  }

  function startMediaDownload(
    id: 'museum_wings' | 'field_thumbs' | 'guides',
    progress: (p: MediaPackProgress) => void,
    automatic = false,
  ): Promise<void> {
    return download(id, progress, async (report, signal) => {
      if (id === 'museum_wings') return thumbs.downloadMuseumPack(report, signal)
      if (id === 'field_thumbs') {
        const result = await thumbs.downloadFieldPack(report, signal)
        if (result.failed) throw new DownloadError('refused', 'Incomplete field pack')
        return
      }
      return guides.downloadGuides(report, signal)
    }, automatic)
  }

  function removePack(id: PackId): Promise<void> {
    pausePack(id)
    return serialize(id, async () => {
      if (id === 'model_small' || id === 'model_full') {
        const kind = id === 'model_small' ? 'small' : 'full'
        await engine.cleanupUncommittedModel(kind)
        await engine.removeModel(kind)
      } else if (id === 'museum_wings') await thumbs.removeMuseumPack()
      else if (id === 'field_thumbs') await thumbs.removeFieldPack()
      else await guides.removeGuides()
    }).finally(announceChange)
  }

  return {
    engine,
    thumbs,
    guides,
    isShellReady,
    snapshot,
    getStorageSummary,
    requestStoragePersistence,
    checkSpaceForBytes,
    queuePackWhileOffline,
    dequeuePack,
    pausePack,
    cancelPack,
    upgradeGuides,
    guidesHeld,
    releaseGuides,
    onOtherTabChange,
    startModelDownload,
    startMediaDownload,
    removePack,
  }
}
