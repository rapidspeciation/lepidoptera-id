/**
 * Dedicated Web Worker for on-device ONNX Runtime Web inference.
 *
 * CRITICAL CONSTRAINTS:
 * - Zero DOM calls (`document`, `Image`, `window` are never referenced here).
 * - Main thread decodes upright RGBA pixels and transfers `rgbaBuffer` (Transferable).
 * - Loads ORT binaries & model weights exclusively from Cache Storage (`lepidoptera-id-packs-v1`).
 * - WebGPU detector with silent WASM fallback; WASM encoders/heads with 1-thread fallback when !crossOriginIsolated.
 * - Exposes upright normalized individual wing boxes BEFORE union, honors explicit CropScope,
 *   and returns unprioritized merged `fullLeaves` so geoSpatial + calibration run ONCE identically to Server.
 */
/// <reference lib="webworker" />
import type * as Ort from 'onnxruntime-web'
import {
  applyP1aNms,
  attnMapToRecropBbox,
  attnRecropInput,
  attnRecropSquare,
  center70EncoderInput,
  cosineHeadUnprioritized,
  cropBoxForScope,
  decodeImmatureLogits,
  detectorInput,
  dinoW1cInput,
  dinoW1dInput,
  encoderInput,
  extractUprightWingBoxes,
  fuseBranchLogitsUnprioritized,
  l2NormalizeBioFeature,
  letterboxCrop,
  makeHead,
  mergedLeafDistribution,
  parseImmatureBundle,
  parseLifeStageHead,
  partKey,
  readDetectorMasks,
  routeImmatureLifeStage,
  runLifeStageHead,
  selectMasks,
  storedNameForRole,
  studentInput,
  studentSizeOf,
  type Head,
  type HeadMeta,
  type ImmatureBundle,
  type ImmatureCalibratorMeta,
  type ImmatureHierarchyMeta,
  type ImmatureTaxonomyMeta,
  type LifeStageHead,
} from '../lib/inference/offlineId'
import { PACKS_CACHE, type FileRole, type StoredFileEntry } from '../lib/inference/publicModels'
import type {
  CropScope,
  ImmatureIdResult,
  InstalledModelId,
  LifeStageFlag,
  RawInferenceOutput,
  TaggedEmbedding,
} from '../lib/inference/types'

type OrtModule = typeof Ort

interface StoredManifest {
  files: Record<string, StoredFileEntry>
}

interface InferRequest {
  type: 'infer'
  id: number
  kind: InstalledModelId
  scope: CropScope
  width: number
  height: number
  rgbaBuffer: ArrayBuffer
  orientation: number
  rawSha256: string
  baseUrl: string
  returnEmbeddings?: boolean
}

let ort: OrtModule | null = null
let gpuOrt: OrtModule | null = null
let detector: Ort.InferenceSession | null = null
let detectorOnGpu = false
const encoders: Partial<Record<InstalledModelId, Ort.InferenceSession>> = {}
const encoderSizes: Partial<Record<InstalledModelId, number>> = {}
let dinoW1c: Ort.InferenceSession | null = null
let dinoW1cHasAttn = false
let dinoW1d: Ort.InferenceSession | null = null
let fusionHeadSess: Ort.InferenceSession | null = null
let legacyHead: Head | null = null
let fusionHead: Head | null = null
let immatureSess: Ort.InferenceSession | null = null
let immatureBundle: ImmatureBundle | null = null
let lifeStageHead: LifeStageHead | null = null

const threads = self.crossOriginIsolated
  ? Math.max(1, Math.min(4, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4))
  : 1

async function readStored(baseUrl: string): Promise<StoredManifest> {
  const cache = await caches.open(PACKS_CACHE)
  const r = await cache.match(new URL('models/stored.json', baseUrl).href)
  if (!r) throw new Error('not-downloaded')
  return (await r.json()) as StoredManifest
}

async function readModelBytes(baseUrl: string, stored: StoredManifest, name: string): Promise<Uint8Array> {
  const f = stored.files[name]
  if (!f) throw new Error(`missing-file:${name}`)
  const cache = await caches.open(PACKS_CACHE)
  const out = new Uint8Array(f.bytes)
  for (let i = 0, off = 0; off < f.bytes; i++) {
    const r = await cache.match(new URL(partKey(name, i, f.slot), baseUrl).href)
    if (!r) throw new Error(`missing-part:${name}#${i}`)
    const part = new Uint8Array(await r.arrayBuffer())
    out.set(part, off)
    off += part.length
  }
  return out
}

async function importOrt(baseUrl: string, file: string): Promise<OrtModule> {
  const url = new URL(`ort/${file}`, baseUrl).href
  const m = (await import(/* @vite-ignore */ url)) as OrtModule
  m.env.wasm.wasmPaths = new URL('ort/', baseUrl).href
  m.env.logLevel = 'error'
  return m
}

