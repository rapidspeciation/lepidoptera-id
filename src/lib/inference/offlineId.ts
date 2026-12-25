/**
 * Pure on-device preprocessing, wing-mask postprocessing, explicit CropScope box selection,
 * encoder/DINO/attention-recrop transforms, cosine & Slot 1 fusion heads, and ImmLep-v1 decoding.
 *
 * ZERO DOM calls — safe to run inside a dedicated Web Worker or Vitest Node/jsdom tests.
 */
import leafMerges6fa6ab78 from '../../../public/data/leaf_merges.json'
import { evalBetaDisplay, parseBetaDisplayCal } from './calibration'
import type { FileRole, StoredFileEntry } from './publicModels'
import type {
  BetaDisplayCal,
  BetaDisplayParams,
  CropScope,
  ImmatureGenusCandidate,
  ImmatureIdResult,
  ImmatureStage,
  ImmatureTriggeredResult,
  ImmatureUnsupportedStageResult,
  NormBox,
  RgbaImage,
  WingBox,
} from './types'

export const LEAF_MERGES_6FA6AB78: { head: string; count: number; merges: Record<string, string> } =
  leafMerges6fa6ab78

export const orientedSize = (w: number, h: number, o: number): [number, number] => (o >= 5 ? [h, w] : [w, h])

export function transformPoint(x: number, y: number, o: number): [number, number] {
  switch (o) {
    case 2:
      return [1 - x, y]
    case 3:
      return [1 - x, 1 - y]
    case 4:
      return [x, 1 - y]
    case 5:
      return [y, x]
    case 6:
      return [1 - y, x]
    case 7:
      return [1 - y, 1 - x]
    case 8:
      return [y, 1 - x]
    default:
      return [x, y]
  }
}

const pyRound = (x: number) => {
  const f = Math.floor(x)
  const d = x - f
  return d > 0.5 ? f + 1 : d < 0.5 ? f : f % 2 === 0 ? f : f + 1
}

// ---------------------------------------------------------------- 1. detector input

export interface DetectorInput {
  x: Float32Array
  gain: number
  padX: number
  padY: number
  rawW: number
  rawH: number
}

export function detectorInput(upright: RgbaImage, orientation: number, S = 640): DetectorInput {
  const [rawW, rawH] = orientedSize(upright.width, upright.height, orientation)
  const r = Math.min(S / rawH, S / rawW)
  const nw = pyRound(rawW * r)
  const nh = pyRound(rawH * r)
  const dw = (S - nw) / 2
  const dh = (S - nh) / 2
  const padX = pyRound(dw - 0.1)
  const padY = pyRound(dh - 0.1)
  const plane = S * S
  const x = new Float32Array(3 * plane).fill(114 / 255)
  const { width: UW, height: UH, data } = upright
  const at = (rx: number, ry: number) => {
    const [u, v] = transformPoint((rx + 0.5) / rawW, (ry + 0.5) / rawH, orientation)
    const ix = Math.min(UW - 1, Math.max(0, Math.floor(u * UW)))
    const iy = Math.min(UH - 1, Math.max(0, Math.floor(v * UH)))
    return (iy * UW + ix) * 4
  }
  const sx = rawW / nw
  const sy = rawH / nh
  const xs0 = new Int32Array(nw)
  const xs1 = new Int32Array(nw)
  const wx = new Float32Array(nw)
  for (let i = 0; i < nw; i++) {
    let f = (i + 0.5) * sx - 0.5
    if (f < 0) f = 0
    let i0 = Math.floor(f)
    if (i0 >= rawW - 1) {
      i0 = rawW - 1
      f = i0
    }
    xs0[i] = i0
    xs1[i] = Math.min(i0 + 1, rawW - 1)
    wx[i] = f - i0
  }
  for (let j = 0; j < nh; j++) {
    let f = (j + 0.5) * sy - 0.5
    if (f < 0) f = 0
    let j0 = Math.floor(f)
    if (j0 >= rawH - 1) {
      j0 = rawH - 1
      f = j0
    }
    const j1 = Math.min(j0 + 1, rawH - 1)
    const wy = f - j0
    for (let i = 0; i < nw; i++) {
      const a = at(xs0[i], j0)
      const b = at(xs1[i], j0)
      const c = at(xs0[i], j1)
      const d = at(xs1[i], j1)
      const t = (j + padY) * S + i + padX
      const w = wx[i]
      for (let ch = 0; ch < 3; ch++) {
        const top = data[a + ch] * (1 - w) + data[b + ch] * w
        const bot = data[c + ch] * (1 - w) + data[d + ch] * w
        x[ch * plane + t] = Math.round(top * (1 - wy) + bot * wy) / 255
      }
    }
  }
  return { x, gain: r, padX, padY, rawW, rawH }
}

// ---------------------------------------------------------------- 2. masks, upright boxes, and CropScope

export interface MaskRoi {
  x0: number
  y0: number
  w: number
  h: number
  data: Uint8Array
  area: number
}

export interface Mask {
  uid: string
  confidence: number
  bbox: [number, number, number, number]
  raster: Uint8Array
  fill: number
  clamp: number
  roi?: MaskRoi
}

const RASTER = 64

function fillExternalContours(m: Uint8Array, W: number, H: number): Uint8Array {
  const N = W * H
  const extBg = new Uint8Array(N)
  const queue = new Int32Array(N)
  let head = 0
  let tail = 0
  const push = (idx: number) => {
    if (!m[idx] && !extBg[idx]) {
      extBg[idx] = 1
      queue[tail++] = idx
    }
  }
  for (let c = 0; c < W; c++) {
    push(c)
    push((H - 1) * W + c)
  }
  for (let r = 1; r < H - 1; r++) {
    push(r * W)
    push(r * W + W - 1)
  }
  while (head < tail) {
    const cur = queue[head++]
    const cr = (cur / W) | 0
    const cc = cur - cr * W
    if (cr > 0) push(cur - W)
    if (cr + 1 < H) push(cur + W)
    if (cc > 0) push(cur - 1)
    if (cc + 1 < W) push(cur + 1)
  }
  const filled = new Uint8Array(N)
  for (let i = 0; i < N; i++) if (!extBg[i]) filled[i] = 1
  return filled
}

function cc8(m: Uint8Array, W: number, H: number) {
  const N = W * H
  const labels = new Int32Array(N)
  const queue = new Int32Array(N)
  const sizes = [0]
  const is2dList = [0]
  let cid = 0
  for (let idx = 0; idx < N; idx++) {
    if (!m[idx] || labels[idx]) continue
    cid++
    let head = 0
    let tail = 0
    queue[tail++] = idx
    labels[idx] = cid
    let minR = H
    let maxR = -1
    let minC = W
    let maxC = -1
    while (head < tail) {
      const cur = queue[head++]
      const cr = (cur / W) | 0
      const cc = cur - cr * W
      if (cr < minR) minR = cr
      if (cr > maxR) maxR = cr
      if (cc < minC) minC = cc
      if (cc > maxC) maxC = cc
      const r0 = cr > 0 ? cr - 1 : 0
      const r1 = cr + 1 < H ? cr + 1 : H - 1
      const c0 = cc > 0 ? cc - 1 : 0
      const c1 = cc + 1 < W ? cc + 1 : W - 1
      for (let nr = r0; nr <= r1; nr++) {
        const rowOff = nr * W
        for (let nc = c0; nc <= c1; nc++) {
          const ni = rowOff + nc
          if (m[ni] && !labels[ni]) {
            labels[ni] = cid
            queue[tail++] = ni
          }
        }
      }
    }
    sizes.push(tail)
    is2dList.push(maxR > minR && maxC > minC ? 1 : 0)
  }
  return { count: cid, labels, sizes, is2d: Uint8Array.from(is2dList) }
}

