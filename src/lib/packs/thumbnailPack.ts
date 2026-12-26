/**
 * Reference thumbnail packs (Museum Wings 154 pre-cropped WebPs + curated iNat S3 Field Thumbnails)
 * stored in the protected Cache Storage bucket `lepidoptera-id-packs-v1`.
 *
 * CRITICAL INVARIANT (Opus R2):
 * Every external fetch uses `{ mode: 'cors', credentials: 'omit' }` and REJECTS `response.type === 'opaque'`
 * before calling `cache.put()` so opaque cross-origin padding bloat never enters Cache Storage.
 */
import { PACKS_CACHE } from '../inference/publicModels'
import { sha256Hex } from '../inference/sha256'
import { DownloadError, isQuotaError, retry } from './resumable'

export interface MuseumWingRecord {
  file: string
  path: string
  taxon: string
  view: 'dorsal' | 'ventral'
  width: number | null
  height: number | null
  bytes: number
  sha256: string
  credit: string
}

export interface MuseumWingsIndex {
  schema: string
  credit: string
  count: number
  totalBytes: number
  taxa: Record<string, MuseumWingRecord[]>
}

export interface FieldExemplarAsset {
  photoId: string
  ext: string
  smallUrl: string
  mediumUrl: string
  license: string
  licenseUrl: string
  attribution: string
  sourceUrl: string
  taxonUrl: string | null
  country: string | null
  countries: string[]
  estimatedBytes: number
}

export interface FieldExemplarsDoc {
  schema: string
  source: string
  counts: {
    taxa: number
    uniqueAssets: number
    skippedUnverified: number
    estimatedTotalBytes: number
  }
  assets: Record<string, FieldExemplarAsset>
  taxa: Record<string, { rank: string; countries: string[]; photoIds: string[] }>
}

export interface MediaPackProgress {
  doneCount: number
  totalCount: number
  doneBytes: number
  totalBytes: number
  waiting?: boolean
  /** Photos the source has removed for good; the rest of the pack is saved and usable. */
  skippedCount?: number
}

export interface CacheFetchOptions {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  externalCors?: boolean
  /** The reviewed file. Anything else that arrives is rejected before it is stored. */
  expected?: ExpectedImage
}

export interface ExpectedImage {
  bytes: number
  sha256: string
}

/** Set on every stored image that was compared with its reviewed hash. */
export const VERIFIED_HEADER = 'x-sha256'

const MIN_IMAGE_BYTES = 32

/** True when `url` is in `cache` as a non-opaque 200 response matching its expected SHA-256/bytes (or valid image header). */
export async function isCachedImageValid(cache: Cache, url: string, expected?: ExpectedImage): Promise<boolean> {
  const hit = await cache.match(url)
  if (hit?.status !== 200) return false
  if (expected ? hit.headers.get(VERIFIED_HEADER) === expected.sha256 : Number(hit.headers.get('x-bytes')) >= MIN_IMAGE_BYTES) return true
  const buf = await hit.arrayBuffer().catch(() => null)
  return Boolean(buf && (expected ? buf.byteLength === expected.bytes && (await sha256Hex(buf)) === expected.sha256 : completeImageType(new Uint8Array(buf))))
}

export async function savedValidUrls<T>(cache: Cache, items: T[], urlOf: (x: T) => string, exp?: (x: T) => ExpectedImage): Promise<Set<string>> {
  const present = new Set((await cache.keys()).map((r) => r.url))
  const out = new Set<string>()
  await Promise.all(items.map(async (x) => { const u = urlOf(x); if (present.has(u) && await isCachedImageValid(cache, u, exp?.(x))) out.add(u) }))
  return out
}

/** MIME type of a complete image file, from its own first and last bytes; null when damaged or not an image. */
export function completeImageType(bytes: Uint8Array): string | null {
  if (bytes.length < MIN_IMAGE_BYTES) return null
  const text = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to))
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') {
    const declared = new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true) + 8
    return bytes.length >= declared ? 'image/webp' : null
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    // Some cameras add a few bytes after the end marker.
    for (let i = bytes.length - 2; i >= Math.max(3, bytes.length - 1024); i--) {
      if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) return 'image/jpeg'
    }
    return null
  }
  if (text(0, 8) === '\x89PNG\r\n\x1a\n') return text(bytes.length - 8, bytes.length - 4) === 'IEND' ? 'image/png' : null
  if (/^GIF8[79]a$/.test(text(0, 6))) return bytes[bytes.length - 1] === 0x3b ? 'image/gif' : null
  return null
}

/**
 * Fetch a single image URL and store a fresh verified non-opaque 200 Response in Cache Storage.
 * Strictly rejects `response.type === 'opaque'` before `cache.put()`.
 */
