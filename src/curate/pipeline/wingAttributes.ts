/**
 * Side of the specimen, place of each wing and the turn that sets the photo upright.
 * The Field Mode wing detector finds the wings, a small classifier reads one masked crop per wing.
 */
import type { NormBox } from '../../lib/inference/types'
import type { Point, WingAttributes, WingFound, WingPosition } from '../types'
import { normTurn, turnBox, turnImage, turnPoint, type Rgba, type Turn } from './image'
import { outline } from './masks'
import { firstOut, floats, type RunModel, type TensorLike } from './modelRun'

export const WING_DETECTOR = 'wing_seg_s2.onnx'
export const WING_CLASSIFIER = 'wing_side_cls.onnx'
/** Longest side the crop chain was measured with. */
export const WING_EDGE = 1600
export const WING = {
  conf: 0.25, nmsIou: 0.6, maxWings: 8, detSize: 640, cropSize: 192, cropMargin: 1.15, maskLogit: -1.5, grey: 114,
  wingMin: 0.5, lo: 0.05, hi: 0.95, logitScale: 1.7,
  /** A turn is given only by this many wings, this sure. Fewer wings, or a side view, say nothing about it. */
  turnWings: 3, turnSure: 0.9,
} as const
const OUTPUTS = 7

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z))
const logSoftmax = (v: readonly number[]) => {
  const m = Math.max(...v)
  const s = Math.log(v.reduce((a, x) => a + Math.exp(x - m), 0)) + m
  return v.map((x) => x - s)
}

/** Triangle filter, widened when shrinking, as the reference letterbox uses. RGB only. */
export function shrink(img: Rgba, nw: number, nh: number): Uint8Array {
  const pass = (src: ArrayLike<number>, stride: number, sw: number, sh: number, across: boolean, out: number): Uint8Array => {
    const inSize = across ? sw : sh
    const scale = inSize / out
    const support = Math.max(scale, 1)
    const W = across ? out : sw
    const lines = across ? sh : sw
    const dst = new Uint8Array(W * (across ? sh : out) * 3)
    for (let o = 0; o < out; o++) {
      const center = (o + 0.5) * scale
      const lo = Math.max(Math.trunc(center - support + 0.5), 0)
      const hi = Math.min(Math.trunc(center + support + 0.5), inSize)
      const ws = Array.from({ length: hi - lo }, (_, k) => Math.max(0, 1 - Math.abs((lo + k - center + 0.5) / support)))
      const total = ws.reduce((a, b) => a + b, 0) || 1
      for (let l = 0; l < lines; l++) {
        const t = (across ? l * W + o : o * W + l) * 3
        for (let c = 0; c < 3; c++) {
          let sum = 0
          for (let k = 0; k < ws.length; k++) sum += src[(across ? l * sw + lo + k : (lo + k) * sw + l) * stride + c] * ws[k]
          dst[t + c] = Math.min(255, Math.max(0, Math.round(sum / total)))
        }
      }
    }
    return dst
  }
  return pass(pass(img.data, 4, img.width, img.height, true, nw), 3, nw, img.height, false, nh)
}

interface Frame { r: number; px: number; py: number }
function letterbox(img: Rgba): Frame & { x: Float32Array } {
  const S = WING.detSize
  const r = Math.min(S / img.width, S / img.height)
  const [nw, nh] = [Math.max(1, Math.round(img.width * r)), Math.max(1, Math.round(img.height * r))]
  const [px, py] = [Math.round((S - nw) / 2 - 0.1), Math.round((S - nh) / 2 - 0.1)]
  const small = shrink(img, nw, nh)
  const plane = S * S
  const x = new Float32Array(3 * plane).fill(WING.grey / 255)
  for (let y = 0; y < nh; y++) for (let i = 0; i < nw; i++) for (let c = 0; c < 3; c++) {
    x[c * plane + (y + py) * S + i + px] = small[(y * nw + i) * 3 + c] / 255
  }
  return { x, r, px, py }
}

type Box = [number, number, number, number]
const iou = (a: Box, b: Box) => {
  const i = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
  return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i + 1e-9)
}

