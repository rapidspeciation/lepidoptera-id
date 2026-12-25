/**
 * Reads the text of a collecting envelope or of pinned museum labels. No DOM: the worker binds `run` to ONNX Runtime.
 *
 * On pinned labels the sex comes only from the two label sex models: the second one can veto the first. The text reader
 * also knows the two sex signs, but it invents them too often, so its signs never become a sex there.
 */
import type { NormBox } from '../../lib/inference/types'
import type { Sex } from '../types'
import { chooseId, type IdPick, type IdSchemeChoice, type Posteriors } from './idSchemes'
import { cropImage, normTurn, turnBox, turnImage, type Rgba, type Turn } from './image'
import { firstOut, floats, type RunModel } from './modelRun'
import { shrink } from './wingAttributes'

/** Longest side the photo is handed over with. Small print needs more than the working size. */
export const OCR_EDGE = 3200
/** Longest side the envelope models were trained with. */
const WORK_EDGE = 1600
/** The line detector takes about 500 bytes per input pixel, so anything larger is made smaller first. */
export const BIG_LINE_INPUT = 2_000_000
const SURE = 0.95
const TURN_LINES = 6

export type LabelPack = 'envelope' | 'pinlabel'
export interface LabelLine { text: string; confidence: number; box: NormBox }
export interface LabelReading {
  pack: LabelPack
  lines: LabelLine[]
  id: IdPick | null
  /** Clockwise turn that makes the text upright. Null when the text does not say. */
  turn: { turn: Turn; sure: boolean } | null
  /** From the two sex models of the pin-label pack. Always null for envelopes, whose sign is part of the text. */
  sex: { value: Sex; confidence: number; box: NormBox } | null
}
export interface LabelOptions { scheme: IdSchemeChoice; lexicon: readonly string[]; chars: readonly string[] }

type Pt = [number, number]
type Rect = [number, number, number, number]
type Line = LabelLine & { view: Posteriors }

// ---- images ----
const scaled = (img: Rgba, w: number, h: number): Rgba => {
  const out = new Uint8ClampedArray(w * h * 4).fill(255)
  const [sx, sy] = [img.width / w, img.height / h]
  const { width: W, height: H, data: d } = img
  for (let y = 0; y < h; y++) {
    const fy = Math.max(0, (y + 0.5) * sy - 0.5)
    const y0 = Math.min(H - 1, Math.floor(fy))
    const y1 = Math.min(y0 + 1, H - 1)
    const wy = fy - y0
    for (let x = 0; x < w; x++) {
      const fx = Math.max(0, (x + 0.5) * sx - 0.5)
      const x0 = Math.min(W - 1, Math.floor(fx))
      const x1 = Math.min(x0 + 1, W - 1)
      const wx = fx - x0
      const t = (y * w + x) * 4
      for (let k = 0; k < 3; k++) {
        out[t + k] = (d[(y0 * W + x0) * 4 + k] * (1 - wx) + d[(y0 * W + x1) * 4 + k] * wx) * (1 - wy)
          + (d[(y1 * W + x0) * 4 + k] * (1 - wx) + d[(y1 * W + x1) * 4 + k] * wx) * wy
      }
    }
  }
  return { width: w, height: h, data: out }
}
const fit = (img: Rgba, edge: number): Rgba => {
  const s = edge / Math.max(img.width, img.height)
  return s < 1 ? scaled(img, Math.round(img.width * s), Math.round(img.height * s)) : img
}
const cut = (img: Rgba, [x0, y0, x1, y1]: Rect): Rgba => cropImage(img, x0, y0, x1 - x0, y1 - y0)

