/**
 * The only worker that runs Curate models. One job at a time, one thread pool, sessions of one pack at a time.
 * ONNX Runtime and the models come from the pack cache, like in Field Mode's worker. No DOM here.
 */
/// <reference lib="webworker" />
import type * as Ort from 'onnxruntime-web'
import { partKey } from '../../lib/inference/offlineId'
import { PACKS_CACHE, type StoredFileEntry } from '../../lib/inference/publicModels'
import type { CurateReply, CurateRequest } from './curateScheduler'
import { detectColorCard } from './colorCalibration'
import { readEnvelope, readPinLabels } from './labelOcr'
import type { RunModel, TensorLike } from './modelRun'
import type { MuseumSexInput } from './museumSex'
import { measurePhoto } from './morphometrics'
import { readWings } from './wingAttributes'

type OrtModule = typeof Ort
let ort: OrtModule | null = null
let pack = ''
const sessions = new Map<string, Ort.InferenceSession>()

async function releaseAll(): Promise<void> {
  const old = [...sessions.values()]
  sessions.clear()
  for (const s of old) await s.release().catch(() => {})
}

async function readModel(baseUrl: string, name: string): Promise<Uint8Array> {
  const cache = await caches.open(PACKS_CACHE)
  const at = (path: string) => cache.match(new URL(path, baseUrl).href)
  const stored = (await (await at('models/stored.json'))?.json()) as { files: Record<string, StoredFileEntry> } | undefined
  const f = stored?.files[name]
  if (!f) throw new Error(`missing-file:${name}`)
  const out = new Uint8Array(f.bytes)
  for (let i = 0, off = 0; off < f.bytes; i++) {
    const part = await at(partKey(name, i, f.slot))
    if (!part) throw new Error(`missing-part:${name}#${i}`)
    const bytes = new Uint8Array(await part.arrayBuffer())
    out.set(bytes, off)
    off += bytes.length
  }
  return out
}

function runnerFor(baseUrl: string): RunModel {
  return async (file, feeds) => {
    if (!ort) {
      ort = (await import(/* @vite-ignore */ new URL('ort/ort.wasm.min.mjs', baseUrl).href)) as OrtModule
      ort.env.wasm.wasmPaths = new URL('ort/', baseUrl).href
      ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 4)) : 1
      ort.env.logLevel = 'error'
    }
    let s = sessions.get(file)
    if (!s) {
      s = await ort.InferenceSession.create(await readModel(baseUrl, file), { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3 })
      sessions.set(file, s)
    }
    const named = ('dims' in feeds ? { [s.inputNames[0]]: feeds } : feeds) as Record<string, TensorLike>
    const tensors: Record<string, Ort.Tensor> = {}
    for (const [k, t] of Object.entries(named)) {
      tensors[k] = t.data instanceof BigInt64Array ? new ort.Tensor('int64', t.data, t.dims) : new ort.Tensor('float32', t.data, t.dims)
    }
    const out = await s.run(tensors)
    const copy: Record<string, TensorLike> = {}
    for (const [k, t] of Object.entries(out)) {
      // Kept past the tensor, whose memory goes back to the runtime.
      copy[k] = { data: (t.data as Float32Array).slice(), dims: [...t.dims] }
      t.dispose()
    }
    for (const t of Object.values(tensors)) t.dispose()
    return copy
  }
}

async function museumSexProbs(input: MuseumSexInput, run: RunModel): Promise<Float32Array> {
  const n = input.views
  const out = await run('museum_sex_adapt_w2.onnx', {
    x: { data: input.x, dims: [n, input.x.length / n] },
    prior_logit: { data: input.prior_logit, dims: [n] },
    genus_idx: { data: input.genus_idx, dims: [n] },
    species_idx: { data: input.species_idx, dims: [n] },
  })
  return out.prob.data as Float32Array
}

async function handle(req: CurateRequest): Promise<unknown> {
  if (pack !== req.pack) {
    await releaseAll()
    pack = req.pack
  }
  const run = runnerFor(req.baseUrl)
  switch (req.task.type) {
    case 'card': return detectColorCard(req.task.image, req.task.fullWidth)
    case 'measure': return measurePhoto(req.task.image, req.task.wings, req.task.card, req.task.fullWidth, req.task.turn)
    case 'wings': return readWings(req.task.image, run)
    case 'museumSex': return museumSexProbs(req.task.input, run)
    case 'envelope': return readEnvelope(req.task.image, run, req.task.options)
    case 'pinlabel': return readPinLabels(req.task.image, run, req.task.options)
  }
}

let last: Promise<unknown> = Promise.resolve()
self.onmessage = (ev: MessageEvent<CurateRequest>) => {
  const { id } = ev.data
  last = last.then(() => handle(ev.data)).then(
    (result) => self.postMessage({ id, ok: true, result } satisfies CurateReply),
    (err) => self.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies CurateReply),
  )
}