export async function fetchAndCacheNonOpaque(
  cache: Cache,
  url: string,
  opts: CacheFetchOptions = {},
): Promise<number> {
  const fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a))
  const init: RequestInit = opts.externalCors
    ? { mode: 'cors', credentials: 'omit', cache: 'no-store', signal: opts.signal }
    : { credentials: 'same-origin', cache: 'no-cache', signal: opts.signal }

  try {
    try {
      return await cacheImage(cache, url, await fetchImpl(url, init), opts.expected)
    } catch (error) {
      if (!(opts.expected && error instanceof DownloadError && error.kind === 'corrupt')) throw error
      // The browser's own HTTP cache can hold the damaged copy: ask the server itself once.
      return await cacheImage(cache, url, await fetchImpl(url, { ...init, cache: 'reload' }), opts.expected)
    }
  } catch (error) {
    if (opts.signal?.aborted || (error as Error)?.name === 'AbortError') throw new DownloadError('cancelled')
    if (isQuotaError(error)) throw new DownloadError('refused', 'Storage quota exceeded')
    if (error instanceof DownloadError) throw error
    throw new DownloadError('network', String(error))
  }
}

async function cacheImage(cache: Cache, url: string, res: Response, expected?: ExpectedImage): Promise<number> {
  if (res.type === 'opaque') {
    throw new DownloadError('refused', `Opaque cross-origin response rejected for ${url}`)
  }
  if (res.status !== 200) {
    if (res.status >= 500 || res.status === 429) throw new DownloadError('server', `HTTP ${res.status}`)
    throw new DownloadError('refused', `HTTP ${res.status}`)
  }
  const buf = await res.arrayBuffer()
  const stated = res.headers.get('content-type')
  if (stated && !/^(?:image\/|(?:application|binary)\/octet-stream)/i.test(stated)) {
    throw new DownloadError('corrupt', `Not an image: ${stated}`)
  }
  const contentType = completeImageType(new Uint8Array(buf))
  if (!contentType) throw new DownloadError('corrupt', 'Damaged or incomplete image')
  if (expected && (buf.byteLength !== expected.bytes || (await sha256Hex(buf)) !== expected.sha256)) {
    throw new DownloadError('corrupt', `Not the reviewed file: ${url}`)
  }
  const image = new Response(buf, {
    status: 200,
    headers: {
      'content-type': contentType,
      'x-bytes': String(buf.byteLength),
      ...(expected ? { [VERIFIED_HEADER]: expected.sha256 } : {}),
    },
  })
  try {
    await cache.put(url, image)
  } catch (error) {
    // A storage failure cannot be repaired by endlessly refetching the same image.
    if (isQuotaError(error)) throw error
    throw new DownloadError('refused', String(error))
  }
  return buf.byteLength
}

const documents = new WeakMap<typeof fetch, Map<string, Promise<unknown>>>()

export function mediaMetadata(baseUrl: string, fetchImpl = globalThis.fetch) {
  const memo = documents.get(fetchImpl) ?? new Map<string, Promise<unknown>>()
  documents.set(fetchImpl, memo)
  function load<T>(path: string): Promise<T> {
    const url = new URL(path, baseUrl).href
    if (!memo.has(url)) {
      memo.set(url, fetchImpl(url, { credentials: 'same-origin' }).then((res) => {
        if (!res.ok) throw new DownloadError('server', path + ' HTTP ' + res.status)
        return res.json()
      }).catch((err) => {
        memo.delete(url)
        throw err instanceof DownloadError ? err : new DownloadError('network', String(err))
      }))
    }
    return memo.get(url) as Promise<T>
  }
  return {
    loadMuseumIndex: () => load<MuseumWingsIndex>('data/museum_wings/index.json'),
    loadFieldExemplars: () => load<FieldExemplarsDoc>('data/field_exemplars.json'),
  }
}