/** Straightens a slanted line, with a white border as in the training crops. */
function quadCrop(img: Rgba, [tl, tr, br, bl]: Pt[]): Rgba {
  const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1])
  const w = Math.max(1, Math.ceil(Math.max(dist(tl, tr), dist(bl, br))))
  const h = Math.max(1, Math.ceil(Math.max(dist(tl, bl), dist(tr, br))))
  const B = 5
  const out: Rgba = { width: w + 2 * B, height: h + 2 * B, data: new Uint8ClampedArray((w + 2 * B) * (h + 2 * B) * 4).fill(255) }
  const { width: W, height: H, data: d } = img
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w
      const sx = tl[0] + (tr[0] - tl[0]) * u + (bl[0] - tl[0]) * v + (br[0] - bl[0] - tr[0] + tl[0]) * u * v - 0.5
      const sy = tl[1] + (tr[1] - tl[1]) * u + (bl[1] - tl[1]) * v + (br[1] - bl[1] - tr[1] + tl[1]) * u * v - 0.5
      if (sx < -0.5 || sy < -0.5 || sx > W - 0.5 || sy > H - 0.5) continue
      const x0 = Math.max(0, Math.min(W - 1, Math.floor(sx)))
      const y0 = Math.max(0, Math.min(H - 1, Math.floor(sy)))
      const [x1, y1] = [Math.min(x0 + 1, W - 1), Math.min(y0 + 1, H - 1)]
      const [wx, wy] = [Math.min(1, Math.max(0, sx - x0)), Math.min(1, Math.max(0, sy - y0))]
      const t = ((y + B) * out.width + x + B) * 4
      for (let k = 0; k < 3; k++) {
        out.data[t + k] = (d[(y0 * W + x0) * 4 + k] * (1 - wx) + d[(y0 * W + x1) * 4 + k] * wx) * (1 - wy)
          + (d[(y1 * W + x0) * 4 + k] * (1 - wx) + d[(y1 * W + x1) * 4 + k] * wx) * wy
      }
    }
  }
  return out
}

const MEAN = [0.485, 0.456, 0.406]
const STD = [0.229, 0.224, 0.225]

/** Fits the photo into a grey square. `imagenet` also normalises the colours. */
function letterbox(img: Rgba, side: number, grey: number, imagenet: boolean) {
  const scale = side / Math.max(img.width, img.height)
  const w = Math.max(1, Math.round(img.width * scale))
  const h = Math.max(1, Math.round(img.height * scale))
  const [px, py] = [Math.floor((side - w) / 2), Math.floor((side - h) / 2)]
  const small = shrink(img, w, h)
  const plane = side * side
  const data = new Float32Array(3 * plane)
  const norm = (v: number, c: number) => (imagenet ? (v / 255 - MEAN[c]) / STD[c] : v / 255)
  for (let c = 0; c < 3; c++) {
    data.fill(norm(grey, c), c * plane, (c + 1) * plane)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[c * plane + (y + py) * side + x + px] = norm(small[(y * w + x) * 3 + c], c)
  }
  return { input: { data, dims: [1, 3, side, side] as const }, scale, px, py }
}

// ---- boxes ----
const iou = (a: Rect, b: Rect) => {
  const inter = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter + 1e-6)
}
function nms(list: { box: Rect; score: number }[], max: number) {
  const kept: typeof list = []
  for (const c of [...list].sort((a, b) => b.score - a.score)) if (kept.every((k) => iou(k.box, c.box) <= max)) kept.push(c)
  return kept
}

// ---- text lines ----
export function lineSize(w: number, h: number): [number, number] {
  const short = Math.min(w, h)
  const grow = short < 64 ? 64 / short : 1
  const cap = Math.min(1, Math.sqrt(BIG_LINE_INPUT / (w * h * grow * grow)))
  // Rounded down once the limit applies, or the rounding itself would go over it.
  const round = cap < 1 ? Math.floor : Math.round
  const side = (n: number) => Math.max(32, round((n * grow * cap) / 32) * 32)
  return [side(w), side(h)]
}

function hull(points: Pt[]): Pt[] {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1])
  if (pts.length < 3) return pts
  const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const half = (list: Pt[]) => {
    const out: Pt[] = []
    for (const p of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop()
      out.push(p)
    }
    return out.slice(0, -1)
  }
  return half(pts).concat(half(pts.reverse()))
}

/** Top left, top right, bottom right, bottom left. */
function ordered(c: Pt[]): Pt[] {
  const byX = c.slice().sort((a, b) => a[0] - b[0])
  const [l0, l1] = byX.slice(0, 2).sort((a, b) => a[1] - b[1])
  const [r0, r1] = byX.slice(2).sort((a, b) => a[1] - b[1])
  return [l0, r0, r1, l1]
}