interface Found { box: Box; mask: Float32Array }
function findWings(det: TensorLike, proto: TensorLike, f: Frame, W: number, H: number): { wings: Found[]; P: number } {
  const [d, p] = [floats(det), floats(proto)]
  const [N, D, P] = [det.dims[1], det.dims[2], proto.dims[2]]
  const coefs = D - 6
  if (coefs !== proto.dims[1]) throw new Error('detector-shape')
  const rows = Array.from({ length: N }, (_, i) => i).filter((i) => d[i * D + 4] >= WING.conf).sort((a, b) => d[b * D + 4] - d[a * D + 4])
  const kept: { i: number; box: Box }[] = []
  for (const i of rows) {
    const box = [d[i * D], d[i * D + 1], d[i * D + 2], d[i * D + 3]] as Box
    if (kept.every((k) => iou(k.box, box) < WING.nmsIou)) kept.push({ i, box })
    if (kept.length === WING.maxWings) break
  }
  const wings = kept.map(({ i, box }): Found => {
    const mask = new Float32Array(P * P)
    for (let c = 0; c < coefs; c++) {
      const w = d[i * D + 6 + c]
      for (let j = 0; j < mask.length; j++) mask[j] += w * p[c * mask.length + j]
    }
    return { mask, box: [Math.max(0, (box[0] - f.px) / f.r), Math.max(0, (box[1] - f.py) / f.r), Math.min(W, (box[2] - f.px) / f.r), Math.min(H, (box[3] - f.py) / f.r)] }
  })
  return { wings, P }
}

function largestBlob(m: Uint8Array, w: number): Uint8Array {
  const label = new Int32Array(m.length)
  const stack: number[] = []
  let [best, bestSize, cur] = [0, 0, 0]
  for (let s = 0; s < m.length; s++) {
    if (!m[s] || label[s]) continue
    let size = 0
    label[s] = ++cur
    stack.push(s)
    while (stack.length) {
      const p = stack.pop()!
      size++
      const x = p % w
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w]) if (q >= 0 && q < m.length && m[q] && !label[q]) { label[q] = cur; stack.push(q) }
    }
    if (size > bestSize) { bestSize = size; best = cur }
  }
  return label.map((l) => (best && l === best ? 1 : 0)) as unknown as Uint8Array
}

/** Writes the wing alone on grey into `dst`, and gives the centre of its mask in photo pixels. */
function wingCrop(img: Rgba, wing: Found, f: Frame, P: number, dst: Float32Array): [number, number] {
  const { cropSize: S, grey } = WING
  const [x1, y1, x2, y2] = wing.box
  const side = WING.cropMargin * Math.max(x2 - x1, y2 - y1, 1)
  const [ox, oy, step, k] = [(x1 + x2) / 2 - side / 2, (y1 + y2) / 2 - side / 2, side / S, P / WING.detSize]
  const raw = new Uint8Array(S * S)
  const grid = (v: number) => Math.min(P - 1, Math.max(0, v * k - 0.5))
  for (let yi = 0; yi < S; yi++) {
    const y = oy + (yi + 0.5) * step
    if (y < y1 || y > y2) continue
    const gy = grid(y * f.r + f.py)
    const [r0, r1, wy] = [Math.floor(gy) * P, Math.min(Math.floor(gy) + 1, P - 1) * P, gy % 1]
    for (let xi = 0; xi < S; xi++) {
      const x = ox + (xi + 0.5) * step
      if (x < x1 || x > x2) continue
      const gx = grid(x * f.r + f.px)
      const [c0, c1, wx] = [Math.floor(gx), Math.min(Math.floor(gx) + 1, P - 1), gx % 1]
      const m = wing.mask
      const z = (m[r0 + c0] * (1 - wx) + m[r0 + c1] * wx) * (1 - wy) + (m[r1 + c0] * (1 - wx) + m[r1 + c1] * wx) * wy
      if (z > WING.maskLogit) raw[yi * S + xi] = 1
    }
  }
  const mask = largestBlob(raw, S)
  const { width: W, height: H, data } = img
  const pixel = (x: number, y: number, c: number) => (x < 0 || x >= W || y < 0 || y >= H ? grey : data[(y * W + x) * 4 + c])
  let [sx, sy, n] = [0, 0, 0]
  for (let t = 0; t < S * S; t++) {
    const [xi, yi] = [t % S, (t / S) | 0]
    if (mask[t]) { sx += xi; sy += yi; n++ }
    for (let c = 0; c < 3; c++) {
      if (!mask[t]) { dst[c * S * S + t] = grey / 255; continue }
      let sum = 0
      for (const dy of [-0.25, 0.25]) for (const dx of [-0.25, 0.25]) {
        const [fx, fy] = [ox + (xi + 0.5 + dx) * step - 0.5, oy + (yi + 0.5 + dy) * step - 0.5]
        const [x0, y0] = [Math.floor(fx), Math.floor(fy)]
        const [wx, wy] = [fx - x0, fy - y0]
        sum += (pixel(x0, y0, c) * (1 - wx) + pixel(x0 + 1, y0, c) * wx) * (1 - wy) + (pixel(x0, y0 + 1, c) * (1 - wx) + pixel(x0 + 1, y0 + 1, c) * wx) * wy
      }
      dst[c * S * S + t] = Math.min(255, Math.floor(sum / 4 + 0.5)) / 255
    }
  }
  return n ? [ox + (sx / n + 0.5) * step, oy + (sy / n + 0.5) * step] : [(x1 + x2) / 2, (y1 + y2) / 2]
}

