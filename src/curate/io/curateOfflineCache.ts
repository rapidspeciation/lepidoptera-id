/**
 * Keeps the Curate Workbench usable offline without adding a byte to Field Mode's install. The set in
 * `curate/manifest.json` is downloaded into the protected pack cache on use, every file is checked against its
 * SHA-256, and `curate/installed-manifest.json` is written last, so a half-finished update never replaces a working set.
 */
import { PACKS_CACHE } from '../../lib/inference/publicModels'
import { sha256Hex } from '../../lib/inference/sha256'

export interface CurateManifest {
  schema: string
  manifestHash: string
  files: { path: string; url: string; sha256: string; bytes: number }[]
}
interface InstalledManifest extends CurateManifest {
  /** Files of the version that was still running during the last update. */
  previous?: string[]
}

export type CurateOfflineState = 'ready' | 'updated' | 'offline' | 'unavailable'
export const INSTALLED_PATH = 'curate/installed-manifest.json'

const MIME: Record<string, string> = { js: 'text/javascript', css: 'text/css', json: 'application/json' }

const POLICIES = ['cross-origin-embedder-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy']

export function createCurateOfflineCache(opts: {
  baseUrl?: string
  cacheStorage?: CacheStorage
  fetchImpl?: typeof fetch
  /** Address of the workbench code running now. */
  runningUrl?: string
} = {}) {
  const base = opts.baseUrl ?? new URL(import.meta.env?.BASE_URL ?? './', location.href).href
  const at = (rel: string) => new URL(rel, base).href
  const fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a))
  const open = () => (opts.cacheStorage ?? globalThis.caches).open(PACKS_CACHE)

  async function installed(): Promise<InstalledManifest | null> {
    const hit = await (await open()).match(at(INSTALLED_PATH))
    if (!hit) return null
    try {
      const parsed = (await hit.json()) as InstalledManifest | null
      return parsed && Array.isArray(parsed.files) ? parsed : null
    } catch {
      return null
    }
  }

  async function sync(): Promise<CurateOfflineState> {
    const cache = await open()
    const current = await installed()
    let next: CurateManifest
    try {
      const res = await fetchImpl(at('curate/manifest.json'), { cache: 'no-store' })
      // A development server, or a host that answers unknown paths with the app page, has no manifest.
      if (!res.ok || !res.headers.get('content-type')?.includes('json')) return current ? 'ready' : 'unavailable'
      next = (await res.json()) as CurateManifest
    } catch {
      return current ? 'ready' : 'offline'
    }

    const oldUrls = new Set((current?.files ?? []).map((f) => f.url))
    let changed = current?.manifestHash !== next.manifestHash
    for (const f of next.files) {
      if (oldUrls.has(f.url) && (await cache.match(at(f.url)))) continue
      const res = await fetchImpl(at(f.url), { cache: 'no-cache' })
      if (!res.ok) throw new Error(`${f.path}: HTTP ${res.status}`)
      const data = await res.arrayBuffer()
      if (data.byteLength !== f.bytes || (await sha256Hex(data)) !== f.sha256) throw new Error(`${f.path}: checksum mismatch`)
      const headers = new Headers({ 'content-type': MIME[f.path.split('.').pop()!] ?? 'application/octet-stream' })
      // A page with cross-origin isolation refuses a worker script that comes without the same policy.
      for (const h of POLICIES) if (res.headers.has(h)) headers.set(h, res.headers.get(h)!)
      await cache.put(at(f.url), new Response(data, { status: 200, headers }))
      changed = true
    }

    // While an old app shell is still running it needs its own chunks offline, so they go one update later.
    const running = opts.runningUrl
    const stale = [...oldUrls, ...(current?.previous ?? [])].filter((u) => !next.files.some((f) => f.url === u))
    const keep = Boolean(running && stale.some((u) => at(u) === running))
    if (changed || (!keep && stale.length)) {
      const record: InstalledManifest = { ...next, ...(keep ? { previous: stale } : {}) }
      await cache.put(at(INSTALLED_PATH), new Response(JSON.stringify(record), { status: 200, headers: { 'content-type': 'application/json' } }))
    }
    if (!keep) for (const u of stale) await cache.delete(at(u))
    return changed ? 'updated' : 'ready'
  }

  /** Reads a Curate table through the exact versioned address of the installed set. */
  async function readTable<T>(path: string): Promise<T | null> {
    const file = (await installed())?.files.find((f) => f.path === path)
    const hit = file && (await (await open()).match(at(file.url)))
    return hit ? ((await hit.json()) as T) : null
  }

  return { sync, installed, readTable }
}