/** Smallest rectangle around a shape, made larger on every side by `ratio` of area over perimeter. */
function grownRect(shape: Pt[], ratio: number): { box: Pt[]; grown: Pt[] } | null {
  const pts = shape.length > 1 ? shape : [shape[0], [shape[0][0] + 1e-6, shape[0][1]] as Pt]
  let best = { area: Infinity, ux: 1, uy: 0, u: [0, 0], v: [0, 0] }
  pts.forEach((a, i) => {
    const b = pts[(i + 1) % pts.length]
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-9
    const [ux, uy] = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]
    const us = pts.map((p) => p[0] * ux + p[1] * uy)
    const vs = pts.map((p) => p[1] * ux - p[0] * uy)
    const [u, v] = [[Math.min(...us), Math.max(...us)], [Math.min(...vs), Math.max(...vs)]]
    const area = (u[1] - u[0]) * (v[1] - v[0])
    if (area < best.area) best = { area, ux, uy, u, v }
  })
  const { ux, uy, u, v } = best
  const [w, h] = [u[1] - u[0], v[1] - v[0]]
  if (Math.min(w, h) < 3) return null
  const d = (w * h * ratio) / (2 * (w + h))
  const corners = (by: number): Pt[] => ordered(([[u[0] - by, v[0] - by], [u[1] + by, v[0] - by], [u[1] + by, v[1] + by], [u[0] - by, v[1] + by]] as Pt[])
    .map(([p, q]) => [p * ux - q * uy, p * uy + q * ux]))
  return { box: corners(0), grown: corners(d) }
}

function inside(box: Pt[], x: number, y: number): boolean {
  let hit = false
  for (let i = 0, j = 3; i < 4; j = i++) {
    const [[xi, yi], [xj, yj]] = [box[i], box[j]]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit
  }
  return hit
}

/** Quadrilaterals of the text lines in a probability map, in pixels of an image of `w` by `h`. Top to bottom. */
export function textBoxes(map: Float32Array, mw: number, mh: number, w: number, h: number, thresh = 0.3, minScore = 0.6): Pt[][] {
  const seen = new Uint8Array(mw * mh)
  const boxes: Pt[][] = []
  const stack: number[] = []
  for (let start = 0, shapes = 0; start < map.length && shapes < 1000; start++) {
    if (map[start] <= thresh || seen[start]) continue
    shapes++
    const edge: Pt[] = []
    stack.push(start)
    seen[start] = 1
    while (stack.length) {
      const i = stack.pop()!
      const x = i % mw
      const y = (i - x) / mw
      let border = false
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const [nx, ny] = [x + dx, y + dy]
          const j = ny * mw + nx
          if (nx < 0 || ny < 0 || nx >= mw || ny >= mh || map[j] <= thresh) border = true
          else if (!seen[j]) { seen[j] = 1; stack.push(j) }
        }
      }
      if (border) edge.push([x, y])
    }
    const rect = grownRect(hull(edge), 1.5)
    if (!rect) continue
    const [xs, ys] = [rect.box.map((p) => p[0]), rect.box.map((p) => p[1])]
    let [sum, n] = [0, 0]
    for (let y = Math.max(0, Math.floor(Math.min(...ys))); y <= Math.min(mh - 1, Math.ceil(Math.max(...ys))); y++) {
      for (let x = Math.max(0, Math.floor(Math.min(...xs))); x <= Math.min(mw - 1, Math.ceil(Math.max(...xs))); x++) {
        if (inside(rect.box, x, y)) { sum += map[y * mw + x]; n++ }
      }
    }
    if (!n || sum / n < minScore) continue
    boxes.push(rect.grown.map(([x, y]) => [Math.min(w, Math.max(0, Math.round((x / mw) * w))), Math.min(h, Math.max(0, Math.round((y / mh) * h)))]))
  }
  const top = (b: Pt[]) => Math.min(...b.map((p) => p[1]))
  const left = (b: Pt[]) => Math.min(...b.map((p) => p[0]))
  return boxes.sort((a, b) => top(a) - top(b) || left(a) - left(b))
}