async function ensureDetector(baseUrl: string, stored: StoredManifest): Promise<void> {
  ort ??= await importOrt(baseUrl, 'ort.wasm.min.mjs')
  ort.env.wasm.numThreads = threads
  if (detector) return
  const detName = storedNameForRole(stored.files, 'detector')
  if (!detName) throw new Error('detector-not-downloaded')
  const bytes = await readModelBytes(baseUrl, stored, detName)
  if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
    try {
      gpuOrt ??= await importOrt(baseUrl, 'ort.webgpu.min.mjs')
      gpuOrt.env.wasm.numThreads = 1
      detector = await gpuOrt.InferenceSession.create(bytes, {
        executionProviders: ['webgpu'],
        graphOptimizationLevel: 'all',
      })
      detectorOnGpu = true
    } catch {
      detector = null
      detectorOnGpu = false
    }
  }
  detector ??= await ort.InferenceSession.create(bytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  })
}

async function ensureModels(baseUrl: string, stored: StoredManifest, kind: InstalledModelId): Promise<void> {
  await ensureDetector(baseUrl, stored)
  const needName = (role: FileRole) => {
    const n = storedNameForRole(stored.files, role)
    if (!n) throw new Error(`role-not-downloaded:${role}`)
    return n
  }
  if (!encoders[kind]) {
    const role: FileRole = kind === 'small' ? 'student' : 'encoder'
    const file = needName(role)
    const bytes = await readModelBytes(baseUrl, stored, file)
    encoders[kind] = await ort!.InferenceSession.create(bytes, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    })
    encoderSizes[kind] = kind === 'small' ? studentSizeOf(stored.files[file], file) : 224
  }
  if (kind === 'small') {
    if (!legacyHead) {
      const metaName = needName('head-meta')
      const binName = needName('head')
      const meta = JSON.parse(new TextDecoder().decode(await readModelBytes(baseUrl, stored, metaName))) as HeadMeta
      const w = await readModelBytes(baseUrl, stored, binName)
      legacyHead = makeHead(meta, w.buffer as ArrayBuffer)
    }
    return
  }

  // Full + Immature (Slot 1 M3 3-backbone fusion)
  if (!dinoW1c) {
    const f = storedNameForRole(stored.files, 'dino-w1c-attn') ?? needName('dino-w1c')
    dinoW1c = await ort!.InferenceSession.create(await readModelBytes(baseUrl, stored, f), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    })
    dinoW1cHasAttn = dinoW1c.outputNames.includes('cls_attn_map')
  }
  if (!dinoW1d) {
    dinoW1d = await ort!.InferenceSession.create(await readModelBytes(baseUrl, stored, needName('dino-w1d')), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    })
  }
  if (!fusionHead || !fusionHeadSess) {
    const metaName = needName('fusion-v2-head-meta')
    const onnxName = needName('fusion-v2-head')
    const meta = JSON.parse(new TextDecoder().decode(await readModelBytes(baseUrl, stored, metaName))) as HeadMeta
    fusionHead = makeHead(meta, null)
    fusionHeadSess = await ort!.InferenceSession.create(await readModelBytes(baseUrl, stored, onnxName), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    })
  }
}

