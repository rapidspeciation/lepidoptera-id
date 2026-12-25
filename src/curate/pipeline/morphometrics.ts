/**
 * Measures: how many pixels a ruler tick or a colour card patch takes, wing areas once the curator has confirmed the
 * scale, and how much light passes a wing photographed over a split white and black card. No DOM.
 */
import type { ColorCard, Morphometrics, Point, RulerReading, SpecimenRecord, Transparency, WingFound, WingPosition } from '../types'
import { lutsFromWire, median, srgbToLinear } from './colorCalibration'
import { turnImage, turnPoint, type Rgba } from './image'
import { distance2, fillPolygon } from './masks'
import { shrink, turnWing } from './wingAttributes'

/** Distance between patch centres of a full-size classic card. */
export const CARD_PITCH_MM = 15.092
export const MEASURE_EDGE = 1600
export const POSITIONS: readonly WingPosition[] = ['forewing_left', 'forewing_right', 'hindwing_left', 'hindwing_right']

// ---- ruler ----
const N = 8192
const RULER = { width: 1600, periods: [6, 12], signal: 5, halves: 0.035, major: 15, ticks: 30 } as const

/** Radix-2 transform in place. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]] }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const [half, a] = [len >> 1, (-2 * Math.PI) / len]
    const [cos, sin] = [Float64Array.from({ length: half }, (_, k) => Math.cos(a * k)), Float64Array.from({ length: half }, (_, k) => Math.sin(a * k))]
    for (let i = 0; i < n; i += len) for (let k = 0; k < half; k++) {
      const [p, q] = [i + k, i + k + half]
      const [xr, xi] = [re[q] * cos[k] - im[q] * sin[k], re[q] * sin[k] + im[q] * cos[k]]
      re[q] = re[p] - xr; im[q] = im[p] - xi
      re[p] += xr; im[p] += xi
    }
  }
}

/** Ticks along a horizontal ruler. All places in pixels of `img` at 1600 pixels wide. */
function horizontalRuler(img: Rgba) {
  const w = RULER.width
  const h = Math.max(1, Math.round((img.height * w) / img.width))
  const rgb = shrink(img, w, h)
  // Dark strokes against their own surroundings along the row.
  const kernel = Array.from({ length: 19 }, (_, i) => Math.exp(-((i - 9) ** 2) / 32))
  const total = kernel.reduce((a, b) => a + b, 0)
  const mirror = (x: number) => (x < 0 ? -x : x >= w ? 2 * w - 2 - x : x)
  const d = new Float32Array(w * h)
  const row = new Float32Array(w)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) { const p = (y * w + x) * 3; row[x] = 0.299 * rgb[p] + 0.587 * rgb[p + 1] + 0.114 * rgb[p + 2] }
    for (let x = 0; x < w; x++) {
      let s = 0
      for (let k = 0; k < 19; k++) s += kernel[k] * row[mirror(x + k - 9)]
      d[y * w + x] = Math.min(90, Math.max(0, s / total - row[x]))
    }
  }
  const line = (y: number): Float64Array => {
    const out = new Float64Array(N)
    const [a, b] = [Math.max(0, y - 5), Math.min(h, y + 5)]
    for (let v = a; v < b; v++) for (let x = 0; x < w; x++) out[x] += d[v * w + x] / (b - a)
    return out
  }
  const [lo, hi] = [Math.floor(N / RULER.periods[1]), Math.floor(N / RULER.periods[0])]
  let best = { f: 0, y: 0, k: 0 }
  // Two rows go through one transform, one as the real part and one as the imaginary part.
  for (let y = 0; y < h; y += 6) {
    const [re, im] = [line(y), y + 3 < h ? line(y + 3) : new Float64Array(N)]
    fft(re, im)
    for (let k = lo; k < hi; k++) {
      const [a, b, c, e] = [re[k], im[k], re[N - k], im[N - k]]
      const [one, two] = [Math.hypot(a + c, b - e) / 2, Math.hypot(b + e, c - a) / 2]
      if (one > best.f) best = { f: one, y, k }
      if (two > best.f) best = { f: two, y: y + 3, k }
    }
  }
  if (!best.k) return null
  const p = N / best.k

  // A ruler need not cross the whole photo: keep the stretch where the ticks are strong.
  const own = line(best.y)
  const win = 80
  const power = Array.from({ length: w / win }, (_, i) => {
    let [c, s] = [0, 0]
    for (let x = i * win; x < (i + 1) * win; x++) { c += own[x] * Math.cos((2 * Math.PI * x) / p); s += own[x] * Math.sin((2 * Math.PI * x) / p) }
    return Math.hypot(c, s) / win
  })
  const strong = Math.max(...power) * 0.35
  let run: [number, number] = [0, 0]
  for (let i = 0; i < power.length; i++) {
    let j = i
    while (j < power.length && power[j] >= strong) j++
    if (j - i > run[1] - run[0]) run = [i, j]
    if (j > i) i = j
  }
  const [x0, x1] = [run[0] * win, run[1] * win]
  const span = x1 - x0
  if (span < RULER.ticks * p || best.f / span < RULER.signal) return null

  const [ya, yb] = [Math.max(0, best.y - 24), Math.min(h, best.y + 40)]
  const sums = new Float64Array(w)
  for (let y = ya; y < yb; y++) for (let x = 0; x < w; x++) sums[x] += d[y * w + x]
  const half = span >> 1
  const steps = [x0, x0 + half].map((start) => {
    let [top, at] = [-1, p]
    for (let r = 0.955; r < 1.046; r += 0.001) {
      let [c, s] = [0, 0]
      for (let v = 0; v < half; v++) { const t = (2 * Math.PI * v) / (r * p); c += sums[start + v] * Math.cos(t); s += sums[start + v] * Math.sin(t) }
      if (Math.hypot(c, s) > top) [top, at] = [Math.hypot(c, s), r * p]
    }
    return at
  })
  const step = (steps[0] + steps[1]) / 2
  if (Math.abs(steps[0] - steps[1]) / step >= RULER.halves) return null

  let [offset, most] = [0, -1]
  const count = (o: number) => Math.floor((span - o - 1) / step)
  for (let o = 0; o < step; o += 0.5) {
    let s = 0
    const n = count(o)
    for (let i = 0; i < n; i++) s += sums[Math.round(x0 + o + i * step)]
    if (s / n > most) [offset, most] = [o, s / n]
  }
  // Every tenth tick is longer. Below the short ones, only that phase is left.
  const n = count(offset)
  const phase = Array.from({ length: 10 }, () => new Float64Array(yb - ya))
  for (let j = 0; j < 10; j++) for (let y = ya; y < yb; y++) {
    let [s, m] = [0, 0]
    for (let i = j; i < n; i += 10) { s += d[y * w + Math.round(x0 + offset + i * step)]; m++ }
    phase[j][y - ya] = m ? s / m : 0
  }
  let [major, strength] = [0, 0]
  const mid = Array.from({ length: yb - ya }, (_, y) => median(phase.map((v) => v[y])))
  phase.forEach((v, j) => {
    for (let y = 0; y + 6 <= v.length; y++) {
      let s = 0
      for (let k = 0; k < 6; k++) s += (v[y + k] - mid[y + k]) / 6
      if (s > strength) [strength, major] = [s, j]
    }
  })
  return strength >= RULER.major ? { y: best.y / h, x0: x0 / w, x1: x1 / w, offset: offset / span, step: step / span, major, pxPerTick: step / w } : null
}

