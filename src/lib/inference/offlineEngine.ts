/**
 * Offline ONNX model pack storage, resumable 32 MiB SHA-256 parts + 4 MiB Range checkpoints,
 * atomic models/stored.json publish, ref-counted shared files (wing_seg_s2.onnx & ort/*),
 * OOM crash-loop sentinel, and main-thread RGBA decode -> Web Worker inference bridge.
 */
import { exifOrientation } from '../geo/exifGps'
import { contentRange, DownloadError, request, retry, statusError } from '../packs/resumable'
import { partKey, pieceKey } from './offlineId'
import {
  calculateMissingModelBytes,
  DINOV3_LICENSE_PATH,
  filesForModelPack,
  ORT_WASM_FILES,
  ORT_WEBGPU_FILES,
  PACKS_CACHE,
  PART_BYTES,
  PIECE_BYTES,
  PUBLIC_FILES,
  rolesForModelPack,
  runtimeFilesForDevice,
  type FileRole,
  type MissingModelBytes,
  type PublicFile,
  type StoredFileEntry,
} from './publicModels'
import { Sha256, sha256Hex } from './sha256'
import type { CropScope, InstalledModelId, RawInferenceOutput, RgbaImage } from './types'

export interface StoredManifest {
  files: Record<string, StoredFileEntry>
  at: string
}

export type ModelProgressCallback = (info: {
  doneBytes: number
  totalBytes: number
  phase: 'downloading' | 'verifying' | 'waiting'
}) => void

const OOM_SENTINEL_KEY = 'lep-id:full-oom-sentinel'

export function armFullOomSentinel(storage: Storage | null = typeof localStorage !== 'undefined' ? localStorage : null): void {
  try {
    storage?.setItem(OOM_SENTINEL_KEY, new Date().toISOString())
  } catch {
    /* ignore */
  }
}

export function clearFullOomSentinel(storage: Storage | null = typeof localStorage !== 'undefined' ? localStorage : null): void {
  try {
    storage?.removeItem(OOM_SENTINEL_KEY)
  } catch {
    /* ignore */
  }
}

export function isFullOomSentinelSet(storage: Storage | null = typeof localStorage !== 'undefined' ? localStorage : null): boolean {
  try {
    return Boolean(storage?.getItem(OOM_SENTINEL_KEY))
  } catch {
    return false
  }
}

/**
 * Checks on app boot whether a prior Full + Immature ORT session crashed the browser tab (OOM).
 * Clears the sentinel and returns true once so Auto routes to Fast/Server with a calm notice.
 */
export function consumeFullOomSentinel(storage: Storage | null = typeof localStorage !== 'undefined' ? localStorage : null): boolean {
  if (!isFullOomSentinelSet(storage)) return false
  clearFullOomSentinel(storage)
  return true
}

/** Main-thread RGBA decode (zero DOM calls inside the Web Worker!). */
export async function decodeBlobToRgba(blob: Blob): Promise<RgbaImage> {
  const url = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.decoding = 'async'
    img.src = url
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    ctx.drawImage(img, 0, 0)
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height)
    canvas.width = 0
    canvas.height = 0
    return { width: imgData.width, height: imgData.height, data: imgData.data }
  } finally {
    URL.revokeObjectURL(url)
  }
}

export interface OfflineEngineOptions {
  baseUrl?: string
  cacheStorage?: CacheStorage
  fetchImpl?: typeof fetch
  hasWebGpu?: boolean
  workerFactory?: () => Worker
  decodeRgba?: (blob: Blob) => Promise<RgbaImage>
}

