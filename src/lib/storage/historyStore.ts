/**
 * On-device IndexedDB history store (latest 30 photos, newest first, oldest-first eviction at capacity).
 * Stores photo blob, serialized result, location, and model version so users can revisit offline
 * or one-tap Reprocess after installing a newer model. Gracefully degrades to in-memory if IndexedDB fails.
 */
import type { IdentifyResult, LocationFilter, RawInferenceOutput } from '../inference/types'

export const HISTORY_MAX = 30
const DB_NAME = 'lepidoptera-id-history'
const STORE_NAME = 'identifications'

export interface HistoryEntry {
  id: string
  at: string
  filename: string
  photo: Blob
  result: IdentifyResult
  /** Unprioritized raw output saved so opened history entries support instant location re-ranking & wing scope crops after cold reload. */
  raw?: RawInferenceOutput | null
  location: LocationFilter
  takenAt: string | null
  modelVersion: string
  modelKind: IdentifyResult['modelKind']
}

export interface HistoryDisplaySummary {
  /** Primary display title key or taxon text. */
  title: string | null
  titleKey?: 'immature.egg' | 'immature.noReliableMatch' | 'results.uncertain'
  italic: boolean
  stageBadge: 'larva' | 'pupa' | 'egg' | null
  /** Primary probability (single) or tie pair; null when suppressed (e.g. egg / abstain). */
  prob: number | null
  tieProbs?: [number, number] | null
  calibrated: boolean
}

/**
 * Derive History headline, stage badge, and matching confidence from `IdentifyResult`,
 * prioritizing `immatureId` when present (suppressing % for unsupported egg / abstain)
 * and using genus probability whenever the headline is a genus or two-genera tie.
 */
export function summarizeHistoryResult(r: IdentifyResult): HistoryDisplaySummary {
  const imm = r.immatureId
  if (imm) {
    if (imm.decision_rank === 'unsupported_stage') {
      return {
        title: null,
        titleKey: 'immature.egg',
        italic: false,
        stageBadge: 'egg',
        prob: null,
        calibrated: true,
      }
    }
    if (imm.decision_rank === 'abstain') {
      return {
        title: null,
        titleKey: 'immature.noReliableMatch',
        italic: false,
        stageBadge: imm.stage,
        prob: null,
        calibrated: true,
      }
    }
    if (imm.decision_rank === 'species') {
      return {
        title: imm.species.name,
        italic: true,
        stageBadge: imm.stage,
        prob: imm.species.prob,
        calibrated: true,
      }
    }
    if (imm.decision_rank === 'genus') {
      return {
        title: `${imm.genus.name} sp.`,
        italic: true,
        stageBadge: imm.stage,
        prob: imm.genus.prob,
        calibrated: true,
      }
    }
    return {
      title: imm.family.name,
      italic: false,
      stageBadge: imm.stage,
      prob: imm.family.prob,
      calibrated: true,
    }
  }

  const dc = r.displayConfidence
  if (r.twoGeneraTie) {
    const [a, b] = r.twoGeneraTie
    return {
      title: `${a.genus} / ${b.genus}`,
      italic: true,
      stageBadge: null,
      prob: null,
      tieProbs: [a.p, b.p],
      calibrated: false,
    }
  }

  const h = r.headline
  if (h.kind === 'species') {
    const prob = r.calibrated && dc ? dc.species : (r.species[0]?.[1] ?? null)
    return { title: h.name, italic: true, stageBadge: null, prob, calibrated: r.calibrated }
  }
  if (h.kind === 'genus') {
    const genusRow = r.genus.find((g) => g[0] === h.genus) ?? r.genus[0]
    const useCal = Boolean(r.calibrated && dc && dc.genusName === h.genus)
    const prob = useCal ? dc!.genus : (genusRow?.[1] ?? null)
    return { title: `${h.genus} sp.`, italic: true, stageBadge: null, prob, calibrated: useCal }
  }
  if (h.kind === 'tribe' || h.kind === 'subfamily') {
    return { title: h.name, italic: false, stageBadge: null, prob: h.p, calibrated: false }
  }
  const firstSp = r.species[0]?.[0] ?? null
  const firstProb = r.species[0]?.[1] ?? null
  return {
    title: firstSp,
    titleKey: firstSp ? undefined : 'results.uncertain',
    italic: Boolean(firstSp),
    stageBadge: null,
    prob: firstProb,
    calibrated: false,
  }
}

export interface HistoryStoreApi {
  readonly degradedToMemory: boolean
  list(): Promise<HistoryEntry[]>
  get(id: string): Promise<HistoryEntry | null>
  save(entry: HistoryEntry): Promise<{ evictedIds: string[]; persisted: boolean }>
  remove(id: string): Promise<void>
  clear(): Promise<void>
}