/** A ruler lying along the photo or across it. `fullWidth` is the width of the original in pixels. */
export function detectRuler(img: Rgba, fullWidth = img.width): RulerReading | null {
  for (const turn of [0, 90]) {
    const view = turnImage(img, turn)
    const r = horizontalRuler(view)
    if (!r) continue
    const back = (p: Point) => turnPoint(p, 360 - turn)
    return { from: back([r.x0, r.y]), to: back([r.x1, r.y]), offset: r.offset, step: r.step, major: r.major, pxPerTick: (r.pxPerTick * view.width * fullWidth) / img.width }
  }
  return null
}

// ---- scale and areas ----
export interface Scale {
  status: 'metric' | 'unit_unverified' | 'none'
  /** Pixels of the full photo per millimetre. Null until the unit is confirmed. */
  pxPerMm: number | null
  pxPerTick: number | null
  method: 'caliper' | 'ruler' | 'colorchecker' | null
  /** Ruler ticks of 1 mm and a card of the standard size would give the same scale. */
  agree: boolean
}
type Measured = Pick<SpecimenRecord, 'width' | 'height' | 'attributes' | 'morphometrics' | 'colorCard' | 'scaleCaliper' | 'scaleConfirmed'>

export function scaleOf(r: Measured): Scale {
  const ruler = r.morphometrics?.ruler ?? null
  const card = r.colorCard || null
  const cardPx = card && card.pitchPx / CARD_PITCH_MM
  const agree = Boolean(ruler && cardPx && Math.abs(ruler.pxPerTick / cardPx - 1) <= 0.03)
  const pxPerTick = ruler?.pxPerTick ?? null
  const c = r.scaleCaliper
  if (c && c.mm > 0 && r.width) {
    const px = Math.hypot((c.x2 - c.x1) * r.width, (c.y2 - c.y1) * r.height)
    if (px > 0) return { status: 'metric', pxPerMm: px / c.mm, pxPerTick, method: 'caliper', agree }
  }
  const px = pxPerTick ?? cardPx
  if (!px) return { status: 'none', pxPerMm: null, pxPerTick: null, method: null, agree }
  return { status: r.scaleConfirmed ? 'metric' : 'unit_unverified', pxPerMm: r.scaleConfirmed ? px : null, pxPerTick, method: ruler ? 'ruler' : 'colorchecker', agree }
}

