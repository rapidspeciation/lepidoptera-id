/**
 * Saved Curate sessions, in their own database so Field Mode's 30-entry history is never touched.
 * Without IndexedDB (private windows, tests) the same interface keeps everything in memory for the visit.
 */
import type { Mirror } from '../io/fileMutations'
import type { CurateSession, SpecimenRecord, StoredEmbedding, TaggedEmbedding } from '../types'

export const CURATE_DB = 'lepidoptera-id-curate'
export const THUMB_CAP_BYTES = 40_000_000
const DB_VERSION = 2
const STORES = ['sessions', 'records', 'thumbs', 'embeddings', 'manifests'] as const
type StoreName = (typeof STORES)[number]

export interface KeyValueBackend {
  get(store: StoreName, key: string): Promise<unknown>
  put(store: StoreName, items: [key: string, value: unknown][]): Promise<void>
  /** Several stores at once: all of it is saved, or nothing. */
  putAll(items: [store: StoreName, key: string, value: unknown][]): Promise<void>
  del(store: StoreName, keys: string[]): Promise<void>
  /** Entries whose key starts with `prefix`, in key order. */
  list(store: StoreName, prefix?: string): Promise<[key: string, value: unknown][]>
}

export function memoryBackend(): KeyValueBackend {
  const data = Object.fromEntries(STORES.map((s) => [s, new Map<string, unknown>()])) as Record<StoreName, Map<string, unknown>>
  const backend: KeyValueBackend = {
    get: async (s, k) => data[s].get(k),
    put: async (s, items) => { for (const [k, v] of items) data[s].set(k, v) },
    putAll: async (items) => { for (const [s, k, v] of items) await backend.put(s, [[k, v]]) },
    del: async (s, keys) => { for (const k of keys) data[s].delete(k) },
    list: async (s, prefix = '') => [...data[s]].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)),
  }
  return backend
}