export function applyP3Roi(m: Uint8Array, W: number, H: number): Uint8Array {
  if (W <= 0 || H <= 0) return m
  const c1 = cc8(fillExternalContours(m, W, H), W, H)
  if (c1.count <= 1) return m
  const N = W * H
  const dil = new Uint8Array(N)
  for (let r = 0; r < H; r++) {
    const r0 = r > 0 ? r - 1 : 0
    const r1 = r + 1 < H ? r + 1 : H - 1
    for (let c = 0; c < W; c++) {
      if (m[r * W + c]) {
        dil[r * W + c] = 1
        continue
      }
      const c0 = c > 0 ? c - 1 : 0
      const c1x = c + 1 < W ? c + 1 : W - 1
      let hit = 0
      outer: for (let nr = r0; nr <= r1; nr++) {
        const off = nr * W
        for (let nc = c0; nc <= c1x; nc++) {
          if (m[off + nc]) {
            hit = 1
            break outer
          }
        }
      }
      if (hit) dil[r * W + c] = 1
    }
  }
  const clo = new Uint8Array(N)
  for (let r = 0; r < H; r++) {
    const r0 = r > 0 ? r - 1 : 0
    const r1 = r + 1 < H ? r + 1 : H - 1
    for (let c = 0; c < W; c++) {
      if (!dil[r * W + c]) continue
      const c0 = c > 0 ? c - 1 : 0
      const c1x = c + 1 < W ? c + 1 : W - 1
      let all = 1
      outer: for (let nr = r0; nr <= r1; nr++) {
        const off = nr * W
        for (let nc = c0; nc <= c1x; nc++) {
          if (!dil[off + nc]) {
            all = 0
            break outer
          }
        }
      }
      if (all) clo[r * W + c] = 1
    }
  }
  const c2 = cc8(fillExternalContours(clo, W, H), W, H)
  let bestId = 1
  let bestArea = -1
  let bestSz = -1
  for (let id = 1; id <= c2.count; id++) {
    const area = c2.is2d[id] ? c2.sizes[id] : 0
    if (area > bestArea || (area === bestArea && c2.sizes[id] > bestSz)) {
      bestArea = area
      bestSz = c2.sizes[id]
      bestId = id
    }
  }
  const out = new Uint8Array(N)
  for (let i = 0; i < N; i++) if (c2.labels[i] === bestId && clo[i]) out[i] = 1
  return out
}

function clampRuns(
  m: Uint8Array,
  W: number,
  _H: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  bbox: number[],
): number {
  const bw = x1 - x0 + 1
  const bh = y1 - y0 + 1
  let runs = 0
  const count = (len: number, get: (t: number) => number, min: number) => {
    let run = 0
    for (let t = 0; t <= len; t++) {
      if (t < len && get(t)) run++
      else {
        if (run >= min) runs++
        run = 0
      }
    }
  }
  const nearBorder = (v: number) => Math.min(Math.abs(v), Math.abs(1 - v)) <= 0.003
  if (!nearBorder(bbox[1])) count(bw, (t) => m[y0 * W + x0 + t], 0.12 * bw)
  if (!nearBorder(bbox[3])) count(bw, (t) => m[y1 * W + x0 + t], 0.12 * bw)
  if (!nearBorder(bbox[0])) count(bh, (t) => m[(y0 + t) * W + x0], 0.12 * bh)
  if (!nearBorder(bbox[2])) count(bh, (t) => m[(y0 + t) * W + x1], 0.12 * bh)
  return runs
}

export function readMasks(
  det: Float32Array,
  N: number,
  D: number,
  proto: Float32Array,
  P: number,
  inp: DetectorInput,
  minConf = 0.25,
  S = 640,
): Mask[] {
  const out: Mask[] = []
  const n = P * P
  const k = P / S
  const nm = D - 6
  if (
    !Number.isInteger(N) ||
    N < 0 ||
    !Number.isInteger(nm) ||
    nm <= 0 ||
    !Number.isInteger(P) ||
    P <= 0 ||
    !Number.isInteger(S) ||
    S <= 0 ||
    det.length !== N * D ||
    proto.length !== nm * n
  ) {
    throw new Error('detector-shape')
  }
  if (N === 0) return out
  const pm = new Float32Array(n)
  const cell = (v: number) => Math.min(Math.floor(Math.max(0, (v + 0.5) * k - 0.5)), P - 1)
  const { gain, padX, padY, rawW, rawH } = inp
  for (let i = 0; i < N; i++) {
    const score = det[i * D + 4]
    if (!(score >= minConf)) continue
    const x1 = det[i * D]
    const y1 = det[i * D + 1]
    const x2 = det[i * D + 2]
    const y2 = det[i * D + 3]
    const c0 = Math.max(0, Math.ceil(x1))
    const c1 = Math.min(S - 1, Math.ceil(x2) - 1)
    const r0 = Math.max(0, Math.ceil(y1))
    const r1 = Math.min(S - 1, Math.ceil(y2) - 1)
    if (!(c1 >= c0 && r1 >= r0)) continue
    const pr0 = cell(r0)
    const pr1 = Math.min(cell(r1) + 1, P - 1)
    const pc0 = cell(c0)
    const pc1 = Math.min(cell(c1) + 1, P - 1)
    for (let r = pr0; r <= pr1; r++) pm.fill(0, r * P + pc0, r * P + pc1 + 1)
    for (let c = 0; c < nm; c++) {
      const w = det[i * D + 6 + c]
      const off = c * n
      if (w === 0) continue
      for (let r = pr0; r <= pr1; r++) {
        for (let j = r * P + pc0, e = r * P + pc1; j <= e; j++) pm[j] += w * proto[off + j]
      }
    }
    const W = c1 - c0 + 1
    const H = r1 - r0 + 1
    let m: Uint8Array = new Uint8Array(W * H)
    const gx0 = new Int32Array(W)
    const gx1 = new Int32Array(W)
    const gwx = new Float32Array(W)
    for (let c = 0; c < W; c++) {
      let g = (c0 + c + 0.5) * k - 0.5
      if (g < 0) g = 0
      const a = Math.min(Math.floor(g), P - 1)
      gx0[c] = a
      gx1[c] = Math.min(a + 1, P - 1)
      gwx[c] = g - a
    }
    let count = 0
    for (let r = 0; r < H; r++) {
      let g = (r0 + r + 0.5) * k - 0.5
      if (g < 0) g = 0
      const a = Math.min(Math.floor(g), P - 1)
      const b = Math.min(a + 1, P - 1)
      const wy = g - a
      for (let c = 0; c < W; c++) {
        const wx = gwx[c]
        const v =
          (pm[a * P + gx0[c]] * (1 - wx) + pm[a * P + gx1[c]] * wx) * (1 - wy) +
          (pm[b * P + gx0[c]] * (1 - wx) + pm[b * P + gx1[c]] * wx) * wy
        if (v > 0) {
          m[r * W + c] = 1
          count++
        }
      }
    }
    if (count < 3) continue
    m = applyP3Roi(m, W, H)
    count = 0
    for (let j = 0; j < m.length; j++) count += m[j]
    if (count < 3) continue
    let mx0 = W
    let my0 = H
    let mx1 = -1
    let my1 = -1
    let edge = 0
    for (let r = 0; r < H; r++) {
      for (let c = 0; c < W; c++) {
        if (!m[r * W + c]) continue
        if (c < mx0) mx0 = c
        if (c > mx1) mx1 = c
        if (r < my0) my0 = r
        if (r > my1) my1 = r
        if (
          c === 0 ||
          r === 0 ||
          c === W - 1 ||
          r === H - 1 ||
          !m[r * W + c - 1] ||
          !m[r * W + c + 1] ||
          !m[(r - 1) * W + c] ||
          !m[(r + 1) * W + c]
        ) {
          edge++
        }
      }
    }
    const nx = (px: number) => Math.min(Math.max((px - padX) / gain, 0), rawW) / rawW
    const ny = (py: number) => Math.min(Math.max((py - padY) / gain, 0), rawH) / rawH
    const bbox: [number, number, number, number] = [nx(c0 + mx0), ny(r0 + my0), nx(c0 + mx1), ny(r0 + my1)]
    const area = Math.max(0, count - edge / 2 - 1) / (gain * gain * rawW * rawH)
    const boxArea = (bbox[2] - bbox[0]) * (bbox[3] - bbox[1])
    const raster = new Uint8Array(RASTER * RASTER)
    for (let row = 0; row < RASTER; row++) {
      const py = Math.round(((row + 0.5) / RASTER) * rawH * gain + padY) - r0
      if (py < 0 || py >= H) continue
      for (let col = 0; col < RASTER; col++) {
        const px = Math.round(((col + 0.5) / RASTER) * rawW * gain + padX) - c0
        if (px >= 0 && px < W && m[py * W + px]) raster[row * RASTER + col] = 1
      }
    }
    const rw = mx1 - mx0 + 1
    const rh = my1 - my0 + 1
    const tight = new Uint8Array(rw * rh)
    for (let r = 0; r < rh; r++) tight.set(m.subarray((my0 + r) * W + mx0, (my0 + r) * W + mx0 + rw), r * rw)
    out.push({
      uid: `p${String(i).padStart(3, '0')}`,
      confidence: score,
      bbox,
      raster,
      fill: boxArea ? area / boxArea : 0,
      clamp: clampRuns(m, W, H, mx0, my0, mx1, my1, bbox),
      roi: { x0: c0 + mx0, y0: r0 + my0, w: rw, h: rh, data: tight, area: count },
    })
  }
  return out
}