export interface WingArea { px2: number; mm2: number | null }
export function wingAreas(r: Measured): Partial<Record<WingPosition, WingArea>> {
  const { pxPerMm } = scaleOf(r)
  const out: Partial<Record<WingPosition, WingArea>> = {}
  for (const w of r.attributes?.wings ?? []) {
    if (!w.position || !w.areaShare || !r.width) continue
    const px2 = Math.round(w.areaShare * r.width * r.height)
    out[w.position] = { px2, mm2: pxPerMm ? px2 / pxPerMm ** 2 : null }
  }
  return out
}

// ---- transparency ----
export const CLEAR = { split: 0.4, localSplit: 0.25, white: 250, iou: 0.65, erode: 5, ring: [12, 40], hyaline: 0.2, minPixels: 80 } as const
const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b
type Rgb = [number, number, number]

function medianRgb(img: Rgba, use: (x: number, y: number) => boolean, box: [number, number, number, number]): { rgb: Rgb; n: number } {
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)]
  let n = 0
  for (let y = Math.max(0, box[1]); y < Math.min(img.height, box[3]); y++) for (let x = Math.max(0, box[0]); x < Math.min(img.width, box[2]); x++) {
    if (!use(x, y)) continue
    n++
    for (let c = 0; c < 3; c++) hist[c][img.data[(y * img.width + x) * 4 + c]]++
  }
  const rgb = hist.map((h) => { let [s, v] = [0, 0]; while (v < 255 && (s += h[v]) * 2 < n) v++; return v }) as Rgb
  return { rgb, n }
}

/** The strongest step between left and right along the empty strip at the top. */
function splitAt(img: Rgba): number {
  const { width: w, height: h, data } = img
  const [lo, hi, top] = [Math.trunc(w * 0.35), Math.trunc(w * 0.65), Math.max(25, Math.trunc(h * 0.16))]
  const prof = Array.from({ length: hi - lo + 12 }, (_, i) => {
    const x = lo - 6 + i
    return median(Array.from({ length: top - 10 }, (_, j) => { const p = ((j + 10) * w + x) * 4; return 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2] }))
  })
  const g = Array.from({ length: 11 }, (_, i) => Math.exp(-((i - 5) ** 2) / 8))
  const smooth = (i: number) => g.reduce((a, k, j) => a + k * prof[i + j - 5], 0)
  let [best, at] = [-1, lo]
  for (let i = 6; i + 7 < prof.length; i++) {
    const step = Math.abs(smooth(i + 1) - smooth(i))
    if (step > best) [best, at] = [step, lo - 6 + i + 1]
  }
  return at
}

