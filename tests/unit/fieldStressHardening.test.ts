import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCurateOfflineCache, INSTALLED_PATH } from '../../src/curate/io/curateOfflineCache'
import { createOfflineEngine } from '../../src/lib/inference/offlineEngine'
import { PACKS_CACHE } from '../../src/lib/inference/publicModels'
import { sha256Hex } from '../../src/lib/inference/sha256'
import { createThumbnailPackManager, VERIFIED_HEADER } from '../../src/lib/packs/thumbnailPack'
import { getHistoryStore, resetHistoryStoreCache, type HistoryEntry } from '../../src/lib/storage/historyStore'

function makeFakeCacheStorage() {
  const buckets = new Map<string, Map<string, Response>>()
  const open = async (name: string): Promise<Cache> => {
    let store = buckets.get(name)
    if (!store) {
      store = new Map()
      buckets.set(name, store)
    }
    return {
      match: async (req: RequestInfo | URL) => {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url
        return store!.get(key)?.clone()
      },
      put: async (req: RequestInfo | URL, res: Response) => {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url
        store!.set(key, res.clone())
      },
      delete: async (req: RequestInfo | URL) => {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url
        return store!.delete(key)
      },
      keys: async () => [...store!.keys()].map((url) => ({ url }) as Request),
    } as unknown as Cache
  }
  return {
    open,
    keys: async () => [...buckets.keys()],
    delete: async (name: string) => buckets.delete(name),
    has: async (name: string) => buckets.has(name),
    match: async () => undefined,
  } as unknown as CacheStorage
}

/** Minimal valid RIFF/WEBP bytes (>= 32 bytes) with exact declared RIFF payload size. */
function makeValidWebpBytes(tag = 1): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(40))
  buf.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  new DataView(buf.buffer).setUint32(4, buf.length - 8, true)
  buf.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
  buf.set([0x56, 0x50, 0x38, 0x4c], 12) // VP8L
  buf[39] = tag
  return buf
}