export function readDetectorMasks(
  det: { data: unknown; dims: readonly number[] } | undefined,
  proto: { data: unknown; dims: readonly number[] } | undefined,
  inp: DetectorInput,
  minConf = 0.25,
  S = 640,
): Mask[] {
  if (
    !det ||
    !proto ||
    det.dims.length !== 3 ||
    det.dims[0] !== 1 ||
    proto.dims.length !== 4 ||
    proto.dims[0] !== 1 ||
    proto.dims[1] !== det.dims[2] - 6 ||
    proto.dims[2] !== proto.dims[3] ||
    !(det.data instanceof Float32Array) ||
    !(proto.data instanceof Float32Array)
  ) {
    throw new Error('detector-shape')
  }
  return readMasks(det.data, det.dims[1], det.dims[2], proto.data, proto.dims[2], inp, minConf, S)
}

function rasterIoU(a: Uint8Array, b: Uint8Array): number {
  let inter = 0
  let ua = 0
  let ub = 0
  for (let i = 0; i < a.length; i++) {
    inter += a[i] & b[i]
    ua += a[i]
    ub += b[i]
  }
  const union = ua + ub - inter
  return union ? inter / union : 0
}

function roiIoU(a: MaskRoi, b: MaskRoi): number {
  const ox0 = Math.max(a.x0, b.x0)
  const oy0 = Math.max(a.y0, b.y0)
  const ox1 = Math.min(a.x0 + a.w, b.x0 + b.w)
  const oy1 = Math.min(a.y0 + a.h, b.y0 + b.h)
  if (ox1 <= ox0 || oy1 <= oy0) return 0
  let inter = 0
  const axOff = ox0 - a.x0
  const bxOff = ox0 - b.x0
  const ow = ox1 - ox0
  for (let y = oy0; y < oy1; y++) {
    const aRow = (y - a.y0) * a.w + axOff
    const bRow = (y - b.y0) * b.w + bxOff
    for (let dx = 0; dx < ow; dx++) inter += a.data[aRow + dx] & b.data[bRow + dx]
  }
  const union = a.area + b.area - inter
  return union > 0 ? inter / union : 0
}

function maskArea(m: Mask): number {
  if (m.roi) return m.roi.area
  let area = 0
  for (let i = 0; i < m.raster.length; i++) area += m.raster[i]
  return area
}

function maskIoU(a: Mask, b: Mask): number {
  return a.roi && b.roi ? roiIoU(a.roi, b.roi) : rasterIoU(a.raster, b.raster)
}

export function applyP1aNms(masks: Mask[], iouThr = 0.65, minConf = 0.25): Mask[] {
  const elig = masks.filter((m) => m.confidence >= minConf)
  if (elig.length <= 1) return masks
  const below = masks.filter((m) => m.confidence < minConf)
  elig.sort((a, b) => b.confidence - a.confidence || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))
  const kept: Mask[] = []
  for (const m of elig) {
    if (maskArea(m) <= 0) continue
    let drop = false
    for (const k of kept) {
      if (maskIoU(m, k) >= iouThr) {
        drop = true
        break
      }
    }
    if (!drop) kept.push(m)
  }
  return [...kept, ...below]
}

function artifact(mk: Mask): boolean {
  const w = Math.max(0, mk.bbox[2] - mk.bbox[0])
  const h = Math.max(0, mk.bbox[3] - mk.bbox[1])
  if (w && h && Math.max(w / h, h / w) >= 10 && mk.fill >= 0.8) return true
  if (mk.clamp >= 5 && mk.fill >= 0.85) return true
  return w * h >= 0.92 && mk.fill >= 0.9
}

function duplicate(a: Mask, b: Mask): boolean {
  let inter = 0
  let ua = 0
  let ub = 0
  for (let i = 0; i < a.raster.length; i++) {
    inter += a.raster[i] & b.raster[i]
    ua += a.raster[i]
    ub += b.raster[i]
  }
  const union = ua + ub - inter
  const iou = union ? inter / union : 0
  const ca = ua ? inter / ua : 0
  const cb = ub ? inter / ub : 0
  const hi = Math.max(ca, cb)
  const lo = Math.min(ca, cb)
  const ax = (a.bbox[0] + a.bbox[2]) / 2
  const ay = (a.bbox[1] + a.bbox[3]) / 2
  const bx = (b.bbox[0] + b.bbox[2]) / 2
  const by = (b.bbox[1] + b.bbox[3]) / 2
  const u = [
    Math.min(a.bbox[0], b.bbox[0]),
    Math.min(a.bbox[1], b.bbox[1]),
    Math.max(a.bbox[2], b.bbox[2]),
    Math.max(a.bbox[3], b.bbox[3]),
  ]
  const diag = Math.hypot(u[2] - u[0], u[3] - u[1])
  const centroid = diag ? Math.hypot(ax - bx, ay - by) / diag : 0
  const ratio = Math.min(ua, ub) > 0 ? Math.max(ua, ub) / Math.min(ua, ub) : Infinity
  return iou >= 0.88 || (hi >= 0.95 && lo >= 0.58 && centroid <= 0.24 && ratio <= 1.75)
}

export function selectMasks(masks: Mask[]): Mask[] {
  if (!masks.length) return []
  let bio = masks.filter((m) => !artifact(m))
  if (!bio.length) {
    bio = [masks.reduce((a, b) => (b.confidence > a.confidence || (b.confidence === a.confidence && b.uid > a.uid) ? b : a))]
  }
  let clusters = [...bio].sort((a, b) => (a.uid < b.uid ? -1 : 1)).map((m) => [m])
  for (let changed = true; changed; ) {
    changed = false
    outer: for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        if (clusters[i].every((a) => clusters[j].every((b) => duplicate(a, b)))) {
          clusters[i] = [...clusters[i], ...clusters[j]].sort((a, b) => (a.uid < b.uid ? -1 : 1))
          clusters = clusters.filter((_, k) => k !== j)
          changed = true
          break outer
        }
      }
    }
  }
  return clusters.map((cluster) => {
    const ordered = [...cluster].sort((a, b) => b.confidence - a.confidence || (a.uid < b.uid ? -1 : 1))
    const winner = ordered[0]
    if (winner.clamp >= 5) {
      const clean = ordered.slice(1).find((m) => m.clamp < 5)
      if (clean && winner.confidence - clean.confidence <= 0.15) return clean
    }
    return winner
  })
}

/**
 * Expose upright normalized individual wing boxes BEFORE computing union so the UI can draw
 * numbered wing overlays and re-infer on any single wing box offline identically to Server mode.
 */
export function extractUprightWingBoxes(selected: Mask[], orientation: number): WingBox[] {
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v))
  return selected
    .map((m, idx): WingBox => {
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -Infinity
      let y1 = -Infinity
      for (const [px, py] of [
        [m.bbox[0], m.bbox[1]],
        [m.bbox[2], m.bbox[1]],
        [m.bbox[2], m.bbox[3]],
        [m.bbox[0], m.bbox[3]],
      ]) {
        const [u, v] = transformPoint(px, py, orientation)
        x0 = Math.min(x0, u)
        y0 = Math.min(y0, v)
        x1 = Math.max(x1, u)
        y1 = Math.max(y1, v)
      }
      return {
        index: idx,
        box: [clamp01(x0), clamp01(y0), clamp01(x1), clamp01(y1)],
        confidence: m.confidence,
      }
    })
    .filter((w) => w.box[2] > w.box[0] && w.box[3] > w.box[1])
}

export function unionNormBoxes(boxes: readonly WingBox[]): NormBox | null {
  if (!boxes.length) return null
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const w of boxes) {
    x0 = Math.min(x0, w.box[0])
    y0 = Math.min(y0, w.box[1])
    x1 = Math.max(x1, w.box[2])
    y1 = Math.max(y1, w.box[3])
  }
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null
}

export type LocalCropStatus =
  | 'success'
  | 'centre_crop_fallback'
  | 'whole_image'
  | 'single_box'
  | 'reviewed_full_image_override'

/**
 * Resolve pixel crop box [x0, y0, x1, y1] for an explicit CropScope ('union' | number | 'whole').
 * Provides full parity with server `/predict_raw` (`auto`, `box=[x1,y1,x2,y2]`, `yolo=off`).
 */