async function findLines(img: Rgba, run: RunModel): Promise<Pt[][]> {
  const [w, h] = lineSize(img.width, img.height)
  const r = scaled(img, w, h)
  const plane = w * h
  const data = new Float32Array(3 * plane)
  // Blue first, as the detector was trained.
  for (let i = 0; i < plane; i++) for (let c = 0; c < 3; c++) data[c * plane + i] = (r.data[i * 4 + 2 - c] / 255 - MEAN[c]) / STD[c]
  const out = firstOut(await run('line_det.onnx', { data, dims: [1, 3, h, w] }))
  const [mh, mw] = out.dims.slice(-2)
  return textBoxes(floats(out), mw, mh, img.width, img.height)
}

/** Best class at each step, repeats and blanks left out, with the mean probability of what is left. */
export function ctcRead({ probs, steps, classes }: Posteriors, chars: readonly string[]): { text: string; confidence: number } {
  let [text, sum, n, prev] = ['', 0, 0, -1]
  for (let t = 0; t < steps; t++) {
    let best = 0
    for (let k = 1; k < classes; k++) if (probs[t * classes + k] > probs[t * classes + best]) best = k
    if (best && best !== prev) { text += chars[best] ?? ''; sum += probs[t * classes + best]; n++ }
    prev = best
  }
  return { text: text.trim(), confidence: n ? sum / n : 0 }
}

async function readLine(img: Rgba, reader: string, run: RunModel, chars: readonly string[]) {
  const width = Math.trunc(48 * Math.max(320 / 48, img.width / img.height))
  const w = Math.min(width, Math.ceil((48 * img.width) / img.height))
  const r = scaled(img, w, 48)
  const plane = 48 * width
  const data = new Float32Array(3 * plane)
  for (let y = 0; y < 48; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) data[c * plane + y * width + x] = r.data[(y * w + x) * 4 + 2 - c] / 127.5 - 1
  const out = firstOut(await run(reader, { data, dims: [1, 3, 48, width] }))
  const view: Posteriors = { probs: floats(out), steps: out.dims[1], classes: out.dims[2] }
  return { ...ctcRead(view, chars), view }
}

const outer = (box: Pt[], w: number, h: number): NormBox => {
  const [xs, ys] = [box.map((p) => p[0]), box.map((p) => p[1])]
  return [Math.min(...xs) / w, Math.min(...ys) / h, Math.max(...xs) / w, Math.max(...ys) / h]
}
/** A box of a part of the photo, on the scale of the whole photo. */
const within = (b: NormBox, p: NormBox): NormBox =>
  [p[0] + b[0] * (p[2] - p[0]), p[1] + b[1] * (p[3] - p[1]), p[0] + b[2] * (p[2] - p[0]), p[1] + b[3] * (p[3] - p[1])]

/** Every line of a region, all read in the one turn that reads best. Turns are clockwise. */
async function readRegion(img: Rgba, reader: string, turns: readonly Turn[], run: RunModel, chars: readonly string[]): Promise<{ lines: Line[]; turn: Turn; sure: boolean }> {
  const boxes = await findLines(img, run)
  const crops = boxes.map((b) => quadCrop(img, b))
  const memo = new Map<string, Awaited<ReturnType<typeof readLine>>>()
  const read = async (i: number, turn: Turn) => {
    const key = `${i}/${turn}`
    if (!memo.has(key)) memo.set(key, await readLine(turnImage(crops[i], turn), reader, run, chars))
    return memo.get(key)!
  }
  const tall = (i: number) => crops[i].height > 1.5 * crops[i].width
  const upright = (i: number, t: Turn) => tall(i) === (t === 90 || t === 270)
  const longest = crops.map((c, i) => ({ i, size: Math.max(c.width, c.height) })).sort((a, b) => b.size - a.size).map((c) => c.i)

  const scores: { turn: Turn; score: number; lines: number }[] = []
  for (const turn of turns) {
    const sample = longest.filter((i) => upright(i, turn)).slice(0, TURN_LINES)
    let [sum, letters] = [0, 0]
    for (const i of sample) {
      const r = await read(i, turn)
      sum += r.confidence * r.text.length
      letters += r.text.length
    }
    // A single sideways line on an upright label must not decide.
    scores.push({ turn, score: letters ? (sum / letters) * Math.min(1, sample.length / Math.min(3, crops.length)) : 0, lines: sample.length })
  }
  const [best, second] = scores.sort((a, b) => b.score - a.score)
  const lines: Line[] = []
  for (const [i, box] of boxes.entries()) {
    const turn = upright(i, best.turn) ? best.turn : normTurn(best.turn + 90)
    const reads = [await read(i, turn), ...(turn === best.turn ? [] : [await read(i, normTurn(turn + 180))])]
    const r = reads.reduce((a, b) => (b.confidence > a.confidence ? b : a))
    if (r.text) lines.push({ text: r.text, confidence: r.confidence, view: r.view, box: outer(box, img.width, img.height) })
  }
  // Reading order of the turned label.
  const place = (l: Line) => turnBox(l.box, best.turn)
  lines.sort((a, b) => {
    const [p, q] = [place(a), place(b)]
    const row = Math.min(p[3] - p[1], q[3] - q[1]) / 2
    return Math.abs(p[1] - q[1]) > row ? p[1] - q[1] : p[0] - q[0]
  })
  return { lines, turn: best.turn, sure: best.lines >= 2 && best.score >= 0.8 && best.score - (second?.score ?? 0) >= 0.1 }
}