interface Cut { x0: number; y0: number; w: number; h: number; mask: Uint8Array; n: number; cx: number; cy: number; angle: number }
function cutOut(mask: Uint8Array, W: number, H: number, flip: boolean): Cut | null {
  let [x0, y0, x1, y1] = [W, H, 0, 0]
  for (let i = 0; i < mask.length; i++) if (mask[i]) {
    const [x, y] = [i % W, (i / W) | 0]
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
  }
  if (x1 <= x0) return null
  const pad = 24
  ;[x0, y0, x1, y1] = [Math.max(0, x0 - pad), Math.max(0, y0 - pad), Math.min(W, x1 + 1 + pad), Math.min(H, y1 + 1 + pad)]
  const [w, h] = [x1 - x0, y1 - y0]
  const m = new Uint8Array(w * h)
  let [n, sx, sy] = [0, 0, 0]
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[(y0 + y) * W + (flip ? x1 - 1 - x : x0 + x)]) { m[y * w + x] = 1; n++; sx += x; sy += y }
  const [cx, cy] = [sx / n, sy / n]
  let [xx, yy, xy] = [0, 0, 0]
  for (let i = 0; i < m.length; i++) if (m[i]) { const [dx, dy] = [i % w - cx, ((i / w) | 0) - cy]; xx += dx * dx; yy += dy * dy; xy += dx * dy }
  return n < 150 ? null : { x0, y0, w, h, mask: m, n, cx, cy, angle: (0.5 * Math.atan2(2 * xy, xx - yy) * 180) / Math.PI }
}

interface Move { deg: number; scale: number; dx: number; dy: number }
/** Where a pixel of `a` lies in the mirrored `b`. */
function inverse(a: Cut, b: Cut, m: Move): (x: number, y: number) => [number, number] {
  const [c, s] = [Math.cos((m.deg * Math.PI) / 180) / m.scale, Math.sin((m.deg * Math.PI) / 180) / m.scale]
  return (x, y) => { const [u, v] = [x - a.cx - m.dx, y - a.cy - m.dy]; return [c * u + s * v + b.cx, -s * u + c * v + b.cy] }
}
function overlap(a: Cut, b: Cut, m: Move, skip = 1): number {
  const at = inverse(a, b, m)
  let [inter, moved, own] = [0, 0, 0]
  for (let y = 0; y < a.h; y += skip) for (let x = 0; x < a.w; x += skip) {
    const [u, v] = at(x, y)
    const [i, j] = [Math.round(u), Math.round(v)]
    const hit = i >= 0 && j >= 0 && i < b.w && j < b.h && b.mask[j * b.w + i]
    if (a.mask[y * a.w + x]) { own++; if (hit) inter++ }
    if (hit) moved++
  }
  return inter / Math.max(1, own + moved - inter)
}
/** Turns, scales and shifts the mirrored wing until the two outlines agree best. */
export function alignWings(a: Cut, b: Cut): { move: Move; iou: number } {
  const wrap = ((((a.angle - b.angle + 90) % 180) + 180) % 180) - 90
  const scale = Math.min(1.12, Math.max(0.88, Math.sqrt(a.n / b.n)))
  let best = { move: { deg: wrap, scale, dx: 0, dy: 0 }, iou: -1 }
  const attempt = (move: Move, skip: number) => { const iou = overlap(a, b, move, skip); if (iou > best.iou) best = { move, iou } }
  for (let d = -20; d <= 20; d += 4) attempt({ deg: wrap + d, scale, dx: 0, dy: 0 }, 3)
  for (let d = -12; d <= 12; d += 6) attempt({ deg: wrap + 180 + d, scale, dx: 0, dy: 0 }, 3)
  const coarse = best.move
  for (let d = -3; d <= 3; d++) for (const dx of [-4, -2, 0, 2, 4]) for (const dy of [-4, -2, 0, 2, 4]) attempt({ deg: coarse.deg + d, scale, dx, dy }, 3)
  const mid = best.move
  best.iou = overlap(a, b, mid)
  for (const d of [-0.8, 0, 0.8]) for (const ds of [-0.015, 0, 0.015]) for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) attempt({ deg: mid.deg + d, scale: mid.scale + ds, dx: mid.dx + dx, dy: mid.dy + dy }, 1)
  return best
}