export function cropBoxForScope(
  uprightBoxes: readonly WingBox[],
  W: number,
  H: number,
  scope: CropScope = 'union',
  override = false,
): { box: [number, number, number, number]; status: LocalCropStatus; activeNormBox: NormBox | null } {
  const toPixels = (nb: NormBox): [number, number, number, number] => [
    Math.max(0, Math.floor(nb[0] * W)),
    Math.max(0, Math.floor(nb[1] * H)),
    Math.min(W, Math.ceil(nb[2] * W)),
    Math.min(H, Math.ceil(nb[3] * H)),
  ]

  if (scope === 'whole') {
    return { box: [0, 0, W, H], status: 'whole_image', activeNormBox: null }
  }
  if (typeof scope === 'number') {
    const picked = uprightBoxes[scope]
    if (picked) {
      const px = toPixels(picked.box)
      if (px[2] > px[0] && px[3] > px[1]) {
        return { box: px, status: 'single_box', activeNormBox: picked.box }
      }
    }
    return { box: [0, 0, W, H], status: 'whole_image', activeNormBox: null }
  }
  if (override) {
    return { box: [0, 0, W, H], status: 'reviewed_full_image_override', activeNormBox: null }
  }
  const union = unionNormBoxes(uprightBoxes)
  if (!union) {
    const q = (1 - 0.9) / 2
    return {
      box: [
        Math.max(0, Math.floor(q * W)),
        Math.max(0, Math.floor(q * H)),
        Math.min(W, Math.ceil((1 - q) * W)),
        Math.min(H, Math.ceil((1 - q) * H)),
      ],
      status: 'centre_crop_fallback',
      activeNormBox: null,
    }
  }
  const px = toPixels(union)
  if (px[0] >= px[2] || px[1] >= px[3]) {
    return cropBoxForScope([], W, H, 'union', false)
  }
  return { box: px, status: 'success', activeNormBox: union }
}

// ---------------------------------------------------------------- 3. letterbox & encoder inputs

const PRECISION = 22

function coeffs(inSize: number, outSize: number) {
  const bicubic = (x: number) => {
    const a = -0.5
    x = Math.abs(x)
    if (x < 1) return ((a + 2) * x - (a + 3)) * x * x + 1
    if (x < 2) return (((x - 5) * x + 8) * x - 4) * a
    return 0
  }
  const scale = inSize / outSize
  const filterscale = Math.max(scale, 1)
  const support = 2 * filterscale
  const ksize = Math.ceil(support) * 2 + 1
  const bounds = new Int32Array(outSize * 2)
  const k = new Int32Array(outSize * ksize)
  const ww = new Float64Array(ksize)
  for (let xx = 0; xx < outSize; xx++) {
    const center = (xx + 0.5) * scale
    const ss = 1 / filterscale
    let xmin = Math.trunc(center - support + 0.5)
    if (xmin < 0) xmin = 0
    let xmax = Math.trunc(center + support + 0.5)
    if (xmax > inSize) xmax = inSize
    xmax -= xmin
    let total = 0
    for (let x = 0; x < xmax; x++) {
      const w = bicubic((x + xmin - center + 0.5) * ss)
      ww[x] = w
      total += w
    }
    for (let x = 0; x < ksize; x++) {
      const w = x < xmax && total !== 0 ? ww[x] / total : 0
      k[xx * ksize + x] =
        w < 0 ? Math.trunc(-0.5 + w * (1 << PRECISION)) : Math.trunc(0.5 + w * (1 << PRECISION))
    }
    bounds[xx * 2] = xmin
    bounds[xx * 2 + 1] = xmax
  }
  return { bounds, k, ksize }
}

const clip8 = (ss: number) => {
  const v = Math.floor(ss / (1 << PRECISION))
  return v < 0 ? 0 : v > 255 ? 255 : v
}

export function letterboxCrop(
  img: RgbaImage,
  box: [number, number, number, number],
  size = 224,
  pad = 128,
): Uint8Array {
  const cw = box[2] - box[0]
  const ch = box[3] - box[1]
  const edge = Math.max(cw, ch)
  const ox = Math.floor((edge - cw) / 2)
  const oy = Math.floor((edge - ch) / 2)
  const px = (x: number, y: number, c: number) => {
    const sx = x - ox
    const sy = y - oy
    if (sx < 0 || sy < 0 || sx >= cw || sy >= ch) return pad
    return img.data[((sy + box[1]) * img.width + sx + box[0]) * 4 + c]
  }
  if (edge === size) {
    const out = new Uint8Array(size * size * 3)
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) for (let c = 0; c < 3; c++) out[(y * size + x) * 3 + c] = px(x, y, c)
    return out
  }
  const h = coeffs(edge, size)
  const v = coeffs(edge, size)
  const ymin = v.bounds[0]
  const ymax = v.bounds[(size - 1) * 2] + v.bounds[(size - 1) * 2 + 1]
  const rows = ymax - ymin
  const tmp = new Uint8Array(rows * size * 3)
  for (let yy = 0; yy < rows; yy++) {
    const y = yy + ymin
    for (let xx = 0; xx < size; xx++) {
      const xmin = h.bounds[xx * 2]
      const xn = h.bounds[xx * 2 + 1]
      const kk = xx * h.ksize
      for (let c = 0; c < 3; c++) {
        let ss = 1 << (PRECISION - 1)
        for (let x = 0; x < xn; x++) ss += px(x + xmin, y, c) * h.k[kk + x]
        tmp[(yy * size + xx) * 3 + c] = clip8(ss)
      }
    }
  }
  const out = new Uint8Array(size * size * 3)
  for (let yy = 0; yy < size; yy++) {
    const y0 = v.bounds[yy * 2] - ymin
    const yn = v.bounds[yy * 2 + 1]
    const kk = yy * v.ksize
    for (let xx = 0; xx < size; xx++) {
      for (let c = 0; c < 3; c++) {
        let ss = 1 << (PRECISION - 1)
        for (let y = 0; y < yn; y++) ss += tmp[((y + y0) * size + xx) * 3 + c] * v.k[kk + y]
        out[(yy * size + xx) * 3 + c] = clip8(ss)
      }
    }
  }
  return out
}

const CLIP_MEAN = [0.48145466, 0.4578275, 0.40821073]
const CLIP_STD = [0.26862954, 0.26130258, 0.27577711]
const IMN_MEAN = [0.485, 0.456, 0.406]
const IMN_STD = [0.229, 0.224, 0.225]

export function encoderInput(rgb: Uint8Array, size = 224): Float32Array {
  const plane = size * size
  const x = new Float32Array(3 * plane)
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) x[c * plane + i] = (rgb[i * 3 + c] / 255 - CLIP_MEAN[c]) / CLIP_STD[c]
  }
  return x
}

export function resizeBilinear(
  x: Float32Array,
  channels: number,
  inH: number,
  inW: number,
  outH: number,
  outW: number,
): Float32Array {
  const out = new Float32Array(channels * outH * outW)
  const axis = (inSize: number, outSize: number) => {
    const i0 = new Int32Array(outSize)
    const i1 = new Int32Array(outSize)
    const w = new Float32Array(outSize)
    const scale = inSize / outSize
    for (let o = 0; o < outSize; o++) {
      const src = Math.max((o + 0.5) * scale - 0.5, 0)
      const a = Math.min(Math.floor(src), inSize - 1)
      i0[o] = a
      i1[o] = Math.min(a + 1, inSize - 1)
      w[o] = src - a
    }
    return { i0, i1, w }
  }
  const ys = axis(inH, outH)
  const xs = axis(inW, outW)
  for (let c = 0; c < channels; c++) {
    const src = c * inH * inW
    const dst = c * outH * outW
    for (let y = 0; y < outH; y++) {
      const r0 = src + ys.i0[y] * inW
      const r1 = src + ys.i1[y] * inW
      const wy = ys.w[y]
      for (let xx = 0; xx < outW; xx++) {
        const a = xs.i0[xx]
        const b = xs.i1[xx]
        const wx = xs.w[xx]
        const top = x[r0 + a] * (1 - wx) + x[r0 + b] * wx
        const bot = x[r1 + a] * (1 - wx) + x[r1 + b] * wx
        out[dst + y * outW + xx] = top * (1 - wy) + bot * wy
      }
    }
  }
  return out
}

export function dinoInput(rgb: Uint8Array, outSize = 224, size = 224): Float32Array {
  const inPlane = size * size
  if (outSize === size) {
    const x = new Float32Array(3 * inPlane)
    for (let i = 0; i < inPlane; i++) {
      const base = i * 3
      x[i] = (rgb[base] / 255 - IMN_MEAN[0]) / IMN_STD[0]
      x[inPlane + i] = (rgb[base + 1] / 255 - IMN_MEAN[1]) / IMN_STD[1]
      x[2 * inPlane + i] = (rgb[base + 2] / 255 - IMN_MEAN[2]) / IMN_STD[2]
    }
    return x
  }
  const x01 = new Float32Array(3 * inPlane)
  for (let i = 0; i < inPlane; i++) {
    const base = i * 3
    x01[i] = rgb[base] / 255
    x01[inPlane + i] = rgb[base + 1] / 255
    x01[2 * inPlane + i] = rgb[base + 2] / 255
  }
  const resized = resizeBilinear(x01, 3, size, size, outSize, outSize)
  const outPlane = outSize * outSize
  for (let c = 0; c < 3; c++) {
    const m = IMN_MEAN[c]
    const s = IMN_STD[c]
    const off = c * outPlane
    for (let i = 0; i < outPlane; i++) resized[off + i] = (resized[off + i] - m) / s
  }
  return resized
}