const publicLines = (lines: readonly Line[]): LabelLine[] => lines.map(({ text, confidence, box }) => ({ text, confidence, box }))

// ---- envelopes ----
export async function readEnvelope(photo: Rgba, run: RunModel, o: LabelOptions): Promise<LabelReading> {
  const img = fit(photo, WORK_EDGE)
  const side = 512
  const lb = letterbox(img, side, 114, false)
  const out = firstOut(await run('envelope_det.onnx', lb.input))
  const [v, n] = [floats(out), out.dims[2]]
  const found: { box: Rect; score: number }[] = []
  for (let i = 0; i < n; i++) {
    if (v[4 * n + i] < 0.25) continue
    const [cx, cy, w, h] = [v[i], v[n + i], v[2 * n + i], v[3 * n + i]]
    const x = (p: number) => Math.max(0, Math.min(img.width, (p - lb.px) / lb.scale))
    const y = (p: number) => Math.max(0, Math.min(img.height, (p - lb.py) / lb.scale))
    found.push({ box: [x(cx - w / 2), y(cy - h / 2), x(cx + w / 2), y(cy + h / 2)], score: v[4 * n + i] })
  }
  const area = (b: Rect) => (b[2] - b[0]) * (b[3] - b[1])
  const main = nms(found, 0.7).sort((a, b) => area(b.box) - area(a.box))[0]?.box
  let part: NormBox = [0, 0, 1, 1]
  if (main) {
    const m = Math.max(12, Math.round(Math.max(main[2] - main[0], main[3] - main[1]) * 0.08))
    part = [Math.max(0, main[0] - m) / img.width, Math.max(0, main[1] - m) / img.height, Math.min(img.width, main[2] + m) / img.width, Math.min(img.height, main[3] + m) / img.height]
  }
  const read = async (from: Rgba, turns: readonly Turn[]) => {
    const px: Rect = [Math.floor(part[0] * from.width), Math.floor(part[1] * from.height), Math.ceil(part[2] * from.width), Math.ceil(part[3] * from.height)]
    const region = await readRegion(cut(from, px), 'envelope_reader_rec.onnx', turns, run, o.chars)
    return { ...region, id: chooseId(region.lines, o.scheme, o.lexicon, o.chars) }
  }
  let best = await read(img, [0, 180, 90, 270])
  // Small print, such as a number under a barcode, keeps its detail only in the larger copy.
  if (photo !== img && best.lines.length && (best.id?.confidence ?? 0) < SURE) {
    const sharp = await read(photo, [best.turn])
    if ((sharp.id?.confidence ?? 0) > (best.id?.confidence ?? 0)) best = { ...sharp, turn: best.turn, sure: best.sure }
  }
  return {
    pack: 'envelope',
    lines: publicLines(best.lines).map((l) => ({ ...l, box: within(l.box, part) })),
    id: best.id, sex: null,
    turn: best.lines.length ? { turn: best.turn, sure: best.sure } : null,
  }
}