export function versionDay(v: string | null | undefined): number | null {
  if (!v) return null
  const m = /(20\d{2})-?(0[1-9]|1[0-2])-?(0[1-9]|[12]\d|3[01])(?!\d)/.exec(v)
  return m ? Number(m[1] + m[2] + m[3]) : null
}

/** True when a newer or higher-tier model (e.g., Full + Immature over Fast) is now available. */
export function isReprocessable(
  entry: Pick<HistoryEntry, 'modelKind' | 'modelVersion'>,
  current: { modelKind: IdentifyResult['modelKind']; modelVersion: string } | null,
): boolean {
  if (!current) return false
  if (entry.modelKind === 'small' && (current.modelKind === 'full' || current.modelKind === 'server')) {
    return true
  }
  const dOld = versionDay(entry.modelVersion)
  const dNew = versionDay(current.modelVersion)
  return dOld !== null && dNew !== null && dOld < dNew
}

export function createMemoryHistoryStore(maxEntries = HISTORY_MAX): HistoryStoreApi {
  const map = new Map<string, HistoryEntry>()
  const sortNewest = () =>
    [...map.values()].sort((a, b) => (b.at > a.at ? 1 : b.at < a.at ? -1 : 0))

  return {
    degradedToMemory: true,
    async list() {
      return sortNewest()
    },
    async get(id) {
      return map.get(id) ?? null
    },
    async save(entry) {
      map.set(entry.id, entry)
      const ordered = sortNewest()
      const evictedIds: string[] = []
      for (const extra of ordered.slice(maxEntries)) {
        map.delete(extra.id)
        evictedIds.push(extra.id)
      }
      return { evictedIds, persisted: false }
    },
    async remove(id) {
      map.delete(id)
    },
    async clear() {
      map.clear()
    },
  }
}

function idbDone<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function openHistoryDb(): Promise<IDBDatabase> {
  const req = indexedDB.open(DB_NAME, 1)
  req.onupgradeneeded = () => {
    if (!req.result.objectStoreNames.contains(STORE_NAME)) {
      req.result.createObjectStore(STORE_NAME, { keyPath: 'id' })
    }
  }
  return idbDone(req)
}

let sharedStorePromise: Promise<HistoryStoreApi> | null = null

export function getHistoryStore(maxEntries = HISTORY_MAX): Promise<HistoryStoreApi> {
  sharedStorePromise ??= (async (): Promise<HistoryStoreApi> => {
    if (typeof indexedDB === 'undefined') return createMemoryHistoryStore(maxEntries)
    let db: IDBDatabase
    try {
      db = await openHistoryDb()
    } catch {
      return createMemoryHistoryStore(maxEntries)
    }
    const memFallback = createMemoryHistoryStore(maxEntries)
    const run = async <T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
      try {
        return await idbDone(op(db.transaction(STORE_NAME, mode).objectStore(STORE_NAME)))
      } catch {
        db = await openHistoryDb()
        return idbDone(op(db.transaction(STORE_NAME, mode).objectStore(STORE_NAME)))
      }
    }

    const sortNewest = (items: HistoryEntry[]) =>
      items.sort((a, b) => (b.at > a.at ? 1 : b.at < a.at ? -1 : 0))

    return {
      degradedToMemory: false,
      async list() {
        try {
          const all = (await run('readonly', (s) => s.getAll())) as HistoryEntry[]
          return sortNewest(all)
        } catch {
          return memFallback.list()
        }
      },
      async get(id) {
        try {
          return ((await run('readonly', (s) => s.get(id))) as HistoryEntry | undefined) ?? null
        } catch {
          return memFallback.get(id)
        }
      },
      async save(entry) {
        try {
          await run('readwrite', (s) => s.put(entry))
          const all = sortNewest((await run('readonly', (s) => s.getAll())) as HistoryEntry[])
          const evictedIds: string[] = []
          for (const extra of all.slice(maxEntries)) {
            await run('readwrite', (s) => s.delete(extra.id))
            evictedIds.push(extra.id)
          }
          return { evictedIds, persisted: true }
        } catch {
          return memFallback.save(entry)
        }
      },
      async remove(id) {
        try {
          await run('readwrite', (s) => s.delete(id))
        } catch {
          await memFallback.remove(id)
        }
      },
      async clear() {
        try {
          await run('readwrite', (s) => s.clear())
        } catch {
          await memFallback.clear()
        }
      },
    }
  })()
  return sharedStorePromise
}

export function resetHistoryStoreCache(): void {
  sharedStorePromise = null
}