export const dinoW1cInput = (rgb: Uint8Array, size = 224): Float32Array => dinoInput(rgb, 224, size)
export const dinoW1dInput = (rgb: Uint8Array, size = 224, out = 208): Float32Array => dinoInput(rgb, out, size)

export const STUDENT_DEFAULT_SIZE = 182
const KNOWN_STUDENT_SIZES: Record<string, number> = {
  'student_W2_int8.onnx': 182,
  'student_SB_int8.onnx': 182,
  'student_L1_int8.onnx': 192,
}

export function studentSizeOf(f?: { input?: { size?: unknown } | null } | null, name?: string): number {
  const n = f?.input?.size
  return typeof n === 'number' && Number.isInteger(n) && n >= 32 && n <= 512
    ? n
    : ((name ? KNOWN_STUDENT_SIZES[name] : undefined) ?? STUDENT_DEFAULT_SIZE)
}

export function studentInput(rgb: Uint8Array, size = 224, out = STUDENT_DEFAULT_SIZE): Float32Array {
  return resizeBilinear(encoderInput(rgb, size), 3, size, size, out, out)
}

export function compositeRgbaOnBlack(img: RgbaImage): RgbaImage {
  const d = img.data
  let hasAlpha = false
  for (let i = 3; i < d.length; i += 4) {
    if (d[i] !== 255) {
      hasAlpha = true
      break
    }
  }
  if (!hasAlpha) return img
  const out = new Uint8ClampedArray(d.length)
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3]
    if (a === 255) {
      out[i] = d[i]
      out[i + 1] = d[i + 1]
      out[i + 2] = d[i + 2]
      out[i + 3] = 255
    } else if (a === 0) {
      out[i + 3] = 255
    } else {
      out[i] = Math.floor((d[i] * a + 127) / 255)
      out[i + 1] = Math.floor((d[i + 1] * a + 127) / 255)
      out[i + 2] = Math.floor((d[i + 2] * a + 127) / 255)
      out[i + 3] = 255
    }
  }
  return { width: img.width, height: img.height, data: out }
}

export function attnRecropInput(img: RgbaImage, size = 336): Float32Array {
  const opaque = compositeRgbaOnBlack(img)
  const rgb = letterboxCrop(opaque, [0, 0, opaque.width, opaque.height], size, 0)
  return dinoInput(rgb, size, size)
}

export function attnRecropSquare(img: RgbaImage, box: [number, number, number, number], size = 224): Uint8Array {
  const opaque = compositeRgbaOnBlack(img)
  return letterboxCrop(opaque, box, size, 0)
}

export function attnMapToRecropBbox(
  salMap: ArrayLike<number>,
  gridN: number,
  w: number,
  h: number,
  massFrac = 0.55,
  marginFrac = 0.15,
  minBoxFrac = 0.35,
): [number, number, number, number] {
  if (w <= 0 || h <= 0) return [0, 0, Math.max(0, w), Math.max(0, h)]
  if (gridN <= 0 || salMap.length < gridN * gridN) return [0, 0, w, h]
  const edge = Math.max(w, h)
  const ox = (edge - w) / 2
  const oy = (edge - h) / 2
  const u0 = ox / edge
  const u1 = (ox + w) / edge
  const v0 = oy / edge
  const v1 = (oy + h) / edge
  const validX = new Uint8Array(gridN)
  const validY = new Uint8Array(gridN)
  let anyX = false
  let anyY = false
  for (let i = 0; i < gridN; i++) {
    const g = (i + 0.5) / gridN
    if (g >= u0 && g <= u1) {
      validX[i] = 1
      anyX = true
    }
    if (g >= v0 && g <= v1) {
      validY[i] = 1
      anyY = true
    }
  }
  if (!anyX) validX.fill(1)
  if (!anyY) validY.fill(1)

  const N = gridN * gridN
  const validMask = new Uint8Array(N)
  const sal = new Float64Array(N)
  let tot = 0
  let validCount = 0
  for (let r = 0; r < gridN; r++) {
    const vy = validY[r]
    const off = r * gridN
    for (let c = 0; c < gridN; c++) {
      if (vy && validX[c]) {
        validMask[off + c] = 1
        const v = Number(salMap[off + c])
        sal[off + c] = v
        tot += v
        validCount++
      }
    }
  }
  if (!Number.isFinite(tot) || tot <= 1e-12 || validCount === 0) return [0, 0, w, h]

  const salNorm = new Float64Array(N)
  const flatVals = new Float64Array(validCount)
  let fi = 0
  for (let i = 0; i < N; i++) {
    if (validMask[i]) {
      const sn = sal[i] / tot
      salNorm[i] = sn
      flatVals[fi++] = sn
    }
  }
  flatVals.sort((a, b) => b - a)
  let csum = 0
  let idx = validCount
  for (let i = 0; i < validCount; i++) {
    csum += flatVals[i]
    if (csum >= massFrac) {
      idx = i
      break
    }
  }
  const kKeep = Math.max(1, Math.min(idx + 1, validCount))
  const thr = flatVals[kKeep - 1]

  const active = new Uint8Array(N)
  let bestVal = -1
  let peakIdx = 0
  for (let i = 0; i < N; i++) {
    if (validMask[i] && salNorm[i] >= thr) {
      active[i] = 1
      if (salNorm[i] > bestVal) {
        bestVal = salNorm[i]
        peakIdx = i
      }
    }
  }
  if (!active[peakIdx]) return [0, 0, w, h]

  const comp = new Uint8Array(N)
  const queue = new Int32Array(N)
  let head = 0
  let tail = 0
  comp[peakIdx] = 1
  queue[tail++] = peakIdx
  let minR = gridN
  let maxR = -1
  let minC = gridN
  let maxC = -1
  while (head < tail) {
    const cur = queue[head++]
    const r = (cur / gridN) | 0
    const c = cur - r * gridN
    if (r < minR) minR = r
    if (r > maxR) maxR = r
    if (c < minC) minC = c
    if (c > maxC) maxC = c
    const r0 = r > 0 ? r - 1 : 0
    const r1 = r + 1 < gridN ? r + 1 : gridN - 1
    const c0 = c > 0 ? c - 1 : 0
    const c1 = c + 1 < gridN ? c + 1 : gridN - 1
    for (let nr = r0; nr <= r1; nr++) {
      const rowOff = nr * gridN
      for (let nc = c0; nc <= c1; nc++) {
        const ni = rowOff + nc
        if (active[ni] && !comp[ni]) {
          comp[ni] = 1
          queue[tail++] = ni
        }
      }
    }
  }
  if (maxR < 0) return [0, 0, w, h]

  const sqX0 = minC / gridN
  const sqX1 = (maxC + 1) / gridN
  const sqY0 = minR / gridN
  const sqY1 = (maxR + 1) / gridN
  const px0 = Math.max(0, sqX0 * edge - ox)
  const px1 = Math.min(w, sqX1 * edge - ox)
  const py0 = Math.max(0, sqY0 * edge - oy)
  const py1 = Math.min(h, sqY1 * edge - oy)
  const bw = Math.max(1, px1 - px0)
  const bh = Math.max(1, py1 - py0)
  const cx = 0.5 * (px0 + px1)
  const cy = 0.5 * (py0 + py1)
  const bwF = Math.min(w, Math.max(bw * (1 + 2 * marginFrac), minBoxFrac * w))
  const bhF = Math.min(h, Math.max(bh * (1 + 2 * marginFrac), minBoxFrac * h))
  const fx0 = Math.max(0, Math.min(w - bwF, cx - 0.5 * bwF))
  const fy0 = Math.max(0, Math.min(h - bhF, cy - 0.5 * bhF))
  const fx1 = Math.min(w, fx0 + bwF)
  const fy1 = Math.min(h, fy0 + bhF)
  const ix0 = Math.floor(fx0)
  const iy0 = Math.floor(fy0)
  const ix1 = Math.min(w, Math.max(ix0 + 1, Math.ceil(fx1)))
  const iy1 = Math.min(h, Math.max(iy0 + 1, Math.ceil(fy1)))
  return [ix0, iy0, ix1, iy1]
}

// ---------------------------------------------------------------- 4. heads & unprioritized full_leaves

export interface FusionBranchMeta {
  name: string
  role: string
  input_size: number
  norm: string
  l2_normalize_input: boolean
  weight: number
  arch: string
  dim: number
  bottleneck: number
  residual_scale: number
  s: number
  ln_eps: number
  dtype: string
}