export function createOfflineEngine(opts: OfflineEngineOptions = {}) {
  const baseUrl =
    opts.baseUrl ??
    (typeof location !== 'undefined'
      ? new URL((import.meta.env?.BASE_URL ?? './'), location.href).href
      : 'http://localhost/')
  const at = (rel: string) => new URL(rel.replace(/^\/+/, ''), baseUrl).href
  const getCaches = () => opts.cacheStorage ?? globalThis.caches
  const fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a))
  const hasWebGpu = opts.hasWebGpu ?? (typeof navigator !== 'undefined' && 'gpu' in navigator)
  const decodeRgba = opts.decodeRgba ?? decodeBlobToRgba
  const workerFactory =
    opts.workerFactory ??
    (() =>
      new Worker(new URL('../../workers/inference.worker.ts', import.meta.url), {
        type: 'module',
      }))

  const openPackCache = () => getCaches().open(PACKS_CACHE)
  const activeModelDownloads = new Set<InstalledModelId>()

  async function readStored(): Promise<StoredManifest | null> {
    const cache = await openPackCache()
    const res = await cache.match(at('models/stored.json'))
    return res ? ((await res.json()) as StoredManifest) : null
  }

  async function writeStored(cache: Cache, manifest: StoredManifest): Promise<void> {
    await cache.put(
      at('models/stored.json'),
      new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
  }

  async function cachedRuntimePaths(): Promise<Set<string>> {
    const cache = await openPackCache()
    const found = new Set<string>()
    for (const f of [...ORT_WASM_FILES, ...ORT_WEBGPU_FILES]) {
      const hit = await cache.match(at(f.path))
      if (hit) found.add(f.path)
    }
    return found
  }

  async function hasDinoLicenseCached(): Promise<boolean> {
    const cache = await openPackCache()
    return Boolean(await cache.match(at(DINOV3_LICENSE_PATH)))
  }

  /** Verify every expected 32 MiB part key for a stored model file actually exists in Cache Storage with matching length/etag. */
  async function areFilePartsCached(
    cache: Cache,
    name: string,
    entry: Pick<StoredFileEntry, 'bytes' | 'sha256' | 'slot'>,
  ): Promise<boolean> {
    if (!Number.isFinite(entry.bytes) || entry.bytes <= 0) return false
    const expectedEtag = entry.sha256 ? `"sha256-${entry.sha256}"` : null
    for (let i = 0; i * PART_BYTES < entry.bytes; i++) {
      const expectedLen = Math.min(entry.bytes, (i + 1) * PART_BYTES) - i * PART_BYTES
      const hit = await cache.match(at(partKey(name, i, entry.slot)))
      if (!hit) return false
      const hdrEtag = hit.headers.get('x-etag')
      if (expectedEtag && hdrEtag && hdrEtag !== expectedEtag) return false
      const hdrBytes = hit.headers.get('x-bytes')
      if (hdrBytes !== null) {
        if (Number(hdrBytes) !== expectedLen) return false
      } else {
        const buf = await hit.clone().arrayBuffer()
        if (buf.byteLength !== expectedLen) return false
      }
    }
    return true
  }

  async function verifiedStoredFilesFor(
    cache: Cache,
    kind: InstalledModelId,
    stored: StoredManifest | null,
  ): Promise<Record<string, StoredFileEntry>> {
    if (!stored) return {}
    const verified: Record<string, StoredFileEntry> = {}
    const packFiles = filesForModelPack(kind)
    for (const f of packFiles) {
      const entry = stored.files[f.name]
      if (!entry) continue
      if (entry.bytes !== f.bytes) continue
      if (entry.sha256 && f.sha256 && entry.sha256 !== f.sha256) continue
      if (await areFilePartsCached(cache, f.name, entry)) {
        verified[f.name] = entry
      }
    }
    return verified
  }

  async function getMissingBytes(kind: InstalledModelId): Promise<MissingModelBytes> {
    const cache = await openPackCache()
    const [stored, ortSet, hasDino] = await Promise.all([
      readStored(),
      cachedRuntimePaths(),
      hasDinoLicenseCached(),
    ])
    const verifiedFiles = await verifiedStoredFilesFor(cache, kind, stored)
    return calculateMissingModelBytes(kind, verifiedFiles, ortSet, {
      hasWebGpu,
      hasDinoLicense: hasDino,
    })
  }

  async function isModelReady(kind: InstalledModelId): Promise<boolean> {
    const cache = await openPackCache()
    const [stored, ortSet] = await Promise.all([readStored(), cachedRuntimePaths()])
    if (!stored) return false
    const wasmReady = ORT_WASM_FILES.every((f) => ortSet.has(f.path))
    if (!wasmReady) return false
    const packFiles = filesForModelPack(kind)
    for (const f of packFiles) {
      const entry = stored.files[f.name]
      if (!entry || entry.role !== f.role || entry.bytes !== f.bytes) return false
      if (entry.sha256 && f.sha256 && entry.sha256 !== f.sha256) return false
      const ok = await areFilePartsCached(cache, f.name, entry)
      if (!ok) return false
    }
    return true
  }

  async function readyMap(): Promise<Record<InstalledModelId, boolean>> {
    const [small, full] = await Promise.all([isModelReady('small'), isModelReady('full')])
    return { small, full }
  }

  async function cacheStaticPackAsset(
    cache: Cache,
    relPath: string,
    signal?: AbortSignal,
    waiting?: (on: boolean) => void,
  ): Promise<void> {
    const url = at(relPath)
    if (await cache.match(url)) return
    await retry(
      async (flowing) => {
        await request(
          url,
          { cache: 'no-cache', credentials: 'same-origin' },
          async (r, read) => {
            if (!r.ok) throw statusError(r.status, []) ?? new Error(`${relPath}: HTTP ${r.status}`)
            if (r.type === 'opaque') throw new DownloadError('refused', 'opaque-response')
            const chunks: Uint8Array[] = []
            for (;;) {
              const { done, value } = await read()
              if (done) break
              chunks.push(value)
            }
            const headers = new Headers(r.headers)
            headers.delete('content-encoding')
            headers.delete('content-length')
            await cache.put(url, new Response(new Blob(chunks as BlobPart[]), { status: 200, headers }))
          },
          signal,
          flowing,
          fetchImpl,
        )
      },
      waiting,
      signal,
    )
  }

  async function dropPieces(cache: Cache, name: string, partIdx: number, slot: string | undefined, len: number) {
    for (let k = 0; k * PIECE_BYTES < len; k++) {
      await cache.delete(at(pieceKey(name, partIdx, slot, k)))
    }
  }

  async function dropParts(cache: Cache, name: string, keepSlot?: string) {
    const targetPath = new URL(at(`models/${name}`)).pathname
    for (const req of await cache.keys()) {
      const u = new URL(req.url)
      if (u.pathname !== targetPath || !u.searchParams.has('part')) continue
      if (keepSlot !== undefined && (u.searchParams.get('v') ?? '') === keepSlot && !u.searchParams.has('piece')) {
        continue
      }
      await cache.delete(req)
    }
  }

  async function fetchModelPart(
    cache: Cache,
    f: PublicFile,
    partIndex: number,
    slot: string | undefined,
    addBytes: (delta: number) => void,
    onWaiting: (on: boolean) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const start = partIndex * PART_BYTES
    const end = Math.min(f.bytes, start + PART_BYTES) - 1
    const len = end - start + 1
    const etag = `"sha256-${f.sha256}"`

    // Restore verified 4 MiB checkpoints kept across reloads/pauses
    const pieces: Blob[] = []
    for (let k = 0; (k + 1) * PIECE_BYTES < len; k++) {
      const r = await cache.match(at(pieceKey(f.name, partIndex, slot, k)))
      if (!r || r.headers.get('x-etag') !== etag || Number(r.headers.get('x-bytes')) !== PIECE_BYTES) break
      pieces.push(await r.blob())
    }
    let tail: BlobPart[] = []
    let tailBytes = 0
    const got = () => pieces.length * PIECE_BYTES + tailBytes
    addBytes(got())

    const resetPart = async () => {
      addBytes(-got())
      pieces.length = 0
      tail = []
      tailBytes = 0
      await dropPieces(cache, f.name, partIndex, slot, len)
    }

    for (let bad = 0; ; ) {
      await retry(
        async (flowing) => {
          if (got() === len) return
          const from = got()
          await request(
            f.url,
            {
              headers: { range: `bytes=${start + from}-${end}` },
              credentials: 'omit',
              cache: 'no-store',
              mode: 'cors',
            },
            async (r, read) => {
              if (r.type === 'opaque') throw new DownloadError('refused', 'opaque-response')
              const whole = r.status === 200 && start === 0 && end === f.bytes - 1 && from === 0
              const fail = whole ? null : statusError(r.status, [206])
              if (fail) throw fail
              if (r.status === 206) {
                const range = contentRange(r.headers.get('content-range'))
                if (!range || range.start !== start + from || range.end !== end || range.total !== f.bytes) {
                  throw new DownloadError('changed', 'content-range-mismatch')
                }
              }
              for (;;) {
                const { done, value } = await read()
                if (done) break
                if (got() + value.length > len) throw new DownloadError('corrupt', 'part-overflow')
                tail.push(value as Uint8Array<ArrayBuffer>)
                tailBytes += value.length
                addBytes(value.length)
                if (tailBytes >= PIECE_BYTES && (pieces.length + 1) * PIECE_BYTES < len) {
                  const all = new Blob(tail)
                  const piece = all.slice(0, PIECE_BYTES)
                  await cache.put(
                    at(pieceKey(f.name, partIndex, slot, pieces.length)),
                    new Response(piece, {
                      status: 200,
                      headers: { 'x-etag': etag, 'x-bytes': String(PIECE_BYTES) },
                    }),
                  )
                  pieces.push(piece)
                  tail = [all.slice(PIECE_BYTES)]
                  tailBytes -= PIECE_BYTES
                }
              }
              if (got() !== len) throw new DownloadError('network', 'incomplete-part')
            },
            signal,
            flowing,
            fetchImpl,
          )
        },
        onWaiting,
        signal,
      )

      const blob = new Blob([...pieces, ...tail])
      const expectedPartSha = f.parts[partIndex]
      if (expectedPartSha) {
        const actualSha = await sha256Hex(await blob.arrayBuffer())
        if (actualSha !== expectedPartSha) {
          await resetPart()
          if (++bad >= 3) throw new DownloadError('corrupt', `part-sha-mismatch:${f.name}#${partIndex}`)
          continue
        }
      }
      await cache.put(
        at(partKey(f.name, partIndex, slot)),
        new Response(blob, {
          status: 200,
          headers: { 'x-etag': etag, 'x-bytes': String(len) },
        }),
      )
      await dropPieces(cache, f.name, partIndex, slot, len)
      return
    }
  }

  async function verifyWholeFileSha256(cache: Cache, f: PublicFile, slot?: string): Promise<boolean> {
    const h = new Sha256()
    for (let i = 0; i * PART_BYTES < f.bytes; i++) {
      const r = await cache.match(at(partKey(f.name, i, slot)))
      if (!r) return false
      h.update(new Uint8Array(await r.arrayBuffer()))
    }
    return h.hex() === f.sha256
  }

  /** Every file `kind` needs offline, including those shared with the other model, is in the pack cache right now. */
  async function isPackIntact(
    cache: Cache,
    kind: InstalledModelId,
    entries: Record<string, StoredFileEntry>,
  ): Promise<boolean> {
    const runtime = await cachedRuntimePaths()
    if (!runtimeFilesForDevice(hasWebGpu).every((f) => runtime.has(f.path))) return false
    if (kind === 'full' && !(await hasDinoLicenseCached())) return false
    for (const [name, entry] of Object.entries(entries)) {
      if (!(await areFilePartsCached(cache, name, entry))) return false
    }
    return true
  }

  /**
   * Download a model pack (`small` or `full`) + required ORT runtime files + DINOv3 license (for `full`),
   * verifying 32 MiB part hashes and whole-file SHA-256 before atomically publishing `models/stored.json`.
   */
  async function downloadModel(
    kind: InstalledModelId,
    onProgress: ModelProgressCallback,
    signal?: AbortSignal,
  ): Promise<void> {
    activeModelDownloads.add(kind)
    try {
      const cache = await openPackCache()
      const missing = await getMissingBytes(kind)
      const before = await readStored()
      const totalBytes = Math.max(1, missing.missingBytes)
      let doneBytes = 0
      let waitingNow = false

      const emit = (phase: 'downloading' | 'verifying' | 'waiting' = waitingNow ? 'waiting' : 'downloading') => {
        onProgress({ doneBytes: Math.min(doneBytes, totalBytes), totalBytes, phase })
      }
      const onWaiting = (on: boolean) => {
        waitingNow = on
        emit(on ? 'waiting' : 'downloading')
      }
      emit('downloading')

      // 1. Cache missing self-hosted ORT runtime files + DINOv3 license inside protected pack cache
      for (const rf of missing.missingRuntimeFiles) {
        await cacheStaticPackAsset(cache, rf.path, signal, onWaiting)
        doneBytes += rf.bytes
        emit()
      }
      if (missing.needsDinoLicense) {
        await cacheStaticPackAsset(cache, DINOV3_LICENSE_PATH, signal, onWaiting)
        doneBytes += 7_503
        emit()
      }

      // 2. Download missing model files in 32 MiB SHA-256 parts with 4 MiB checkpoints
      const packFiles = filesForModelPack(kind)
      const fresh: Record<string, StoredFileEntry> = {}
      for (const f of packFiles) {
        const old = before?.files[f.name]
        const sameVersion = Boolean(old && old.sha256 === f.sha256 && old.bytes === f.bytes)
        const alreadyCurrent = sameVersion && old ? await areFilePartsCached(cache, f.name, old) : false
        if (alreadyCurrent && old) {
          fresh[f.name] = old
          continue
        }
        // If repairing the same version with a missing part, reuse its existing slot so intact parts aren't re-fetched.
        const slot = sameVersion ? old?.slot : old ? f.sha256.slice(0, 12) : undefined
        for (let i = 0; i * PART_BYTES < f.bytes; i++) {
          const len = Math.min(f.bytes, (i + 1) * PART_BYTES) - i * PART_BYTES
          const havePart = await cache.match(at(partKey(f.name, i, slot)))
          const etag = `"sha256-${f.sha256}"`
          if (havePart && havePart.headers.get('x-etag') === etag && Number(havePart.headers.get('x-bytes')) === len) {
            doneBytes += len
            emit()
            continue
          }
          await fetchModelPart(
            cache,
            f,
            i,
            slot,
            (delta) => {
              doneBytes += delta
              emit()
            },
            onWaiting,
            signal,
          )
        }
        emit('verifying')
        const ok = await verifyWholeFileSha256(cache, f, slot)
        if (!ok) {
          await dropParts(cache, f.name, old?.slot)
          throw new DownloadError('corrupt', `whole-file-sha-mismatch:${f.name}`)
        }
        fresh[f.name] = {
          etag: `"sha256-${f.sha256}"`,
          bytes: f.bytes,
          role: f.role,
          parts: f.parts,
          version: f.version,
          sha256: f.sha256,
          ...(slot ? { slot } : {}),
          ...(f.input ? { input: { size: f.input.size } } : {}),
        }
      }

      if (signal?.aborted) throw new DownloadError('cancelled')

      // 3. Atomic publish of models/stored.json (keeping files belonging to the other model)
      const latest = (await readStored())?.files ?? {}
      const next: StoredManifest = {
        files: { ...latest, ...fresh },
        at: new Date().toISOString(),
      }
      // Without Web Locks another tab may have deleted shared files since they were checked above.
      if (!(await isPackIntact(cache, kind, fresh))) throw new DownloadError('changed', 'pack-files-removed')
      if (signal?.aborted) throw new DownloadError('cancelled')
      await writeStored(cache, next)

      // 4. Clean up superseded slots after atomic publish
      for (const [name, entry] of Object.entries(fresh)) {
        await dropParts(cache, name, entry.slot ?? '')
      }
      if (kind === 'full') clearFullOomSentinel()
    } finally {
      activeModelDownloads.delete(kind)
    }
  }

  /**
   * Ref-counted deletion of one model pack: preserves shared `wing_seg_s2.onnx` and `ort/*`
   * whenever the other model pack is still installed!
   */
  async function removeModel(kind: InstalledModelId): Promise<void> {
    const cache = await openPackCache()
    const current = await readStored()
    if (!current) return

    const other: InstalledModelId = kind === 'small' ? 'full' : 'small'
    const otherRoles = new Set<FileRole>(rolesForModelPack(other))
    const otherStillInstalled = rolesForModelPack(other).every((r) =>
      Object.values(current.files).some((f) => f.role === r),
    )

    const toDropRoles = new Set<FileRole>(
      rolesForModelPack(kind).filter((role) => !(otherStillInstalled && otherRoles.has(role))),
    )

    const nextFiles: Record<string, StoredFileEntry> = {}
    const droppedNames: string[] = []
    for (const [name, entry] of Object.entries(current.files)) {
      if (toDropRoles.has(entry.role)) droppedNames.push(name)
      else nextFiles[name] = entry
    }

    await writeStored(cache, { files: nextFiles, at: new Date().toISOString() })
    for (const name of droppedNames) await dropParts(cache, name)

    // Only delete ORT runtime files when NO model pack remains installed
    if (!otherStillInstalled) {
      for (const rf of runtimeFilesForDevice(true)) {
        await cache.delete(at(rf.path))
      }
    }
    if (kind === 'full') {
      await cache.delete(at(DINOV3_LICENSE_PATH))
      clearFullOomSentinel()
    }
  }

  /**
   * Remove ONLY uncommitted part/piece keys & checkpoints for a cancelled transfer of `kind`,
   * preserving all already-committed model files and shared assets (`wing_seg_s2.onnx`, `ort/*`)
   * whenever another model is committed OR actively downloading.
   */
  async function cleanupUncommittedModel(kind: InstalledModelId): Promise<void> {
    const cache = await openPackCache()
    const stored = await readStored()
    const committedFiles = stored?.files ?? {}
    const other: InstalledModelId = kind === 'small' ? 'full' : 'small'
    const otherRoles = new Set<FileRole>(rolesForModelPack(other))
    const otherActive = activeModelDownloads.has(other)
    const otherCommitted = rolesForModelPack(other).every((r) =>
      Object.values(committedFiles).some((f) => f.role === r),
    )
    const protectShared = otherActive || otherCommitted

    for (const f of filesForModelPack(kind)) {
      const committed = committedFiles[f.name]
      if (committed) {
        // Keep committed parts; delete any partial pieces or uncommitted update slot
        await dropParts(cache, f.name, committed.slot ?? '')
      } else if (protectShared && otherRoles.has(f.role)) {
        // Preserve shared detector parts while sibling model is installed or actively downloading
        continue
      } else {
        // Not committed and not owned by sibling: remove all partial parts & 4 MiB checkpoints
        await dropParts(cache, f.name)
      }
    }

    // Remove begun.json checkpoint metadata only when no sibling model download is active
    if (!otherActive) {
      await cache.delete(at('models/begun.json')).catch(() => false)
    }

    // Remove uncommitted ORT runtime files ONLY if no model is committed AND none is actively downloading
    const hasAnyCommittedOrActiveModel =
      Object.keys(committedFiles).length > 0 || activeModelDownloads.size > 0
    if (!hasAnyCommittedOrActiveModel) {
      for (const rf of runtimeFilesForDevice(true)) {
        await cache.delete(at(rf.path))
      }
    }
    if (kind === 'full') {
      const fullCommitted = rolesForModelPack('full').every((r) =>
        Object.values(committedFiles).some((f) => f.role === r),
      )
      if (!fullCommitted && !activeModelDownloads.has('full')) {
        await cache.delete(at(DINOV3_LICENSE_PATH))
      }
    }
  }

  // ---- Web Worker bridge (strictly serialized queue + clean pending rejection on termination) ----
  let worker: Worker | null = null
  let reqSeq = 0
  let inferQueue: Promise<unknown> = Promise.resolve()
  const pending = new Map<
    number,
    { resolve: (v: RawInferenceOutput) => void; reject: (e: Error) => void }
  >()

  function terminateWorker(reason = 'Inference worker terminated'): void {
    const err = new Error(reason)
    for (const [, job] of pending) job.reject(err)
    pending.clear()
    worker?.terminate()
    worker = null
  }

  function ensureWorker(): Worker {
    if (!worker) {
      worker = workerFactory()
      worker.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; result?: RawInferenceOutput; error?: string }>) => {
        const msg = ev.data
        const job = pending.get(msg.id)
        if (!job) return
        pending.delete(msg.id)
        if (msg.ok && msg.result) job.resolve(msg.result)
        else job.reject(new Error(msg.error || 'worker-inference-failed'))
      }
      worker.onerror = (ev) => {
        terminateWorker(ev.message || 'Inference worker crashed')
      }
    }
    return worker
  }

  async function runOneLocalInference(input: {
    blob: Blob
    kind: InstalledModelId
    scope?: CropScope
  }): Promise<RawInferenceOutput> {
    const rawBuf =
      typeof input.blob.arrayBuffer === 'function'
        ? await input.blob.arrayBuffer()
        : await new Response(input.blob).arrayBuffer()
    const orientation = exifOrientation(rawBuf)
    const rawSha256 = await sha256Hex(rawBuf)
    const rgba = await decodeRgba(input.blob)
    const rgbaBuf = rgba.data.buffer.slice(rgba.data.byteOffset, rgba.data.byteOffset + rgba.data.byteLength)

    if (input.kind === 'full') armFullOomSentinel()
    const w = ensureWorker()
    const id = ++reqSeq
    try {
      const result = await new Promise<RawInferenceOutput>((resolve, reject) => {
        pending.set(id, { resolve, reject })
        w.postMessage(
          {
            type: 'infer',
            id,
            kind: input.kind,
            scope: input.scope ?? 'union',
            width: rgba.width,
            height: rgba.height,
            rgbaBuffer: rgbaBuf,
            orientation,
            rawSha256,
            baseUrl,
          },
          [rgbaBuf],
        )
      })
      if (input.kind === 'full') clearFullOomSentinel()
      return result
    } catch (err) {
      if (input.kind === 'full') {
        // Session OOM / allocation failure: terminate worker cleanly and reject any remaining pending jobs
        clearFullOomSentinel()
        terminateWorker(err instanceof Error ? err.message : 'Full model worker terminated')
      }
      throw err
    }
  }

  /** Run local on-device inference strictly serialized (1 job at a time) so concurrent photos never race `ensureModels`. */
  function runLocalInference(input: {
    blob: Blob
    kind: InstalledModelId
    scope?: CropScope
  }): Promise<RawInferenceOutput> {
    const task = inferQueue.then(
      () => runOneLocalInference(input),
      () => runOneLocalInference(input),
    )
    inferQueue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  function disposeWorker(): void {
    terminateWorker('Inference worker disposed')
  }

  return {
    baseUrl,
    readStored,
    cachedRuntimePaths,
    getMissingBytes,
    isModelReady,
    readyMap,
    downloadModel,
    cleanupUncommittedModel,
    removeModel,
    runLocalInference,
    disposeWorker,
    allPublicFiles: PUBLIC_FILES,
  }
}