/**
 * Outline and size of a wing. The crop for the classifier takes a wider mask on purpose, so this one uses the
 * detector's own limit of zero instead.
 */
function wingMask(img: Rgba, wing: Found, f: Frame, P: number): { polygon: Point[]; areaShare: number } | null {
  const [x0, y0] = [Math.floor(wing.box[0]), Math.floor(wing.box[1])]
  const [w, h] = [Math.ceil(wing.box[2]) - x0, Math.ceil(wing.box[3]) - y0]
  if (w < 2 || h < 2) return null
  const k = P / WING.detSize
  const grid = (v: number) => Math.min(P - 1, Math.max(0, v * k - 0.5))
  const raw = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    const gy = grid((y0 + y + 0.5) * f.r + f.py)
    const [r0, r1, wy] = [Math.floor(gy) * P, Math.min(Math.floor(gy) + 1, P - 1) * P, gy % 1]
    for (let x = 0; x < w; x++) {
      const gx = grid((x0 + x + 0.5) * f.r + f.px)
      const [c0, c1, wx] = [Math.floor(gx), Math.min(Math.floor(gx) + 1, P - 1), gx % 1]
      const m = wing.mask
      if ((m[r0 + c0] * (1 - wx) + m[r0 + c1] * wx) * (1 - wy) + (m[r1 + c0] * (1 - wx) + m[r1 + c1] * wx) * wy > 0) raw[y * w + x] = 1
    }
  }
  return maskShape(largestBlob(raw, w), w, x0, y0, img.width, img.height)
}
export function maskShape(mask: Uint8Array, w: number, x0: number, y0: number, W: number, H: number): { polygon: Point[]; areaShare: number } | null {
  let n = 0
  for (const v of mask) n += v
  if (!n) return null
  const round = (v: number) => Math.round(v * 1e4) / 1e4
  return { polygon: outline(Uint8Array.from(mask), w, 1.5).map(([x, y]): Point => [round((x0 + x) / W), round((y0 + y) / H)]), areaShare: n / (W * H) }
}

/** The same wing once the photo is turned clockwise. */
export const turnWing = (w: WingFound, clockwise: number): WingFound =>
  ({ ...w, box: turnBox(w.box, clockwise), ...(w.polygon ? { polygon: w.polygon.map((p) => turnPoint(p, clockwise)) } : {}) })