export function createThumbnailPackManager(opts: {
  baseUrl?: string
  cacheStorage?: CacheStorage
  fetchImpl?: typeof fetch
} = {}) {
  const baseUrl =
    opts.baseUrl ??
    (typeof location !== 'undefined'
      ? new URL((import.meta.env?.BASE_URL ?? './'), location.href).href
      : 'http://localhost/')
  const at = (rel: string) => new URL(rel.replace(/^\/+/, ''), baseUrl).href
  const openPacks = () => (opts.cacheStorage ?? globalThis.caches).open(PACKS_CACHE)
  const fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a))

  const { loadMuseumIndex, loadFieldExemplars } = mediaMetadata(baseUrl, opts.fetchImpl)
  const museumAll = (idx: MuseumWingsIndex) => Object.values(idx.taxa).flat()

  async function countValid<T>(items: T[], urlOf: (x: T) => string, bytesOf: (x: T) => number, exp?: (x: T) => ExpectedImage) {
    const saved = await savedValidUrls(await openPacks(), items, urlOf, exp)
    return { cached: saved.size, cachedBytes: items.reduce((s, x) => s + (saved.has(urlOf(x)) ? bytesOf(x) : 0), 0), total: items.length }
  }

  async function museumStatus() {
    const idx = await loadMuseumIndex()
    return Object.assign(await countValid(museumAll(idx), (r) => at(r.path), (r) => r.bytes, (r) => r), { totalBytes: idx.totalBytes })
  }

  async function fieldStatus() {
    const doc = await loadFieldExemplars()
    return Object.assign(await countValid(Object.values(doc.assets), (a) => a.smallUrl, (a) => a.estimatedBytes), { estimatedBytes: doc.counts.estimatedTotalBytes })
  }

  async function downloadMuseumPack(
    onProgress: (p: MediaPackProgress) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const idx = await loadMuseumIndex()
    const cache = await openPacks()
    const allRecords = museumAll(idx)
    const totalCount = allRecords.length
    const totalBytes = idx.totalBytes
    let doneCount = 0
    let doneBytes = 0
    const report = (waiting?: boolean) => onProgress({ doneCount, totalCount, doneBytes, totalBytes, waiting })

    for (const rec of allRecords) {
      if (signal?.aborted) throw new DownloadError('cancelled')
      const url = at(rec.path)
      if (await isCachedImageValid(cache, url, rec)) {
        doneCount++
        doneBytes += rec.bytes
        report()
        continue
      }
      await cache.delete(url)
      await retry(
        async () => {
          doneBytes += await fetchAndCacheNonOpaque(cache, url, { fetchImpl, signal, externalCors: false, expected: rec })
          doneCount++
          report()
        },
        report,
        signal,
      )
    }
  }

  const dropUrls = async (urls: string[]) => {
    const cache = await openPacks()
    await Promise.all(urls.map((u) => cache.delete(u)))
  }

  async function removeMuseumPack(): Promise<void> {
    await dropUrls(museumAll(await loadMuseumIndex()).map((r) => at(r.path)))
  }

  async function downloadFieldPack(
    onProgress: (p: MediaPackProgress) => void,
    signal?: AbortSignal,
  ): Promise<{ downloaded: number; failed: number; skippedCount: number }> {
    const doc = await loadFieldExemplars()
    const cache = await openPacks()
    const assets = Object.values(doc.assets)
    const totalCount = assets.length
    const totalBytes = doc.counts.estimatedTotalBytes
    let doneCount = 0
    let doneBytes = 0
    let failed = 0
    let skippedCount = 0
    let cursor = 0
    const group = new AbortController()
    const stop = () => group.abort()
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) stop()

    const report = (waiting?: boolean) => onProgress({ doneCount, totalCount, doneBytes, totalBytes, waiting, skippedCount })

    const worker = async () => {
      while (cursor < assets.length) {
        if (group.signal.aborted) throw new DownloadError('cancelled')
        const a = assets[cursor++]
        if (await isCachedImageValid(cache, a.smallUrl)) {
          doneCount++
          doneBytes += a.estimatedBytes
          report()
          continue
        }
        await cache.delete(a.smallUrl)
        try {
          doneBytes += await retry(
            () => fetchAndCacheNonOpaque(cache, a.smallUrl, { fetchImpl, signal: group.signal, externalCors: true }),
            report,
            group.signal,
          )
        } catch (err) {
          if (isQuotaError(err) || (err instanceof DownloadError && err.kind === 'cancelled')) throw err
          if (err instanceof DownloadError && /^HTTP (403|404|410)$/.test(err.message)) skippedCount++
          else failed++
        }
        doneCount++
        report()
      }
    }

    // Moderate concurrency (4) for fast S3 downloads without starving mobile connections
    const workers = Array.from({ length: 4 }, worker)
    try {
      await Promise.all(workers)
    } finally {
      stop()
      signal?.removeEventListener('abort', stop)
      await Promise.allSettled(workers)
    }
    return { downloaded: doneCount - failed - skippedCount, failed, skippedCount }
  }

  async function removeFieldPack(): Promise<void> {
    await dropUrls(Object.values((await loadFieldExemplars()).assets).map((a) => a.smallUrl))
  }

  return {
    loadMuseumIndex,
    loadFieldExemplars,
    museumStatus,
    fieldStatus,
    downloadMuseumPack,
    removeMuseumPack,
    downloadFieldPack,
    removeFieldPack,
  }
}