/** Light passing both ways through each wing, from the same wing over white on one side and over black on the other. */
export function measureTransparency(img: Rgba, wings: readonly WingFound[], card: ColorCard | null = null): Transparency {
  const no = (reason: Extract<Transparency, { status: 'abstain' }>['reason']): Transparency => ({ status: 'abstain', reason })
  const { width: W, height: H, data } = img
  const of = new Map(wings.filter((w) => w.position && w.polygon && w.polygon.length > 2).map((w) => [w.position!, fillPolygon(w.polygon!.map(([x, y]): Point => [x * W, y * H]), W, H)]))
  const pairs = ([['forewing_left', 'forewing_right'], ['hindwing_left', 'hindwing_right']] as const).filter(([l, r]) => of.has(l) && of.has(r))
  if (!pairs.length) return no('noWings')
  const all = new Uint8Array(W * H)
  for (const m of of.values()) for (let i = 0; i < m.length; i++) if (m[i]) all[i] = 1
  const away = distance2(all, W, H)
  const onCard = (x: number, y: number) => card !== null && x >= card.bounds[0] * W && x <= card.bounds[2] * W && y >= card.bounds[1] * H && y <= card.bounds[3] * H

  const plain = (c: Rgb) => lum(...(c.map((v) => srgbToLinear(v / 255)) as Rgb))
  const sx = splitAt(img)
  const side = (x0: number, x1: number) => {
    const box: [number, number, number, number] = [x0, Math.trunc(H * 0.02), x1, Math.trunc(H * 0.78)]
    const clean = medianRgb(img, (x, y) => away[y * W + x] > 400 && !onCard(x, y), box)
    return clean.n >= 200 ? clean.rgb : medianRgb(img, () => true, [x0, 10, x1, Math.max(25, Math.trunc(H * 0.16))]).rgb
  }
  const [left, right] = [side(Math.max(Math.trunc(W * 0.25), sx - 180), Math.max(Math.trunc(W * 0.26), sx - 25)), side(Math.min(Math.trunc(W * 0.74), sx + 25), Math.min(Math.trunc(W * 0.75), sx + 180))]
  // Gate 1: white on one side, black on the other.
  if (Math.abs(plain(left) - plain(right)) < CLEAR.split) return no('singleBackground')
  const whiteLeft = plain(left) > plain(right)
  // Gate 2: a burnt white has lost how bright it was.
  if (Math.max(...(whiteLeft ? left : right)) >= CLEAR.white) return no('whiteClipped')

  const luts = card && lutsFromWire(card.wire)
  const curves = [0, 1, 2].map((c) => Float32Array.from({ length: 256 }, (_, v) => srgbToLinear(luts ? [luts.r, luts.g, luts.b][c][v] : v / 255)))
  const light = (c: Rgb) => lum(curves[0][c[0]], curves[1][c[1]], curves[2][c[2]])
  const lightAt = (i: number) => light([data[i * 4], data[i * 4 + 1], data[i * 4 + 2]])
  /** Gate 4: the background right around this wing, on its own side. */
  const around = (m: Uint8Array, isLeft: boolean): Rgb | null => {
    const near = distance2(m, W, H)
    const [a, b] = CLEAR.ring.map((v) => v * v)
    const ring = medianRgb(img, (x, y) => { const i = y * W + x; return near[i] > a && near[i] <= b && away[i] > a && !onCard(x, y) },
      isLeft ? [0, 0, sx - 12, Math.trunc(H * 0.82)] : [sx + 12, 0, W, Math.trunc(H * 0.82)])
    return ring.n >= 200 ? ring.rgb : null
  }
  let [sum, clear, n, worst] = [0, 0, 0, 1]
  let failed: Extract<Transparency, { status: 'abstain' }>['reason'] = 'tooSmall'
  for (const [l, r] of pairs) {
    const [whiteMask, blackMask] = whiteLeft ? [of.get(l)!, of.get(r)!] : [of.get(r)!, of.get(l)!]
    const [a, b] = [cutOut(whiteMask, W, H, false), cutOut(blackMask, W, H, true)]
    if (!a || !b) continue
    // Gate 3: both wings show the same shape in the same place, or a pixel is compared with another part of the wing.
    const fit = alignWings(a, b)
    if (fit.iou < CLEAR.iou) { failed = 'misaligned'; continue }
    const [bw, bb] = [around(whiteMask, whiteLeft), around(blackMask, !whiteLeft)]
    if (!bw || !bb) { failed = 'noLocalBackground'; continue }
    if (Math.max(...bw) >= CLEAR.white) { failed = 'whiteClipped'; continue }
    const [Bw, dB] = [light(bw), light(bw) - light(bb)]
    if (dB < CLEAR.localSplit || !Bw) { failed = 'singleBackground'; continue }
    const at = inverse(a, b, fit.move)
    const outside = new Uint8Array(a.w * a.h)
    const from = new Int32Array(a.w * a.h)
    for (let i = 0; i < outside.length; i++) {
      const [u, v] = at(i % a.w, (i / a.w) | 0).map(Math.round)
      const inB = u >= 0 && v >= 0 && u < b.w && v < b.h && b.mask[v * b.w + u]
      if (!a.mask[i] || !inB) outside[i] = 1
      else from[i] = (b.y0 + v) * W + b.x0 + b.w - 1 - u
    }
    const edge = distance2(outside, a.w, a.h)
    const values: number[] = []
    for (let i = 0; i < edge.length; i++) {
      if (edge[i] <= CLEAR.erode ** 2) continue
      const here = (a.y0 + ((i / a.w) | 0)) * W + a.x0 + (i % a.w)
      if (data[here * 4] >= 254 && data[here * 4 + 1] >= 254 && data[here * 4 + 2] >= 254) continue
      values.push(Math.sqrt(Math.min(1, Math.max(0, (lightAt(here) - lightAt(from[i])) / dB))))
    }
    if (values.length < CLEAR.minPixels) continue
    for (const t of values) { sum += t; if (t >= CLEAR.hyaline) clear++ }
    n += values.length
    worst = Math.min(worst, fit.iou)
  }
  return n ? { status: 'ok', pct: (100 * sum) / n, hyalineFrac: clear / n, iou: worst } : no(failed)
}

