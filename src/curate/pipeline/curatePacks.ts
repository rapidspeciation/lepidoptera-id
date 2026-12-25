/**
 * The optional Curate model packs. They use the same download engine, cache, file list and lock as the Field Mode
 * models, so a file that two packs need is stored once and stays while any installed pack needs it.
 */
import { reactive, ref } from 'vue'
import { createOfflineEngine, type ModelProgressCallback, type OfflineEngineOptions } from '../../lib/inference/offlineEngine'
import { partKey } from '../../lib/inference/offlineId'
import { modelPacks, PACKS_CACHE, PART_BYTES, PUBLIC_FILES, type FileRole, type PublicFile } from '../../lib/inference/publicModels'
import type { InstalledModelId } from '../../lib/inference/types'
import { CURATE_FILES, CURATE_PACK_FILES, type CurateFileName, type CuratePackId } from './curateCatalog'

export type { CurateFileName, CuratePackId }
export const CURATE_PACK_IDS = Object.keys(CURATE_PACK_FILES) as CuratePackId[]
export const DEFAULT_PACK_BASE = 'https://huggingface.co/fr4nzzch/lepidoptera-id-curate-packs/resolve/524a4ee0d9e893a024126e0823eb49b96d0b08ac/'
const BASE_KEY = 'lep-id:curate-pack-base'
const DETECTOR = 'wing_seg_s2.onnx'
const role = (name: CurateFileName) => `curate:${name}` as FileRole

/** Every pack also needs the shared runtime. Reading wings needs the Field Mode wing detector. */
const ROLES = Object.fromEntries(CURATE_PACK_IDS.map((id) => [
  id, [...(id === 'curate_attributes' ? ['detector'] : []), ...CURATE_PACK_FILES[id].map(role)],
])) as Record<CuratePackId, string[]>

const registered: PublicFile[] = (Object.keys(CURATE_FILES) as CurateFileName[]).map((name) => {
  const { bytes, sha256 } = CURATE_FILES[name]
  return { name, role: role(name), bytes, sha256, url: '', parts: [sha256] }
})
if (!modelPacks.has('curate_attributes')) {
  for (const id of CURATE_PACK_IDS) modelPacks.set(id, ROLES[id])
  PUBLIC_FILES.push(...registered)
}

/** Null when it is not a web address. A folder address always ends in a slash. */
export function normalizeBase(raw: string): string | null {
  const text = raw.trim() || DEFAULT_PACK_BASE
  try {
    const url = new URL(text.endsWith('/') ? text : `${text}/`, typeof location === 'undefined' ? 'http://localhost/' : location.href)
    return /^https?:$/.test(url.protocol) ? url.href : null
  } catch { return null }
}

export type CuratePackError = 'sourceMissing' | 'offline' | 'storage' | 'corrupt' | 'cancelled' | 'failed'
export interface CuratePackState {
  installed: boolean
  /** Bytes still to download, without files another pack already brought. */
  missing: number
  total: number
  progress: { done: number; total: number; phase: 'downloading' | 'verifying' | 'waiting' } | null
  error: CuratePackError | null
}

export function errorOf(err: unknown): CuratePackError {
  const e = err as { kind?: string; status?: number; name?: string; message?: string }
  const text = `${e?.kind ?? ''} ${e?.name ?? ''} ${e?.message ?? ''}`
  if (e?.kind === 'cancelled' || e?.name === 'AbortError') return 'cancelled'
  if (e?.name === 'QuotaExceededError' || /quota|storage/i.test(text)) return 'storage'
  if (/corrupt|mismatch/i.test(text)) return 'corrupt'
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline'
  return 'failed'
}