async function maybeRunImmature(
  baseUrl: string,
  stored: StoredManifest,
  img: { width: number; height: number; data: Uint8ClampedArray },
  bioFeat: Float32Array,
): Promise<{ immatureId: ImmatureIdResult | null; lifeStage: LifeStageFlag | null }> {
  const lsName = storedNameForRole(stored.files, 'immature-lifestage')
  if (!lsName) return { immatureId: null, lifeStage: null }
  if (!lifeStageHead) {
    const raw = await readModelBytes(baseUrl, stored, lsName)
    lifeStageHead = parseLifeStageHead(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer)
  }
  const ls = runLifeStageHead(lifeStageHead, bioFeat)
  let lifeStage: LifeStageFlag | null = null
  if (ls.notAdult >= ls.threshold) {
    const immatureMass = ls.probs.larva + ls.probs.pupa + ls.probs.egg
    const nonHabitusMass = ls.probs.label + ls.probs.prep
    lifeStage = {
      flag: nonHabitusMass > immatureMass ? 'label_or_preparation' : 'immature',
      notAdult: Math.round(ls.notAdult * 1e4) / 1e4,
    }
  }
  const decision = routeImmatureLifeStage(ls.probs, ls.threshold, immatureBundle?.tauRoute)
  if (decision.action === 'skip') return { immatureId: null, lifeStage }
  if (decision.action === 'unsupported_egg') return { immatureId: decision.result, lifeStage }

  if (!immatureBundle || !immatureSess) {
    const headName = storedNameForRole(stored.files, 'immature-head')
    const hierName = storedNameForRole(stored.files, 'immature-hierarchy')
    const calName = storedNameForRole(stored.files, 'immature-calibrator')
    const taxName = storedNameForRole(stored.files, 'immature-taxonomy')
    if (!headName || !hierName || !calName || !taxName) return { immatureId: null, lifeStage }
    const dec = new TextDecoder()
    const hier = JSON.parse(dec.decode(await readModelBytes(baseUrl, stored, hierName))) as ImmatureHierarchyMeta
    const cal = JSON.parse(dec.decode(await readModelBytes(baseUrl, stored, calName))) as ImmatureCalibratorMeta
    const tax = JSON.parse(dec.decode(await readModelBytes(baseUrl, stored, taxName))) as ImmatureTaxonomyMeta
    immatureBundle = parseImmatureBundle(hier, cal, tax)
    immatureSess = await ort!.InferenceSession.create(await readModelBytes(baseUrl, stored, headName), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    })
  }

  const encoder = encoders.full!
  const x = new ort!.Tensor('float32', center70EncoderInput(img), [1, 3, 224, 224])
  const enc = await encoder.run({ [encoder.inputNames[0]]: x })
  const encOut = enc[encoder.outputNames[0]]
  const normFeat = l2NormalizeBioFeature(encOut.data as Float32Array)
  ;(encOut as { dispose?: () => void }).dispose?.()

  const hRes = await immatureSess.run({
    [immatureSess.inputNames[0]]: new ort!.Tensor('float32', normFeat, [1, normFeat.length]),
  })
  const hOut = hRes[immatureSess.outputNames[0]]
  try {
    return {
      immatureId: decodeImmatureLogits(hOut.data as Float32Array, immatureBundle, decision.stage, decision.routeScore),
      lifeStage,
    }
  } finally {
    ;(hOut as { dispose?: () => void }).dispose?.()
  }
}