// ---- pinned labels ----
const PIN = {
  score: 0.2, nmsIou: 0.5, specimenScore: 0.35, drawerSpecimens: 4, pad: 0.05, padMin: 4, minSide: 12, minArea: 256, minPhoto: 300,
  turnSure: 0.85, flipConflict: 0.7, zoomFrom: 0.25, zoomTo: 0.98, first: 0.95, veto: 0.5,
} as const
type Role = 'withLabels' | 'labelOnly' | 'specimenOnly' | 'drawer'
const ROLES: readonly Role[] = ['withLabels', 'labelOnly', 'specimenOnly', 'drawer']

const softmax = (v: ArrayLike<number>): number[] => {
  const m = Math.max(...Array.from(v))
  const e = Array.from(v, (x) => Math.exp(x - m))
  const s = e.reduce((a, b) => a + b, 0)
  return e.map((x) => x / s)
}
const sigmoid = (z: number) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))

/** Probabilities of no sign, male and female. A doubtful label is looked at again where the sign seems to be. */
async function signOf(img: Rgba, model: 'slip_sex_cls_v3.onnx' | 'slip_sex_v4.onnx', run: RunModel): Promise<number[]> {
  const lb = letterbox(img, 256, 128, true)
  const out = await run(model, { upright_slip: lb.input })
  const logits = floats(out.sex_logits)
  const p = softmax(logits)
  const sure = Math.max(p[1], p[2])
  if (sure < PIN.zoomFrom || sure >= PIN.zoomTo) return p
  const heat = floats(out.glyph_heatmap_logits)
  let at = 0
  let max = -Infinity
  for (let i = 0; i < 1024; i++) {
    const h = Math.max(heat[i], heat[1024 + i])
    if (h > max) { max = h; at = i }
  }
  const cx = Math.max(0, Math.min(img.width, (((at % 32) + 0.5) * 8 - lb.px) / lb.scale))
  const cy = Math.max(0, Math.min(img.height, ((Math.floor(at / 32) + 0.5) * 8 - lb.py) / lb.scale))
  const win = Math.max(48, Math.round(0.5 * Math.max(img.width, img.height)))
  const [w, h] = [Math.min(img.width, win), Math.min(img.height, win)]
  const x = Math.max(0, Math.min(img.width - w, Math.round(cx - w / 2)))
  const y = Math.max(0, Math.min(img.height - h, Math.round(cy - h / 2)))
  const near = floats((await run(model, { upright_slip: letterbox(cropImage(img, x, y, w, h), 256, 128, true).input })).sex_logits)
  return softmax(Array.from(logits, (l, i) => 0.35 * l + 0.65 * near[i]))
}

const sexOf = (p: readonly number[]): Sex => (p[1] >= p[2] ? 'male' : 'female')

/** The sex sign of one upright label: named only when the first model is sure and the second agrees. */
export async function labelSex(upright: Rgba, turnSure: boolean, run: RunModel): Promise<{ sex: Sex | null; confidence: number; flipped: boolean }> {
  let p = await signOf(upright, 'slip_sex_cls_v3.onnx', run)
  let flipped = false
  if (!turnSure) {
    const q = await signOf(turnImage(upright, 180), 'slip_sex_cls_v3.onnx', run)
    const [a, b] = [Math.max(p[1], p[2]), Math.max(q[1], q[2])]
    // Male one way round and female the other: the sign cannot be read.
    if (a >= PIN.flipConflict && b >= PIN.flipConflict && sexOf(p) !== sexOf(q)) return { sex: null, confidence: 0, flipped: false }
    if (b > a) { p = q; flipped = true }
  }
  const confidence = Math.max(p[1], p[2])
  if (confidence < PIN.first) return { sex: null, confidence, flipped }
  const check = await signOf(flipped ? turnImage(upright, 180) : upright, 'slip_sex_v4.onnx', run)
  const agrees = sexOf(check) === sexOf(p) && Math.max(check[1], check[2]) >= PIN.veto
  return { sex: agrees ? sexOf(p) : null, confidence, flipped }
}