export interface WingReading {
  box: NormBox
  /** Centre of the wing itself, as shares of the photo. */
  center: [number, number]
  /** Raw outputs: dorsal, forewing, wing, then the four turns. */
  logits: readonly number[]
  polygon?: Point[]
  areaShare?: number
}

/** The verdict of a photo from its wings. */
export function decideWings(readings: readonly WingReading[]): WingAttributes {
  const wings = readings.filter((w) => sigmoid(w.logits[2]) >= WING.wingMin)
  if (!wings.length) return { side: 'unsure', pDorsal: null, wings: [], turn: null }
  const votes = [0, 0, 0, 0]
  for (const w of wings) logSoftmax(w.logits.slice(3, 7)).forEach((v, k) => { votes[k] += v })
  const k = votes.indexOf(Math.max(...votes))
  const sure = Math.exp(logSoftmax(votes)[k]) >= WING.turnSure
  const turned = wings.map((w, i) => {
    const [x] = turnBox([w.center[0], w.center[1], w.center[0], w.center[1]], k * 90)
    return { i, x, box: turnBox(w.box, k * 90), fore: sigmoid(w.logits[1]) >= 0.5 }
  }).sort((a, b) => a.x - b.x)
  const [fore, hind] = [turned.filter((w) => w.fore), turned.filter((w) => !w.fore)]
  const position = new Map<number, WingPosition>()
  let middle: number | null = null
  if (fore.length >= 2) {
    const [l, r] = [fore[0], fore[fore.length - 1]]
    position.set(l.i, 'forewing_left').set(r.i, 'forewing_right')
    middle = (l.box[2] + r.box[0]) / 2
  } else if (fore.length === 1) {
    // The mass of a lone forewing leans away from the body.
    const left = fore[0].x < (fore[0].box[0] + fore[0].box[2]) / 2
    position.set(fore[0].i, left ? 'forewing_left' : 'forewing_right')
    middle = left ? fore[0].box[2] : fore[0].box[0]
  }
  if (hind.length >= 2) position.set(hind[0].i, 'hindwing_left').set(hind[hind.length - 1].i, 'hindwing_right')
  else if (hind.length === 1 && middle !== null) position.set(hind[0].i, hind[0].x < middle ? 'hindwing_left' : 'hindwing_right')

  const share = (list: readonly { i: number }[]) => sigmoid(WING.logitScale * list.reduce((n, w) => n + wings[w.i].logits[0], 0) / list.length)
  const call = (p: number) => (p >= WING.hi ? 'dorsal' as const : p <= WING.lo ? 'ventral' as const : 'unsure' as const)
  const pDorsal = share(turned)
  const [f, h] = [fore.length ? call(share(fore)) : 'unsure', hind.length ? call(share(hind)) : 'unsure']
  return {
    side: f !== 'unsure' && h !== 'unsure' && f !== h ? 'mixed' : call(pDorsal),
    pDorsal,
    wings: wings.map((w, i) => ({ box: w.box, position: position.get(i) ?? null, pDorsal: sigmoid(w.logits[0]), pForewing: sigmoid(w.logits[1]), ...(w.polygon ? { polygon: w.polygon, areaShare: w.areaShare } : {}) })),
    turn: wings.length >= WING.turnWings && sure ? normTurn(k * 90) : null,
  }
}

async function readOnce(img: Rgba, run: RunModel): Promise<WingReading[]> {
  const f = letterbox(img)
  const out = Object.values(await run(WING_DETECTOR, { data: f.x, dims: [1, 3, WING.detSize, WING.detSize] }))
  const [det, proto] = [out.find((t) => t.dims.length === 3), out.find((t) => t.dims.length === 4)]
  if (!det || !proto) throw new Error('detector-shape')
  const { wings, P } = findWings(det, proto, f, img.width, img.height)
  if (!wings.length) return []
  const per = 3 * WING.cropSize ** 2
  const x = new Float32Array(wings.length * per)
  const centers = wings.map((w, i) => wingCrop(img, w, f, P, x.subarray(i * per, (i + 1) * per)))
  const logits = floats(firstOut(await run(WING_CLASSIFIER, { data: x, dims: [wings.length, 3, WING.cropSize, WING.cropSize] })))
  const { width: W, height: H } = img
  return wings.map((wing, i) => ({
    ...wingMask(img, wing, f, P),
    box: [wing.box[0] / W, wing.box[1] / H, wing.box[2] / W, wing.box[3] / H],
    center: [centers[i][0] / W, centers[i][1] / H],
    logits: Array.from(logits.subarray(i * OUTPUTS, (i + 1) * OUTPUTS)),
  }))
}