afterEach(() => {
  resetHistoryStoreCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('field low-memory & robustness hardening', () => {
  it('detects and repairs an untagged corrupted cached museum wing instead of reporting ready', async () => {
    const validBytes = makeValidWebpBytes(7)
    const validSha = await sha256Hex(validBytes)
    const indexDoc = {
      schema: 'museum-wings-v1',
      credit: 'Synthetic test',
      count: 1,
      totalBytes: validBytes.length,
      taxa: {
        'Ithomia agnosia': [
          {
            file: 'ithomia_agnosia_dorsal.webp',
            path: 'data/museum_wings/ithomia_agnosia_dorsal.webp',
            taxon: 'Ithomia agnosia',
            view: 'dorsal',
            width: 64,
            height: 64,
            bytes: validBytes.length,
            sha256: validSha,
            credit: 'Synthetic',
          },
        ],
      },
    }
    const baseUrl = 'https://app.example/'
    const wingUrl = `${baseUrl}data/museum_wings/ithomia_agnosia_dorsal.webp`
    const cachesApi = makeFakeCacheStorage()
    const cache = await cachesApi.open(PACKS_CACHE)

    // Inject a truncated 5-byte untagged corrupt entry into Cache Storage
    await cache.put(wingUrl, new Response(new Uint8Array([0, 1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/webp' } }))

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('data/museum_wings/index.json')) {
        return new Response(JSON.stringify(indexDoc), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === wingUrl) {
        return new Response(validBytes, { status: 200, headers: { 'content-type': 'image/webp' } })
      }
      return new Response('', { status: 404 })
    })

    const mgr = createThumbnailPackManager({ baseUrl, cacheStorage: cachesApi, fetchImpl: fetchImpl as unknown as typeof fetch })
    const before = await mgr.museumStatus()
    expect(before.cached).toBe(0)
    expect(before.total).toBe(1)

    await mgr.downloadMuseumPack(() => {})
    const after = await mgr.museumStatus()
    expect(after.cached).toBe(1)
    expect(after.cachedBytes).toBe(validBytes.length)
    const repaired = await cache.match(wingUrl)
    expect(repaired?.headers.get(VERIFIED_HEADER)).toBe(validSha)
  })

  it('recovers cleanly from corrupted models/stored.json and curate/installed-manifest.json without wiping intact files', async () => {
    const baseUrl = 'https://app.example/'
    const cachesApi = makeFakeCacheStorage()
    const cache = await cachesApi.open(PACKS_CACHE)

    // Corrupt models/stored.json alongside an existing model part: readStored returns null and cleanup does not wipe parts.
    const partUrl = `${baseUrl}models/wing_seg_s2.onnx?part=0`
    await cache.put(`${baseUrl}models/stored.json`, new Response('{not valid json', { status: 200 }))
    await cache.put(partUrl, new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }))
    const engine = createOfflineEngine({ baseUrl, cacheStorage: cachesApi, hasWebGpu: false })
    expect(await engine.readStored()).toBeNull()
    expect(await engine.readyMap()).toEqual({ small: false, full: false })
    await engine.cleanupUncommittedModel('small')
    expect(await cache.match(partUrl)).toBeDefined()

    // Corrupt curate/installed-manifest.json: installed() returns null without deleting (sync overwrites it).
    await cache.put(`${baseUrl}${INSTALLED_PATH}`, new Response('{corrupt', { status: 200 }))
    const curateCache = createCurateOfflineCache({ baseUrl, cacheStorage: cachesApi })
    expect(await curateCache.installed()).toBeNull()
    expect(await cache.match(`${baseUrl}${INSTALLED_PATH}`)).toBeDefined()
  })

  it('preserves all existing history entries when IndexedDB put fails with QuotaExceededError', async () => {
    const stored = new Map<string, HistoryEntry>()
    const makeEntry = (id: string, at: string): HistoryEntry => ({
      id,
      at,
      filename: `${id}.jpg`,
      photo: new Blob(['x'], { type: 'image/jpeg' }),
      result: {
        mode: 'local',
        modelKind: 'small',
        modelVersion: '2026-12-01',
        calibrated: false,
        headline: { kind: 'species', name: 'Ithomia agnosia', p: 0.9 },
        species: [['Ithomia agnosia', 0.9]],
        genus: [['Ithomia', 0.9]],
      } as unknown as HistoryEntry['result'],
      location: { mode: 'country', iso: 'EC' },
      takenAt: null,
      modelVersion: '2026-12-01',
      modelKind: 'small',
    })
    for (let i = 0; i < 5; i++) stored.set(`h${i}`, makeEntry(`h${i}`, `2026-12-0${i + 1}T00:00:00Z`))

    let failPut = true
    const makeReq = <T>(work: () => T) => {
      const req = {} as IDBRequest<T>
      queueMicrotask(() => {
        try {
          ;(req as { result: T }).result = work()
          req.onsuccess?.(new Event('success'))
        } catch (err) {
          ;(req as { error: DOMException }).error = err as DOMException
          req.onerror?.(new Event('error'))
        }
      })
      return req
    }
    const fakeDb = {
      objectStoreNames: { contains: () => true },
      createObjectStore: () => ({}),
      transaction: () => ({
        objectStore: () => ({
          getAll: () => makeReq(() => [...stored.values()]),
          get: (id: string) => makeReq(() => stored.get(id)),
          put: (entry: HistoryEntry) =>
            makeReq(() => {
              if (failPut) throw new DOMException('Quota exceeded', 'QuotaExceededError')
              stored.set(entry.id, entry)
              return entry.id
            }),
          delete: (id: string) => makeReq(() => { stored.delete(id); return undefined }),
          clear: () => makeReq(() => { stored.clear(); return undefined }),
        }),
      }),
    }
    vi.stubGlobal('indexedDB', {
      open: () => makeReq(() => fakeDb as unknown as IDBDatabase),
    })

    resetHistoryStoreCache()
    const store = await getHistoryStore(30)
    const res = await store.save(makeEntry('h_new', '2026-12-26T00:00:00Z'))
    expect(res.persisted).toBe(false)
    expect(res.evictedIds).toEqual([])
    expect(stored.size).toBe(5)
    failPut = false
  })
})