async function handleInfer(req: InferRequest): Promise<RawInferenceOutput> {
  const t0 = performance.now()
  const stored = await readStored(req.baseUrl)
  await ensureModels(req.baseUrl, stored, req.kind)

  const img = {
    width: req.width,
    height: req.height,
    data: new Uint8ClampedArray(req.rgbaBuffer),
  }

  // 1. Wing detector
  const ortD = detectorOnGpu && gpuOrt ? gpuOrt : ort!
  const inp = detectorInput(img, req.orientation)
  const detRes = await detector!.run({
    [detector!.inputNames[0]]: new ortD.Tensor('float32', inp.x, [1, 3, 640, 640]),
  })
  const detOut = detRes[detector!.outputNames[0]]
  const protoOut = detRes[detector!.outputNames[1]]
  let masks
  try {
    masks = readDetectorMasks(detOut, protoOut, inp)
  } finally {
    ;(detOut as { dispose?: () => void })?.dispose?.()
    ;(protoOut as { dispose?: () => void })?.dispose?.()
  }
  const selected = selectMasks(applyP1aNms(masks))
  const uprightBoxes = extractUprightWingBoxes(selected, req.orientation)
  const activeHead = req.kind === 'full' ? fusionHead : legacyHead
  const override = Boolean(activeHead?.meta.full_photo_overrides?.includes(req.rawSha256))
  const { box, status, activeNormBox } = cropBoxForScope(uprightBoxes, img.width, img.height, req.scope, override)
  let square = letterboxCrop(img, box)
  let attnRecrop = false

  // 2. Optional M3 attention recrop on full model when detector had no wing mask in 'union' scope
  if (req.kind === 'full' && req.scope === 'union' && status === 'centre_crop_fallback' && dinoW1c && dinoW1cHasAttn) {
    let aOut: { data: unknown; dims: readonly number[]; dispose?: () => void } | undefined
    try {
      const aRes = await dinoW1c.run(
        { [dinoW1c.inputNames[0]]: new ort!.Tensor('float32', attnRecropInput(img, 336), [1, 3, 336, 336]) },
        ['cls_attn_map'],
      )
      aOut = aRes.cls_attn_map as typeof aOut
      if (aOut) {
        const gridN = aOut.dims[aOut.dims.length - 1]
        const recropBox = attnMapToRecropBbox(aOut.data as Float32Array, gridN, img.width, img.height)
        square = attnRecropSquare(img, recropBox, 224)
        attnRecrop = true
      }
    } catch {
      attnRecrop = false
    } finally {
      aOut?.dispose?.()
    }
  }

  // 3. Encoder(s) + unprioritized merged full_leaves
  const encoder = encoders[req.kind]!
  const encSize = encoderSizes[req.kind] ?? 224
  const encTensor =
    req.kind === 'small'
      ? new ort!.Tensor('float32', studentInput(square, 224, encSize), [1, 3, encSize, encSize])
      : new ort!.Tensor('float32', encoderInput(square), [1, 3, 224, 224])
  const encRes = await encoder.run({ [encoder.inputNames[0]]: encTensor })
  const encOut = encRes[encoder.outputNames[0]]
  const feature = Float32Array.from(encOut.data as Float32Array)
  ;(encOut as { dispose?: () => void }).dispose?.()

  let fullLeaves: [string, number][]
  let immatureId: ImmatureIdResult | null = null
  let lifeStage: LifeStageFlag | null = null
  let modelVersion = ''
  const embeddings: TaggedEmbedding[] = []
  const keep = (modelId: TaggedEmbedding['modelId'], feat: Float32Array) => {
    if (req.returnEmbeddings) embeddings.push({ modelId, vector: l2NormalizeBioFeature(feat) })
  }
  keep(req.kind === 'small' ? 'student_W2' : 'bioclip25h', feature)

  if (req.kind === 'small') {
    const mergedP = cosineHeadUnprioritized(legacyHead!, feature)
    fullLeaves = mergedLeafDistribution(legacyHead!, mergedP)
    const stName = storedNameForRole(stored.files, 'student')
    modelVersion = (stName && stored.files[stName]?.version) || 'small-W2-20261123'
  } else {
    const w1cFeeds = { [dinoW1c!.inputNames[0]]: new ort!.Tensor('float32', dinoW1cInput(square), [1, 3, 224, 224]) }
    const w1cHasPre384 = dinoW1c!.outputNames.includes('pre384')
    const cRes = w1cHasPre384 ? await dinoW1c!.run(w1cFeeds, ['pre384']) : await dinoW1c!.run(w1cFeeds)
    const cOut = cRes[w1cHasPre384 ? 'pre384' : dinoW1c!.outputNames[0]]
    const fW1c = Float32Array.from(cOut.data as Float32Array)
    ;(cOut as { dispose?: () => void }).dispose?.()

    const dRes = await dinoW1d!.run({
      [dinoW1d!.inputNames[0]]: new ort!.Tensor('float32', dinoW1dInput(square), [1, 3, 208, 208]),
    })
    const dOut = dRes[dinoW1d!.outputNames[0]]
    const fW1d = Float32Array.from(dOut.data as Float32Array)
    ;(dOut as { dispose?: () => void }).dispose?.()

    keep('w1c_dinov2', fW1c)
    keep('w1d_dinov3', fW1d)

    const hRes = await fusionHeadSess!.run({
      feat_bio: new ort!.Tensor('float32', feature, [1, feature.length]),
      feat_w1c: new ort!.Tensor('float32', fW1c, [1, fW1c.length]),
      feat_w1d: new ort!.Tensor('float32', fW1d, [1, fW1d.length]),
    })
    const oBio = hRes.logits_bio
    const oW1c = hRes.logits_w1c
    const oW1d = hRes.logits_w1d
    try {
      const mergedP = fuseBranchLogitsUnprioritized(fusionHead!, {
        bio: oBio.data as Float32Array,
        w1c: oW1c.data as Float32Array,
        w1d: oW1d.data as Float32Array,
      })
      fullLeaves = mergedLeafDistribution(fusionHead!, mergedP)
    } finally {
      ;(oBio as { dispose?: () => void })?.dispose?.()
      ;(oW1c as { dispose?: () => void })?.dispose?.()
      ;(oW1d as { dispose?: () => void })?.dispose?.()
    }
    const fmName = storedNameForRole(stored.files, 'fusion-v2-head-meta')
    modelVersion = (fmName && stored.files[fmName]?.version) || 'slot1-3bb-20261211'

    try {
      const imm = await maybeRunImmature(req.baseUrl, stored, img, feature)
      immatureId = imm.immatureId
      lifeStage = imm.lifeStage
    } catch {
      immatureId = null
      lifeStage = null
    }
  }

  return {
    source: 'local',
    modelKind: req.kind,
    modelVersion,
    endpointHost: null,
    scope: req.scope,
    fullLeaves,
    leafDistributionComplete: true,
    wingBox: activeNormBox,
    boxes: uprightBoxes,
    cropStatus: status,
    attnRecrop,
    immatureId,
    lifeStage,
    betaCal: req.kind === 'full' ? (fusionHead?.betaCal ?? null) : null,
    ...(req.returnEmbeddings ? { embeddings } : {}),
    ms: Math.round(performance.now() - t0),
  }
}

self.onmessage = async (ev: MessageEvent<InferRequest>) => {
  const msg = ev.data
  if (!msg || msg.type !== 'infer') return
  try {
    const result = await handleInfer(msg)
    self.postMessage({ id: msg.id, ok: true, result })
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