/** `img` as shown to the person, longest side 1600 pixels at most. */
export async function readWings(img: Rgba, run: RunModel): Promise<WingAttributes> {
  const first = decideWings(await readOnce(img, run))
  // The detector learned from upright photos and misses wings on a photo lying on its side, so that one is read again upright.
  if (first.turn !== 90 && first.turn !== 270) return first
  const again = decideWings(await readOnce(turnImage(img, first.turn), run))
  return { ...again, turn: first.turn, wings: again.wings.map((w) => turnWing(w, 360 - first.turn!)) }
}

export interface TurnInput {
  id: string
  /** Turn read from the wings, null when they do not say. */
  wings: Turn | null
  /** Wings that could be read. Null before the photo was looked at. */
  wingCount?: number | null
  /** Turn read from the label text. A label may lie any way next to the specimen, so the wings win. */
  label: Turn | null
  /** Shown wider than high, with the tag applied. Null when unknown. */
  landscape: boolean | null
  orientation: number | null
  camera: string
}
export interface TurnPlan { turn: Turn; by: 'wings' | 'label' | 'camera'; sure: boolean }

const TAG_TURN: Record<number, Turn> = { 1: 0, 3: 180, 6: 90, 8: 270 }
const CAMERA_MIN = 3
const CAMERA_AGREES = 0.8

/**
 * A photo that says nothing about its turn takes the usual one of its camera. That vote is made in the camera's own
 * frame: on a copy stand the camera stays put while its Orientation tag flips between shots. With fewer than three wings,
 * as in a photo from the side, the vote is only a suggestion, never sure enough to turn many photos at once.
 */
export function planTurns(photos: readonly TurnInput[]): Map<string, TurnPlan> {
  const out = new Map<string, TurnPlan>()
  const groups = new Map<string, TurnInput[]>()
  for (const p of photos) groups.set(p.camera, [...(groups.get(p.camera) ?? []), p])
  for (const group of groups.values()) {
    const frame = (p: TurnInput) => {
      const tag = p.orientation === null ? undefined : TAG_TURN[p.orientation]
      return tag === undefined || p.landscape === null ? null : { tag, wide: (tag % 180 === 0) === p.landscape }
    }
    const fits = (turn: number, wide: boolean) => (normTurn(turn) % 180 === 0) === wide
    const votes = new Map<number, number>()
    for (const p of group) {
      const own = p.wings ?? p.label
      const f = frame(p)
      if (own === null || !f) continue
      const turn = normTurn(f.tag + own)
      if (fits(turn, f.wide)) votes.set(turn, (votes.get(turn) ?? 0) + 1)
    }
    const total = [...votes.values()].reduce((a, b) => a + b, 0)
    const [best, most] = [...votes].sort((a, b) => b[1] - a[1])[0] ?? [0, 0]
    const agreed = total >= CAMERA_MIN && most / total >= CAMERA_AGREES
    for (const p of group) {
      const f = frame(p)
      const usual = f && agreed ? normTurn((fits(best, f.wide) ? best : best + 90) - f.tag) : null
      if (p.wings !== null) out.set(p.id, { turn: p.wings, by: 'wings', sure: true })
      // Without wings, a label laid another way looks the same as a photo turned another way.
      else if (p.label !== null) out.set(p.id, { turn: p.label, by: 'label', sure: usual === null || usual === p.label })
      else if (usual !== null) out.set(p.id, { turn: usual, by: 'camera', sure: (p.wingCount ?? 0) >= WING.turnWings })
    }
  }
  return out
}