export interface HeadMeta {
  schema: string
  head_sha256: string
  compat_live_head_sha256?: string
  weights: string
  rows: number
  dim?: number
  K: number
  s?: number
  ln_eps?: number
  ln_w?: number[]
  ln_b?: number[]
  blend_mode?: 'prob'
  T_disp?: number
  branches?: FusionBranchMeta[]
  v3_11_beta_display_cal?: unknown
  species: string[]
  leaf2sp: number[]
  leaves?: string[]
  is_ssp?: string
  geo: string | null
  full_photo_overrides: string[]
}

export interface Head {
  meta: HeadMeta
  w: Uint16Array
  fusion?: { blendMode: 'prob'; tDisp: number; onnx: boolean; branches: { name: string; weight: number }[] } | null
  betaCal?: BetaDisplayCal | null
  rawRows: number
  old2new: Int32Array | null
  leaf2sp: Int32Array
}

let half: Float32Array | null = null
function halfTable(): Float32Array {
  if (half) return half
  half = new Float32Array(65536)
  for (let h = 0; h < 65536; h++) {
    const s = h & 0x8000 ? -1 : 1
    const e = (h >> 10) & 0x1f
    const f = h & 0x3ff
    half[h] = e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024)
  }
  return half
}

function erfApprox(x: number): number {
  const sign = x < 0 ? -1 : 1
  const ax = Math.abs(x)
  const t = 1 / (1 + 0.3275911 * ax)
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-ax * ax)
  return sign * y
}
const geluExact = (x: number) => 0.5 * x * (1 + erfApprox(x / Math.SQRT2))

function softmaxInPlace(arr: Float64Array): Float64Array {
  let max = -Infinity
  for (let i = 0; i < arr.length; i++) if (arr[i] > max) max = arr[i]
  let sum = 0
  for (let i = 0; i < arr.length; i++) {
    arr[i] = Math.exp(arr[i] - max)
    sum += arr[i]
  }
  for (let i = 0; i < arr.length; i++) arr[i] /= sum
  return arr
}

function speciesOfLeaf(leaf: string): string {
  const parts = leaf.split(' ')
  return parts.length >= 2 ? `${parts[0]} ${parts[1]}` : leaf
}

function resolveMerges(headSha?: string, compatSha?: string): Record<string, string> | null {
  if (headSha === LEAF_MERGES_6FA6AB78.head || compatSha === LEAF_MERGES_6FA6AB78.head) {
    return LEAF_MERGES_6FA6AB78.merges
  }
  return null
}

export function buildDisplaySpace(meta: HeadMeta) {
  const active = resolveMerges(meta.head_sha256, meta.compat_live_head_sha256)
  if (!active || !meta.leaves || meta.leaves.length !== meta.rows || !meta.leaves.some((lf) => Object.hasOwn(active, lf))) {
    return { meta, old2new: null as Int32Array | null, leaf2sp: Int32Array.from(meta.leaf2sp) }
  }
  const rawLeaves = meta.leaves
  const rawIndex = new Map<string, number>()
  for (let i = 0; i < rawLeaves.length; i++) rawIndex.set(rawLeaves[i], i)

  const old2new = new Int32Array(rawLeaves.length)
  const displayLeaves: string[] = []
  const displayIndex = new Map<string, number>()
  const displaySpNames: string[] = []

  for (let i = 0; i < rawLeaves.length; i++) {
    const lf = rawLeaves[i]
    const target = Object.hasOwn(active, lf) ? active[lf] : lf
    let j = displayIndex.get(target)
    if (j === undefined) {
      j = displayLeaves.length
      displayIndex.set(target, j)
      displayLeaves.push(target)
      const orig = rawIndex.get(target)
      displaySpNames.push(orig !== undefined ? meta.species[meta.leaf2sp[orig]] : speciesOfLeaf(target))
    }
    old2new[i] = j
  }

  const usedSp = new Set(displaySpNames)
  const displaySpecies = meta.species.filter((s) => usedSp.has(s))
  const spIdx = new Map<string, number>()
  for (let i = 0; i < displaySpecies.length; i++) spIdx.set(displaySpecies[i], i)
  const leaf2sp = new Int32Array(displayLeaves.length)
  for (let j = 0; j < displayLeaves.length; j++) leaf2sp[j] = spIdx.get(displaySpNames[j]) ?? 0

  return {
    meta: { ...meta, species: displaySpecies, leaf2sp: Array.from(leaf2sp), leaves: displayLeaves },
    old2new,
    leaf2sp,
  }
}

export function makeHead(meta: HeadMeta, weights: ArrayBuffer | null): Head {
  if (meta.K !== 1) throw new Error('head: K > 1 not supported')
  const space = buildDisplaySpace(meta)
  if (meta.schema === 'ithomiini-offline-fusion-head/2') {
    if (!meta.branches?.length || !meta.T_disp) throw new Error('fusion head v2 invalid')
    return {
      meta: space.meta,
      w: new Uint16Array(0),
      fusion: {
        blendMode: 'prob',
        tDisp: meta.T_disp,
        onnx: true,
        branches: meta.branches.map((b) => ({ name: b.name, weight: b.weight })),
      },
      betaCal: parseBetaDisplayCal(meta.v3_11_beta_display_cal),
      rawRows: meta.rows,
      old2new: space.old2new,
      leaf2sp: space.leaf2sp,
    }
  }
  const dim = meta.dim ?? 0
  if (!weights || weights.byteLength !== meta.rows * dim * 2) throw new Error('head weights: wrong size')
  return {
    meta: space.meta,
    w: new Uint16Array(weights),
    fusion: null,
    betaCal: null,
    rawRows: meta.rows,
    old2new: space.old2new,
    leaf2sp: space.leaf2sp,
  }
}

export function fuseBranchLogitsUnprioritized(
  head: Head,
  logitsByBranch: Record<string, ArrayLike<number>>,
): Float64Array {
  const { fusion, rawRows, old2new, leaf2sp } = head
  if (!fusion) throw new Error('fuseBranchLogits requires a fusion head')
  const n = rawRows
  const invT = 1 / fusion.tDisp
  const pMix = new Float64Array(n)
  for (const br of fusion.branches) {
    const lg = logitsByBranch[br.name]
    if (!lg || lg.length !== n) throw new Error(`missing logits for branch ${br.name}`)
    const buf = new Float64Array(n)
    for (let i = 0; i < n; i++) buf[i] = lg[i]
    const p = softmaxInPlace(buf)
    for (let i = 0; i < n; i++) pMix[i] += br.weight * p[i]
  }
  const zEff = new Float64Array(n)
  for (let i = 0; i < n; i++) zEff[i] = Math.log(Math.max(pMix[i], 1e-12)) * invT
  const rawP = softmaxInPlace(zEff)
  if (!old2new) return rawP
  const mergedP = new Float64Array(leaf2sp.length)
  for (let r = 0; r < n; r++) mergedP[old2new[r]] += rawP[r]
  return mergedP
}

export function cosineHeadUnprioritized(head: Head, vec: Float32Array): Float64Array {
  const { meta, w, rawRows, old2new, leaf2sp } = head
  const d = meta.dim!
  const lnEps = meta.ln_eps!
  const lnW = meta.ln_w!
  const lnB = meta.ln_b!
  const scale = meta.s!
  let norm = 0
  for (let i = 0; i < d; i++) norm += vec[i] * vec[i]
  norm = Math.sqrt(norm) || 1
  const f = new Float64Array(d)
  let mean = 0
  for (let i = 0; i < d; i++) {
    f[i] = vec[i] / norm
    mean += f[i]
  }
  mean /= d
  let v = 0
  for (let i = 0; i < d; i++) v += (f[i] - mean) ** 2
  const inv = 1 / Math.sqrt(v / d + lnEps)
  const x = new Float32Array(d)
  let xn = 0
  for (let i = 0; i < d; i++) {
    x[i] = (f[i] - mean) * inv * lnW[i] + lnB[i]
    xn += x[i] * x[i]
  }
  xn = Math.sqrt(xn) || 1
  for (let i = 0; i < d; i++) x[i] /= xn

  const tab = halfTable()
  const logits = new Float64Array(rawRows)
  let max = -Infinity
  for (let r = 0; r < rawRows; r++) {
    let s = 0
    const o = r * d
    for (let i = 0; i < d; i++) s += tab[w[o + i]] * x[i]
    const c = Math.min(Math.max(s, -1 + 1e-6), 1 - 1e-6) * scale
    logits[r] = c
    if (c > max) max = c
  }
  let total = 0
  for (let r = 0; r < rawRows; r++) {
    logits[r] = Math.exp(logits[r] - max)
    total += logits[r]
  }
  for (let r = 0; r < rawRows; r++) logits[r] /= total
  if (!old2new) return logits
  const mergedP = new Float64Array(leaf2sp.length)
  for (let r = 0; r < rawRows; r++) mergedP[old2new[r]] += logits[r]
  return mergedP
}