export async function readPinLabels(photo: Rgba, run: RunModel, o: LabelOptions): Promise<LabelReading> {
  const none: LabelReading = { pack: 'pinlabel', lines: [], id: null, turn: null, sex: null }
  if (Math.max(photo.width, photo.height) < PIN.minPhoto) return none
  const lb = letterbox(photo, 640, 128, true)
  const out = await run('museum_layout_det.onnx', { image: lb.input })
  const [cls, box, ctr] = [floats(out.cls_logits), floats(out.pred_boxes), floats(out.ctr_logits)]
  const classes = out.cls_logits.dims[2]
  const pick = (c: number) => {
    const list: { box: Rect; score: number }[] = []
    for (let i = 0; i < ctr.length; i++) {
      const score = Math.sqrt(sigmoid(cls[i * classes + c]) * sigmoid(ctr[i]))
      if (score >= PIN.score) list.push({ score, box: [0, 1, 2, 3].map((k) => Math.max(0, Math.min(640, box[i * 4 + k]))) as Rect })
    }
    return nms(list.sort((a, b) => b.score - a.score).slice(0, 300), PIN.nmsIou)
  }
  const role = floats(out.role_logits)
  const kind = ROLES[role.indexOf(Math.max(...role))]
  // Labels of a drawer belong to many specimens, so none of them is this one's.
  if (kind === 'drawer' || pick(0).filter((d) => d.score >= PIN.specimenScore).length >= PIN.drawerSpecimens) return none
  const slips = pick(1).sort((a, b) => Math.round(a.box[1] / 30) - Math.round(b.box[1] / 30) || a.box[0] - b.box[0])

  const lines: Line[] = []
  const turns = new Map<Turn, number>()
  const signs: { value: Sex; confidence: number; box: NormBox }[] = []
  for (const { box: [bx0, by0, bx1, by1] } of slips) {
    const padX = Math.max(PIN.padMin, (PIN.pad * (bx1 - bx0)) / lb.scale)
    const padY = Math.max(PIN.padMin, (PIN.pad * (by1 - by0)) / lb.scale)
    const px: Rect = [
      Math.max(0, Math.round((bx0 - lb.px) / lb.scale - padX)), Math.max(0, Math.round((by0 - lb.py) / lb.scale - padY)),
      Math.min(photo.width, Math.round((bx1 - lb.px) / lb.scale + padX)), Math.min(photo.height, Math.round((by1 - lb.py) / lb.scale + padY)),
    ]
    const [w, h] = [px[2] - px[0], px[3] - px[1]]
    if (Math.min(w, h) < PIN.minSide || w * h < PIN.minArea) continue
    const slip = cut(photo, px)
    const part: NormBox = [px[0] / photo.width, px[1] / photo.height, px[2] / photo.width, px[3] / photo.height]
    const ways = softmax(floats(firstOut(await run('label_orient_4way_v3.onnx', { slip_crop: letterbox(slip, 224, 128, true).input }))))
    const way = ways.indexOf(Math.max(...ways))
    // The model answers in counter-clockwise quarter turns.
    let turn = normTurn(-90 * way)
    const sign = kind === 'specimenOnly' ? null : await labelSex(turnImage(slip, turn), ways[way] >= PIN.turnSure, run)
    if (sign?.flipped) turn = normTurn(turn + 180)
    if (sign?.sex) signs.push({ value: sign.sex, confidence: sign.confidence, box: part })
    turns.set(turn, (turns.get(turn) ?? 0) + (ways[way] >= PIN.turnSure ? 1 : 0))
    const region = await readRegion(turnImage(slip, turn), 'ppocrv5_w3a_full_dev400.onnx', [0], run, o.chars)
    for (const l of region.lines) lines.push({ ...l, box: within(turnBox(l.box, -turn), part) })
  }
  const best = (s: Sex) => signs.filter((x) => x.value === s).sort((a, b) => b.confidence - a.confidence)[0]
  const [m, f] = [best('male'), best('female')]
  const [turn] = [...turns].sort((a, b) => b[1] - a[1])
  return {
    pack: 'pinlabel', lines: publicLines(lines), id: chooseId(lines, o.scheme, o.lexicon, o.chars),
    turn: turn?.[1] ? { turn: turn[0], sure: turn[1] >= 2 && turns.size === 1 } : null,
    // Two labels that name different sexes name none.
    sex: m && f ? null : m ?? f ?? null,
  }
}