/** `turn` sets the photo upright. Left and right wings mirror each other only then, so transparency is read that way. */
export function measurePhoto(img: Rgba, wings: readonly WingFound[], card: ColorCard | null, fullWidth: number, turn = 0): Morphometrics {
  const upright = { colorCard: card, morphometrics: null, scaleCaliper: null }
  if (turn) turnMeasures(upright, turn)
  return { ruler: detectRuler(img, fullWidth), transparency: measureTransparency(turnImage(img, turn), turn ? wings.map((w) => turnWing(w, turn)) : wings, upright.colorCard) }
}

/** Everything measured on a photo, once that photo is turned clockwise. */
export function turnMeasures(r: Pick<SpecimenRecord, 'colorCard' | 'morphometrics' | 'scaleCaliper'>, clockwise: number): void {
  const p = (q: Point) => turnPoint(q, clockwise)
  if (r.colorCard) {
    const { half, bounds } = r.colorCard
    const [a, b] = [p([bounds[0], bounds[1]]), p([bounds[2], bounds[3]])]
    r.colorCard = {
      ...r.colorCard, half: clockwise % 180 ? [half[1], half[0]] : half,
      bounds: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])],
      neutrals: r.colorCard.neutrals.map((n) => ({ ...n, center: p(n.center) })), chromatic: r.colorCard.chromatic.map((n) => ({ ...n, center: p(n.center) })),
    }
  }
  if (r.morphometrics?.ruler) r.morphometrics = { ...r.morphometrics, ruler: { ...r.morphometrics.ruler, from: p(r.morphometrics.ruler.from), to: p(r.morphometrics.ruler.to) } }
  if (r.scaleCaliper) {
    const [[x1, y1], [x2, y2]] = [p([r.scaleCaliper.x1, r.scaleCaliper.y1]), p([r.scaleCaliper.x2, r.scaleCaliper.y2])]
    r.scaleCaliper = { x1, y1, x2, y2, mm: r.scaleCaliper.mm }
  }
}

/** Distinct for colour-blind readers and on both blue and orange wings. */
export const WING_COLORS: Record<WingPosition, string> = { forewing_left: '#0c7bdc', forewing_right: '#ffc20a', hindwing_left: '#d35fb7', hindwing_right: '#17a673' }