/** Emit unprioritized display-merged [leafName, probability] pairs matching the head labels. */
export function mergedLeafDistribution(head: Head, mergedP: Float64Array): [string, number][] {
  const labels = head.meta.leaves
  if (labels && labels.length === mergedP.length) {
    const out: [string, number][] = new Array(mergedP.length)
    for (let i = 0; i < mergedP.length; i++) out[i] = [labels[i], mergedP[i]]
    return out
  }
  const spAgg = new Float64Array(head.meta.species.length)
  for (let i = 0; i < mergedP.length; i++) spAgg[head.leaf2sp[i]] += mergedP[i]
  return head.meta.species.map((name, idx): [string, number] => [name, spAgg[idx]])
}

// ---------------------------------------------------------------- 5. ImmLep-v1 immature decoding

export const IMMATURE_MODEL_VERSION = 'immlep_v1_c1_s101_int8'
export const IMMATURE_TAU_ROUTE = 0.85
export const LIFESTAGE_CLASSES = ['adult', 'larva', 'pupa', 'egg', 'label', 'prep'] as const
export type LifeStageClass = (typeof LIFESTAGE_CLASSES)[number]
export type LifeStageProbs = readonly number[] | Record<LifeStageClass, number>

export interface ImmatureHierarchyMeta {
  schema: string
  n_leaves: number
  n_sp: number
  n_gen: number
  n_fam: number
  leaf_to_fam: number[]
  leaf_to_gen: number[]
  fam_to_gen_idx: Record<string, number[]>
  gen_to_sp_idx: Record<string, number[]>
}

export interface ImmatureCalibratorMeta {
  schema: string
  winning_method: string
  calibrator_params: { fam: BetaDisplayParams; gen: BetaDisplayParams; sp: BetaDisplayParams }
  cutoffs: { tau_sp: number; tau_gen: number; tau_fam: number }
  tau_route_star?: number
}

export interface ImmatureTaxonomyMeta {
  schema: string
  n_sp: number
  n_gen: number
  n_fam: number
  sp_names: string[]
  gen_names: string[]
  fam_names: string[]
  gen_to_fam_idx: number[]
}

export interface ImmatureBundle {
  nLeaves: number
  nSp: number
  nGen: number
  nFam: number
  leafToFam: Int32Array
  leafToGen: Int32Array
  famToGen: Int32Array[]
  genToSp: Int32Array[]
  spNames: string[]
  genNames: string[]
  famNames: string[]
  genToFamIdx: Int32Array
  calFam: BetaDisplayParams
  calGen: BetaDisplayParams
  calSp: BetaDisplayParams
  tauSp: number
  tauGen: number
  tauFam: number
  tauRoute: number
  modelVersion: string
  incompatibleLeaves: ReadonlySet<number>
  incompatibleGenera: ReadonlySet<number>
}

export function center70CropBox(W: number, H: number): [number, number, number, number] {
  const cw = Math.max(1, pyRound(W * 0.7))
  const ch = Math.max(1, pyRound(H * 0.7))
  const x0 = Math.floor((W - cw) / 2)
  const y0 = Math.floor((H - ch) / 2)
  return [x0, y0, x0 + cw, y0 + ch]
}

export function center70EncoderInput(img: RgbaImage, size = 224): Float32Array {
  const opaque = compositeRgbaOnBlack(img)
  return encoderInput(letterboxCrop(opaque, center70CropBox(opaque.width, opaque.height), size), size)
}

export function l2NormalizeBioFeature(feat: ArrayLike<number>): Float32Array {
  let sumSq = 0
  for (let i = 0; i < feat.length; i++) sumSq += feat[i] * feat[i]
  const denom = Math.max(Math.sqrt(sumSq), 1e-12)
  const out = new Float32Array(feat.length)
  for (let i = 0; i < feat.length; i++) out[i] = feat[i] / denom
  return out
}

export type ImmatureRouteDecision =
  | { action: 'run'; stage: ImmatureStage; routeScore: number }
  | { action: 'unsupported_egg'; result: ImmatureUnsupportedStageResult }
  | { action: 'skip'; result: null }

export function routeImmatureLifeStage(
  probs: LifeStageProbs,
  notAdultThreshold = 0.510004,
  tauRoute = IMMATURE_TAU_ROUTE,
): ImmatureRouteDecision {
  const vals = Array.isArray(probs)
    ? probs.map(Number)
    : LIFESTAGE_CLASSES.map((c) => Number((probs as Record<LifeStageClass, number>)[c]))
  if (vals.length !== LIFESTAGE_CLASSES.length || vals.some((v) => !Number.isFinite(v))) {
    throw new Error('immature route: invalid life-stage probs')
  }
  let topIdx = 0
  for (let i = 1; i < vals.length; i++) if (vals[i] > vals[topIdx]) topIdx = i
  const topClass = LIFESTAGE_CLASSES[topIdx]
  const routeScore = vals[1] + vals[2]
  const notAdult = 1 - vals[0]
  if ((topClass === 'larva' || topClass === 'pupa') && routeScore >= tauRoute) {
    return { action: 'run', stage: topClass, routeScore }
  }
  if (topClass === 'egg' && notAdult >= notAdultThreshold) {
    return {
      action: 'unsupported_egg',
      result: {
        triggered: false,
        stage: 'egg',
        decision_rank: 'unsupported_stage',
        model_version: IMMATURE_MODEL_VERSION,
        abstain_reason: 'unsupported_stage',
      },
    }
  }
  return { action: 'skip', result: null }
}

export function parseImmatureBundle(
  hier: ImmatureHierarchyMeta,
  cal: ImmatureCalibratorMeta,
  tax: ImmatureTaxonomyMeta,
): ImmatureBundle {
  const nLeaves = hier.n_leaves
  const nSp = hier.n_sp
  const nGen = hier.n_gen
  const nFam = hier.n_fam
  const famToGen = Array.from({ length: nFam }, (_, f) => Int32Array.from(hier.fam_to_gen_idx[String(f)] ?? []))
  const genToSp = Array.from({ length: nGen }, (_, g) => Int32Array.from(hier.gen_to_sp_idx[String(g)] ?? []))
  const leafToFam = Int32Array.from(hier.leaf_to_fam)
  const leafToGen = Int32Array.from(hier.leaf_to_gen)
  const incompatibleLeaves = new Set<number>()
  for (let i = 0; i < nLeaves; i++) {
    if (tax.sp_names[i].split(' ')[0] !== tax.gen_names[leafToGen[i]]) incompatibleLeaves.add(i)
  }
  const incompatibleGenera = new Set<number>()
  for (let g = 0; g < nGen; g++) {
    const leaves = genToSp[g]
    if (leaves.length > 0 && leaves.every((s) => incompatibleLeaves.has(s))) incompatibleGenera.add(g)
  }
  return {
    nLeaves,
    nSp,
    nGen,
    nFam,
    leafToFam,
    leafToGen,
    famToGen,
    genToSp,
    spNames: [...tax.sp_names],
    genNames: [...tax.gen_names],
    famNames: [...tax.fam_names],
    genToFamIdx: Int32Array.from(tax.gen_to_fam_idx),
    calFam: cal.calibrator_params.fam,
    calGen: cal.calibrator_params.gen,
    calSp: cal.calibrator_params.sp,
    tauSp: Number(cal.cutoffs.tau_sp),
    tauGen: Number(cal.cutoffs.tau_gen),
    tauFam: Number(cal.cutoffs.tau_fam),
    tauRoute: Number(cal.tau_route_star ?? IMMATURE_TAU_ROUTE),
    modelVersion: IMMATURE_MODEL_VERSION,
    incompatibleLeaves,
    incompatibleGenera,
  }
}

const round4 = (x: number) => Math.round(x * 1e4) / 1e4