export function createCuratePackManager(opts: OfflineEngineOptions & { locks?: Pick<LockManager, 'request'> | null; storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> } = {}) {
  // Curate models only run on the WASM runtime, so the larger WebGPU files are never asked for.
  const engine = createOfflineEngine({ ...opts, hasWebGpu: false })
  const locks = opts.locks === undefined ? globalThis.navigator?.locks : opts.locks
  const storage = opts.storage ?? globalThis.localStorage
  const fetchImpl = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a))
  const app = opts.baseUrl ?? (typeof location === 'undefined' ? 'http://localhost/' : new URL(import.meta.env?.BASE_URL ?? './', location.href).href)
  const stored = () => { try { return storage?.getItem(BASE_KEY) ?? '' } catch { return '' } }
  /** What the person typed, empty for the default place. */
  const mirror = ref(stored())
  const base = () => (mirror.value && normalizeBase(mirror.value)) || new URL(DEFAULT_PACK_BASE, app).href
  const useBase = () => { for (const f of PUBLIC_FILES) if (f.role.startsWith('curate:')) f.url = base() + CURATE_FILES[f.name as CurateFileName].path }
  useBase()

  const states = reactive(Object.fromEntries(CURATE_PACK_IDS.map((id) => [id, { installed: false, missing: 0, total: 0, progress: null, error: null }])) as unknown as Record<CuratePackId, CuratePackState>)
  const active = new Map<CuratePackId, AbortController>()
  const kind = (id: CuratePackId) => id as unknown as InstalledModelId
  const locked = <T>(job: () => Promise<T>): Promise<T> =>
    (locks ? locks.request('lepidoptera-id-models', { mode: 'exclusive' }, job) as Promise<T> : job())

  const openCache = () => (opts.cacheStorage ?? globalThis.caches).open(PACKS_CACHE)

  async function recordPack(id: CuratePackId): Promise<void> {
    const now = await engine.readStored()
    if (!now) return
    const doc = { ...now, packs: { ...now.packs, [id]: ROLES[id] } }
    await (await openCache()).put(new URL('models/stored.json', app).href, new Response(JSON.stringify(doc), { headers: { 'content-type': 'application/json' } }))
  }

  async function refresh(): Promise<void> {
    await Promise.all(CURATE_PACK_IDS.map(async (id) => {
      try {
        const [installed, m] = await Promise.all([engine.isModelReady(kind(id)), engine.getMissingBytes(kind(id))])
        Object.assign(states[id], { installed, missing: m.missingBytes, total: m.totalPackBytes })
      } catch { /* storage is blocked: the pack simply shows as not installed */ }
    }))
  }

  /** Before the download starts, so a missing source is told apart from a broken connection. */
  async function sourceAnswers(id: CuratePackId): Promise<boolean> {
    const name = CURATE_PACK_FILES[id][0]
    const r = await fetchImpl(base() + CURATE_FILES[name].path, { headers: { range: 'bytes=0-0' }, cache: 'no-store', credentials: 'omit' })
    await r.body?.cancel().catch(() => {})
    // Some hosts answer every unknown address with their start page.
    return r.ok && !/text\/html/.test(r.headers.get('content-type') ?? '')
  }

  async function install(id: CuratePackId): Promise<boolean> {
    if (active.has(id)) return false
    const ctl = new AbortController()
    active.set(id, ctl)
    const s = states[id]
    s.error = null
    s.progress = { done: 0, total: s.missing || 1, phase: 'waiting' }
    const onProgress: ModelProgressCallback = (p) => { s.progress = { done: p.doneBytes, total: p.totalBytes, phase: p.phase } }
    try {
      if (!(await sourceAnswers(id))) { s.error = 'sourceMissing'; return false }
      await locked(async () => {
        useBase()
        if (ctl.signal.aborted) throw new DOMException('cancelled', 'AbortError')
        await engine.downloadModel(kind(id), onProgress, ctl.signal)
        // Field Mode counts this pack's files even when the workbench is not loaded.
        await recordPack(id)
      })
      return true
    } catch (err) {
      const error = ctl.signal.aborted ? 'cancelled' : errorOf(err)
      if (error !== 'cancelled') s.error = error
      if (error === 'cancelled') await locked(() => engine.cleanupUncommittedModel(id)).catch(() => {})
      return false
    } finally {
      active.delete(id)
      s.progress = null
      await refresh()
    }
  }

  /** A stored file, checked for size and version. Null when its pack is not installed. */
  async function readFile(name: CurateFileName | typeof DETECTOR): Promise<ArrayBuffer | null> {
    const entry = (await engine.readStored())?.files[name]
    const known = PUBLIC_FILES.find((f) => f.name === name)
    if (!entry || !known || entry.bytes !== known.bytes || (entry.sha256 && entry.sha256 !== known.sha256)) return null
    const cache = await openCache()
    const out = new Uint8Array(entry.bytes)
    for (let i = 0; i * PART_BYTES < entry.bytes; i++) {
      const hit = await cache.match(new URL(partKey(name, i, entry.slot), app).href)
      if (!hit) return null
      out.set(new Uint8Array(await hit.arrayBuffer()), i * PART_BYTES)
    }
    return out.buffer
  }
  async function readJson<T>(name: CurateFileName): Promise<T | null> {
    const b = await readFile(name)
    return b ? JSON.parse(new TextDecoder().decode(b)) as T : null
  }

  return {
    states, mirror, refresh, install, readFile, readJson, base,
    cancel: (id: CuratePackId) => active.get(id)?.abort(),
    async remove(id: CuratePackId): Promise<void> {
      await locked(() => engine.removeModel(id))
      await refresh()
    },
    /** False when the text is not a web address. An empty text goes back to the default place. */
    setMirror(raw: string): boolean {
      const text = raw.trim()
      if (text && !normalizeBase(text)) return false
      mirror.value = text
      try { text ? storage?.setItem(BASE_KEY, text) : storage?.removeItem(BASE_KEY) } catch { /* kept for this visit */ }
      if (!active.size) useBase()
      for (const s of Object.values(states)) if (s.error === 'sourceMissing') s.error = null
      return true
    },
    licenseUrl: (id: CuratePackId) => `${base()}${id}/LICENSE_AND_ATTRIBUTION.md`,
  }
}
export type CuratePackManager = ReturnType<typeof createCuratePackManager>