export function idbBackend(factory: IDBFactory = indexedDB): KeyValueBackend {
  let job: Promise<IDBDatabase> | null = null
  const open = () => (job ??= new Promise<IDBDatabase>((ok, no) => {
    const req = factory.open(CURATE_DB, DB_VERSION)
    req.onupgradeneeded = () => { for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s) }
    req.onsuccess = () => {
      // Lets a newer version of the app in another tab upgrade the database.
      req.result.onversionchange = () => { req.result.close(); job = null }
      ok(req.result)
    }
    req.onerror = () => { job = null; no(req.error) }
  }))
  async function transact<T>(stores: StoreName[], mode: IDBTransactionMode, work: (tx: IDBTransaction) => T): Promise<T> {
    const tx = (await open()).transaction(stores, mode)
    let out: T
    try { out = work(tx) } catch (err) { tx.abort(); throw err }
    await new Promise<void>((ok, no) => {
      tx.oncomplete = () => ok()
      tx.onerror = tx.onabort = () => no(tx.error)
    })
    return out
  }
  const run = <T>(store: StoreName, mode: IDBTransactionMode, work: (s: IDBObjectStore) => T) => transact([store], mode, (tx) => work(tx.objectStore(store)))
  return {
    get: async (s, k) => (await run(s, 'readonly', (o) => o.get(k))).result,
    put: async (s, items) => { await run(s, 'readwrite', (o) => { for (const [k, v] of items) o.put(v, k) }) },
    putAll: async (items) => { await transact([...new Set(items.map(([s]) => s))], 'readwrite', (tx) => { for (const [s, k, v] of items) tx.objectStore(s).put(v, k) }) },
    del: async (s, keys) => { await run(s, 'readwrite', (o) => { for (const k of keys) o.delete(k) }) },
    list: async (s, prefix = '') => {
      const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`)
      const [keys, values] = await run(s, 'readonly', (o) => [o.getAllKeys(range), o.getAll(range)] as const)
      return keys.result.map((k, i) => [String(k), values.result[i]])
    },
  }
}

interface ThumbRow { blob: Blob; bytes: number; at: number }

export function createCurateDb(backend: KeyValueBackend = typeof indexedDB === 'undefined' ? memoryBackend() : idbBackend(), capBytes = THUMB_CAP_BYTES) {
  const key = (session: string, id: string) => `${session}/${id}`
  /** Size and last use of every saved preview, read once. */
  let index: Promise<Map<string, { bytes: number; at: number }>> | null = null
  const thumbIndex = () => (index ??= backend.list('thumbs').then((rows) =>
    new Map(rows.map(([k, v]) => [k, { bytes: (v as ThumbRow).bytes, at: (v as ThumbRow).at }]))))

  return {
    async sessions(): Promise<CurateSession[]> {
      const rows = (await backend.list('sessions')).map(([, v]) => v as CurateSession)
      return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    },
    saveSession: (s: CurateSession) => backend.put('sessions', [[s.id, s]]),
    async records(session: string): Promise<SpecimenRecord[]> {
      return (await backend.list('records', `${session}/`)).map(([, v]) => v as SpecimenRecord)
    },
    saveRecords: (session: string, list: SpecimenRecord[]) =>
      backend.put('records', list.map((r) => [key(session, r.id), r])),
    /** Records and session together, because the session says which renames the names of the records reflect. */
    saveBoth: (s: CurateSession, list: SpecimenRecord[]) =>
      backend.putAll([...list.map((r) => ['records', key(s.id, r.id), r] as [StoreName, string, unknown]), ['sessions', s.id, s]]),
    async saveThumb(session: string, id: string, blob: Blob): Promise<void> {
      const idx = await thumbIndex()
      const k = key(session, id)
      const row: ThumbRow = { blob, bytes: blob.size, at: Date.now() }
      await backend.put('thumbs', [[k, row]])
      idx.delete(k)
      idx.set(k, { bytes: row.bytes, at: row.at })
      let total = 0
      for (const x of idx.values()) total += x.bytes
      const old: string[] = []
      for (const [other, x] of [...idx].sort((a, b) => a[1].at - b[1].at)) {
        if (total <= capBytes) break
        total -= x.bytes
        idx.delete(other)
        old.push(other)
      }
      if (old.length) await backend.del('thumbs', old)
    },
    async thumb(session: string, id: string): Promise<Blob | null> {
      const row = (await backend.get('thumbs', key(session, id))) as ThumbRow | undefined
      const seen = row && (await thumbIndex()).get(key(session, id))
      if (seen) seen.at = Date.now()
      return row?.blob ?? null
    },
    async thumbBytes(): Promise<number> {
      return [...(await thumbIndex()).values()].reduce((n, x) => n + x.bytes, 0)
    },
    saveEmbeddings: (session: string, id: string, embeddings: TaggedEmbedding[]) =>
      backend.put('embeddings', [[key(session, id), { recordId: id, embeddings } satisfies StoredEmbedding]]),
    async embeddings(session: string): Promise<Map<string, TaggedEmbedding[]>> {
      const rows = (await backend.list('embeddings', `${session}/`)).map(([, v]) => v as StoredEmbedding)
      return new Map(rows.map((r) => [r.recordId, r.embeddings]))
    },
    /** Drops everything read from a photo that was replaced. */
    async forgetPhoto(session: string, id: string): Promise<void> {
      ;(await thumbIndex()).delete(key(session, id))
      await backend.del('thumbs', [key(session, id)])
      await backend.del('embeddings', [key(session, id)])
    },
    /** Second copy of the rename and rotation manifests of a session's folder. */
    mirror: (session: string): Mirror => ({
      load: async (name) => ((await backend.get('manifests', key(session, name))) as string | undefined) ?? null,
      save: (name, text) => backend.put('manifests', [[key(session, name), text]]),
    }),
    async deleteSession(session: string): Promise<void> {
      for (const s of ['records', 'thumbs', 'embeddings', 'manifests'] as const) {
        await backend.del(s, (await backend.list(s, `${session}/`)).map(([k]) => k))
      }
      await backend.del('sessions', [session])
      index = null
    },
  }
}
export type CurateDb = ReturnType<typeof createCurateDb>