export function decodeImmatureLogits(
  logits: ArrayLike<number>,
  bundle: ImmatureBundle,
  stage: ImmatureStage,
  routeScore: number,
): ImmatureTriggeredResult {
  const probs = new Float64Array(bundle.nLeaves)
  for (let i = 0; i < bundle.nLeaves; i++) probs[i] = logits[i]
  softmaxInPlace(probs)

  const famPAll = new Float64Array(bundle.nFam)
  const genPAll = new Float64Array(bundle.nGen)
  for (let i = 0; i < bundle.nLeaves; i++) {
    famPAll[bundle.leafToFam[i]] += probs[i]
    genPAll[bundle.leafToGen[i]] += probs[i]
  }
  let fRaw = 0
  for (let f = 1; f < bundle.nFam; f++) if (famPAll[f] > famPAll[fRaw]) fRaw = f
  const gcRaw = bundle.famToGen[fRaw]
  let gRaw = gcRaw[0]
  for (let i = 1; i < gcRaw.length; i++) if (genPAll[gcRaw[i]] > genPAll[gRaw]) gRaw = gcRaw[i]
  const scRaw = bundle.genToSp[gRaw]
  let sRaw = scRaw[0]
  for (let i = 1; i < scRaw.length; i++) if (probs[scRaw[i]] > probs[sRaw]) sRaw = scRaw[i]

  const probsCoh = new Float64Array(probs)
  for (const badLeaf of bundle.incompatibleLeaves) probsCoh[badLeaf] = 0
  const famPCoh = new Float64Array(bundle.nFam)
  const genPCoh = new Float64Array(bundle.nGen)
  for (let i = 0; i < bundle.nLeaves; i++) {
    famPCoh[bundle.leafToFam[i]] += probsCoh[i]
    genPCoh[bundle.leafToGen[i]] += probsCoh[i]
  }
  const orderG = Array.from({ length: bundle.nGen }, (_, i) => i).sort((a, b) => genPCoh[b] - genPCoh[a] || a - b)

  if (bundle.incompatibleLeaves.has(sRaw)) {
    const top3: ImmatureGenusCandidate[] = []
    for (const g of orderG) {
      if (bundle.incompatibleGenera.has(g)) continue
      top3.push({
        name: bundle.genNames[g],
        family: bundle.famNames[bundle.genToFamIdx[g]],
        prob: round4(evalBetaDisplay(genPCoh[g], bundle.calGen)),
        raw_prob: round4(genPCoh[g]),
      })
      if (top3.length >= 3) break
    }
    return {
      triggered: true,
      stage,
      route_score: round4(routeScore),
      decision_rank: 'abstain',
      family: null,
      genus: null,
      species: null,
      top3_genera: top3,
      cutoffs: { species: bundle.tauSp, genus: bundle.tauGen, family: bundle.tauFam },
      model_version: bundle.modelVersion,
      abstain_reason: 'inconsistent_taxonomy',
    }
  }

  let fStar = 0
  for (let f = 1; f < bundle.nFam; f++) if (famPCoh[f] > famPCoh[fStar]) fStar = f
  const gc = bundle.famToGen[fStar]
  let gStar = gc[0]
  for (let i = 1; i < gc.length; i++) if (genPCoh[gc[i]] > genPCoh[gStar]) gStar = gc[i]
  const sc = bundle.genToSp[gStar]
  let sStar = sc[0]
  for (let i = 1; i < sc.length; i++) if (probsCoh[sc[i]] > probsCoh[sStar]) sStar = sc[i]

  const pf = evalBetaDisplay(famPCoh[fStar], bundle.calFam)
  const pg = Math.min(evalBetaDisplay(genPCoh[gStar], bundle.calGen), pf)
  const ps = Math.min(evalBetaDisplay(probsCoh[sStar], bundle.calSp), pg)

  const top3: ImmatureGenusCandidate[] = []
  if (!bundle.incompatibleGenera.has(gStar)) {
    top3.push({
      name: bundle.genNames[gStar],
      family: bundle.famNames[bundle.genToFamIdx[gStar]],
      prob: round4(pg),
      raw_prob: round4(genPCoh[gStar]),
    })
  }
  for (const g of orderG) {
    if (g === gStar || bundle.incompatibleGenera.has(g)) continue
    top3.push({
      name: bundle.genNames[g],
      family: bundle.famNames[bundle.genToFamIdx[g]],
      prob: round4(evalBetaDisplay(genPCoh[g], bundle.calGen)),
      raw_prob: round4(genPCoh[g]),
    })
    if (top3.length >= 3) break
  }

  const base = {
    triggered: true as const,
    stage,
    route_score: round4(routeScore),
    family: { name: bundle.famNames[fStar], prob: round4(pf), raw_prob: round4(famPCoh[fStar]) },
    genus: { name: bundle.genNames[gStar], prob: round4(pg), raw_prob: round4(genPCoh[gStar]) },
    species: { name: bundle.spNames[sStar], prob: round4(ps), raw_prob: round4(probsCoh[sStar]) },
    top3_genera: top3,
    cutoffs: { species: bundle.tauSp, genus: bundle.tauGen, family: bundle.tauFam },
    model_version: bundle.modelVersion,
  }
  if (ps >= bundle.tauSp) return { ...base, decision_rank: 'species', abstain_reason: null }
  if (pg >= bundle.tauGen) return { ...base, decision_rank: 'genus', abstain_reason: null }
  if (pf >= bundle.tauFam) return { ...base, decision_rank: 'family', abstain_reason: null }
  return { ...base, decision_rank: 'abstain', abstain_reason: 'below_family_threshold' }
}

export interface LifeStageHead {
  dim: number
  hidden: number
  temperature: number
  thresholdNotAdult: number
  mu: Float32Array
  sd: Float32Array
  b0: Float32Array
  b1: Float32Array
  w0: Uint16Array
  w1: Uint16Array
}

export function parseLifeStageHead(buf: ArrayBuffer): LifeStageHead {
  if (buf.byteLength < 8) throw new Error('lifestage head truncated')
  const u8 = new Uint8Array(buf)
  if (u8[0] !== 0x4c || u8[1] !== 0x53 || u8[2] !== 0x31 || u8[3] !== 0x00) {
    throw new Error('lifestage head bad magic')
  }
  const view = new DataView(buf)
  const hdrLen = view.getUint32(4, true)
  const payloadStart = 8 + hdrLen
  const hdr = JSON.parse(new TextDecoder().decode(u8.subarray(8, payloadStart))) as Record<string, unknown>
  const dim = Number(hdr.dim)
  const hidden = Number(hdr.hidden)
  const temperature = Number(hdr.temperature)
  const thresholdNotAdult = Number(hdr.threshold_not_adult)
  const nCls = LIFESTAGE_CLASSES.length
  const payloadBuf = payloadStart % 4 === 0 ? buf : buf.slice(payloadStart)
  let off = payloadStart % 4 === 0 ? payloadStart : 0
  const takeF32 = (len: number) => {
    const arr = new Float32Array(payloadBuf, off, len)
    off += len * 4
    return arr
  }
  const takeU16 = (len: number) => {
    const arr = new Uint16Array(payloadBuf, off, len)
    off += len * 2
    return arr
  }
  return {
    dim,
    hidden,
    temperature,
    thresholdNotAdult,
    mu: takeF32(dim),
    sd: takeF32(dim),
    b0: takeF32(hidden),
    b1: takeF32(nCls),
    w0: takeU16(hidden * dim),
    w1: takeU16(nCls * hidden),
  }
}

export function runLifeStageHead(head: LifeStageHead, feat: Float32Array) {
  const { dim, hidden, mu, sd, b0, b1, w0, w1, temperature, thresholdNotAdult } = head
  const unit = l2NormalizeBioFeature(feat)
  const z = new Float64Array(dim)
  for (let j = 0; j < dim; j++) z[j] = (unit[j] - mu[j]) / sd[j]
  const tab = halfTable()
  const h = new Float64Array(hidden)
  for (let i = 0; i < hidden; i++) {
    let s = b0[i]
    const row = i * dim
    for (let j = 0; j < dim; j++) s += tab[w0[row + j]] * z[j]
    h[i] = geluExact(s)
  }
  const nCls = LIFESTAGE_CLASSES.length
  const logits = new Float64Array(nCls)
  const invT = 1 / temperature
  for (let k = 0; k < nCls; k++) {
    let s = b1[k]
    const row = k * hidden
    for (let i = 0; i < hidden; i++) s += tab[w1[row + i]] * h[i]
    logits[k] = s * invT
  }
  softmaxInPlace(logits)
  return {
    probs: {
      adult: logits[0],
      larva: logits[1],
      pupa: logits[2],
      egg: logits[3],
      label: logits[4],
      prep: logits[5],
    },
    notAdult: 1 - logits[0],
    threshold: thresholdNotAdult,
  }
}

export function storedNameForRole(files: Record<string, StoredFileEntry> | null | undefined, role: FileRole): string | null {
  if (!files) return null
  return Object.keys(files).find((n) => files[n].role === role) ?? null
}

export function partKey(name: string, partIndex: number, slot?: string): string {
  return `models/${name}?part=${partIndex}${slot ? `&v=${slot}` : ''}`
}

export function pieceKey(name: string, partIndex: number, slot: string | undefined, pieceIndex: number): string {
  return `${partKey(name, partIndex, slot)}&piece=${pieceIndex}`
}
