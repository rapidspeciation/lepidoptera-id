/**
 * Colour card of a photo: finding it, the tone curves its six neutral patches ask for, and how far the other 18 are
 * from their published colours before and after. No DOM. The photo itself is never changed, only copies of it.
 */
import type { NormBox } from '../../lib/inference/types'
import type { ColorCard, Point, Point3 } from '../types'
import { normTurn, turnImage, turnPoint, type Rgba } from './image'
import { blobs, open9 } from './masks'

export const CC_REF_SRGB_DESC = [0.954109, 0.792914, 0.636818, 0.483051, 0.333404, 0.192746] as const
const REF_ASC = [...CC_REF_SRGB_DESC].reverse()
export const FLAG_CLIPPED_252 = 1
export const FLAG_TOP_CROPPED = 2
export const FLAG_TOP_PATCH_OOB = 4
export type Luts = { r: Float64Array; g: Float64Array; b: Float64Array; yTop: number; clipped: boolean }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / v.length
export function median(v: ArrayLike<number>): number {
  const s = Float64Array.from(v).sort()
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}

// ---- tone curves ----
/** Knot slopes of a Fritsch-Carlson monotone cubic. */
function slopes(xs: readonly number[], ys: readonly number[]): number[] {
  const n = xs.length
  const h = xs.slice(1).map((x, i) => x - xs[i])
  const d = h.map((w, i) => (ys[i + 1] - ys[i]) / Math.max(1e-9, w))
  if (n === 2) return [d[0], d[0]]
  const end = (h0: number, h1: number, d0: number, d1: number) => {
    const m = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1)
    if (m * d0 <= 0) return 0
    return d0 * d1 <= 0 && Math.abs(m) > Math.abs(3 * d0) ? 3 * d0 : m
  }
  const m = new Array<number>(n).fill(0)
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) continue
    const [w1, w2] = [2 * h[i] + h[i - 1], h[i] + 2 * h[i - 1]]
    m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i])
  }
  m[0] = end(h[0], h[1], d[0], d[1])
  m[n - 1] = end(h[n - 2], h[n - 3], d[n - 2], d[n - 3])
  return m
}
function hermite(x: number, x0: number, y0: number, x1: number, y1: number, m0: number, m1: number): number {
  const dx = Math.max(1e-9, x1 - x0)
  const t = clamp((x - x0) / dx, 0, 1)
  const [t2, t3] = [t * t, t * t * t]
  return (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * dx * m0 + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * dx * m1
}

export function buildChannelLut256(desc: readonly number[], { topPatchOob = false, yTopOverride = null as number | null } = {}) {
  const lut = Float64Array.from({ length: 256 }, (_, i) => i / 255)
  if (desc.length !== 6) return { lut, droppedTop: false, yTop: 1, degenerate: true }
  const xs = [...desc].reverse().map((v) => clamp(v / 255, 0, 1))
  // A burnt patch says only that it was bright, so it gives no knot.
  const burnt = (i: number) => i >= 4 && xs[i] >= 252 / 255
  const keep = xs.map((_, i) => !(i === 5 && topPatchOob) && !burnt(i))
  const droppedTop = topPatchOob || burnt(4) || burnt(5)
  const [cx, cy]: [number[], number[]] = [[], []]
  xs.forEach((x, i) => {
    if (!keep[i]) return
    if (!cx.length || x > cx[cx.length - 1] + 0.006) { cx.push(x); cy.push(REF_ASC[i]) }
    else if (cx.length === 1 && x < 0.15) { cx[0] = x; cy[0] = REF_ASC[i] }
  })
  if (cx.length < 3) return { lut, droppedTop, yTop: 1, degenerate: true }
  // Crushed shadows are lifted gently, or their noise would show.
  if (cx[0] < 9 / 255) cy[0] = Math.min(cy[0], 3.5 * Math.max(cx[0], 1 / 255) + 0.06)

  const last = cx.length - 1
  const [xHi, yHi] = [cx[last], cy[last]]
  const sec = (yHi - cy[last - 1]) / Math.max(1e-6, xHi - cx[last - 1])
  const yTop = yTopOverride !== null ? Math.min(1, Math.max(yHi, yTopOverride)) : droppedTop ? Math.max(yHi, CC_REF_SRGB_DESC[0]) : 1
  const chord = (yTop - yHi) / Math.max(1e-6, 1 - xHi)
  const shoulder = (droppedTop || yHi + sec * (1 - xHi) > yTop + 0.005) && xHi < 0.996 && yTop > yHi + 1e-5
  let [kx, ky] = [[0, ...cx, 1], [0, ...cy, yTop]]
  if (shoulder) {
    const xv = Math.min(1, xHi + 0.5 * (1 - xHi))
    const yv = Math.min(yTop - 1e-4, yHi + Math.min(sec, 1.6 * chord) * (xv - xHi))
    if (xv < 0.999) [kx, ky] = [[0, ...cx, xv, 1], [0, ...cy, yv, yTop]]
  }
  const m = slopes(kx, ky)
  const m0 = Math.min(Math.max(0, m[cx.length]), 2.4 * chord)
  const m1 = Math.min(Math.max(0, Math.min(0.35 * chord, sec)), 0.5 * chord)
  let prev = 0
  for (let i = 0; i < 256; i++) {
    const x = i / 255
    let y: number
    if (shoulder && x >= xHi) y = hermite(x, xHi, yHi, 1, yTop, m0, m1)
    else {
      let s = 0
      while (s < kx.length - 2 && x > kx[s + 1]) s++
      y = hermite(x, kx[s], ky[s], kx[s + 1], ky[s + 1], m[s], m[s + 1])
    }
    lut[i] = prev = Math.min(yTop, Math.max(prev, y))
  }
  lut[0] = 0
  lut[255] = Math.min(1, Math.max(lut[254], yTop))
  return { lut, droppedTop, yTop, degenerate: false }
}

export const encodeWire = (neutrals: readonly Point3[], flags: number): [string, number] =>
  [btoa(String.fromCharCode(...neutrals.flatMap((p) => p.map((v) => clamp(Math.round(v), 0, 255))))), flags]

export function lutsFromWire([b64, flags]: readonly [string, number]): Luts | null {
  let bin: string
  try { bin = atob(b64) } catch { return null }
  if (bin.length !== 18) return null
  const ch = (c: number) => [0, 1, 2, 3, 4, 5].map((k) => bin.charCodeAt(k * 3 + c))
  const [r, g, b] = [ch(0), ch(1), ch(2)]
  const topPatchOob = Boolean(flags & FLAG_TOP_PATCH_OOB)
  // One white for all channels as soon as one is burnt, so a burnt white background never gets a tint.
  const clipped = topPatchOob || Boolean(flags & FLAG_CLIPPED_252) || [r, g, b].some((v) => v[0] >= 252 || v[1] >= 252)
  const [R, G, B] = [r, g, b].map((v) => buildChannelLut256(v, { topPatchOob, yTopOverride: clipped ? CC_REF_SRGB_DESC[0] : null }))
  return R.degenerate || G.degenerate || B.degenerate ? null : { r: R.lut, g: G.lut, b: B.lut, yTop: R.yTop, clipped }
}

/** Values for an SVG `<feFuncR type="table">`. */
export const tableValues = (lut: ArrayLike<number>): string => Array.from(lut, (v) => v.toFixed(4).replace(/\.?0+$/, '') || '0').join(' ')

/** Changes `data` in place. */
export function applyLuts(data: Uint8ClampedArray, luts: Luts): void {
  const [r, g, b] = [luts.r, luts.g, luts.b].map((l) => Uint8Array.from(l, (v) => Math.round(v * 255)))
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r[data[i]]
    data[i + 1] = g[data[i + 1]]
    data[i + 2] = b[data[i + 2]]
  }
}

// ---- colour difference ----
export const srgbToLinear = (s: number): number => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)

export function srgbU8ToLabD65(rgb: readonly number[]): Point3 {
  const [r, g, b] = rgb.map((v) => srgbToLinear(clamp(v / 255, 0, 1)))
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116)
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047)
  const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b)
  const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883)
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
}

/** CIEDE2000 as in Sharma, Wu and Dalal (2005). */
export function ciede2000([L1, a1, b1]: Readonly<Point3>, [L2, a2, b2]: Readonly<Point3>): number {
  const rad = Math.PI / 180
  const c7 = ((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2) ** 7
  const G = 0.5 * (1 - Math.sqrt(c7 / (c7 + 25 ** 7)))
  const [p1, p2] = [(1 + G) * a1, (1 + G) * a2]
  const [C1, C2] = [Math.hypot(p1, b1), Math.hypot(p2, b2)]
  const hue = (b: number, a: number) => (Math.atan2(b, a) / rad + 360) % 360
  const [h1, h2] = [hue(b1, p1), hue(b2, p2)]
  const grey = C1 * C2 === 0
  const dh = h2 - h1
  const dhp = grey ? 0 : Math.abs(dh) <= 180 ? dh : dh > 180 ? dh - 360 : dh + 360
  const dH = 2 * Math.sqrt(C1 * C2) * Math.sin(rad * dhp / 2)
  const sum = h1 + h2
  const h = grey ? sum : Math.abs(dh) <= 180 ? sum / 2 : sum < 360 ? (sum + 360) / 2 : (sum - 360) / 2
  const [L, C] = [(L1 + L2) / 2, (C1 + C2) / 2]
  const T = 1 - 0.17 * Math.cos(rad * (h - 30)) + 0.24 * Math.cos(rad * 2 * h) + 0.32 * Math.cos(rad * (3 * h + 6)) - 0.2 * Math.cos(rad * (4 * h - 63))
  const RC = 2 * Math.sqrt(C ** 7 / (C ** 7 + 25 ** 7))
  const RT = -Math.sin(rad * 60 * Math.exp(-(((h - 275) / 25) ** 2))) * RC
  const l = (L2 - L1) / (1 + (0.015 * (L - 50) ** 2) / Math.sqrt(20 + (L - 50) ** 2))
  const c = (C2 - C1) / (1 + 0.045 * C)
  const H = dH / (1 + 0.015 * C * T)
  return Math.sqrt(Math.max(0, l * l + c * c + H * H + RT * c * H))
}

/** Published sRGB values of cards made since November 2014. By column from the neutrals, then row from the white end. */
export const CLASSIC_POST2014_SRGB: readonly (readonly { name: string; rgb: Point3 }[])[] = [
  [['Blue', 42, 63, 147], ['Green', 72, 149, 72], ['Red', 175, 54, 60], ['Yellow', 238, 200, 27], ['Magenta', 187, 86, 149], ['Cyan', 8, 133, 161]],
  [['Orange', 214, 126, 44], ['Purplish Blue', 80, 91, 166], ['Moderate Red', 193, 90, 99], ['Purple', 94, 60, 108], ['Yellow Green', 157, 188, 64], ['Orange Yellow', 224, 163, 46]],
  [['Dark Skin', 115, 82, 68], ['Light Skin', 194, 150, 130], ['Blue Sky', 98, 122, 157], ['Foliage', 87, 108, 67], ['Blue Flower', 133, 128, 177], ['Bluish Green', 103, 189, 170]],
].map((col) => col.map(([name, r, g, b]) => ({ name: name as string, rgb: [r, g, b] as Point3 })))

// ---- finding the card ----
interface Neutral { centers: Point[]; rgbs: Point3[]; radius: number; topCropped: boolean; topOob: boolean }

function patch(img: Rgba, cx: number, cy: number, rx: number, ry = rx): { rgb: Point3; mad: number; burnt: number } {
  const [x0, x1, y0, y1] = [Math.round(cx) - rx, Math.round(cx) + rx, Math.round(cy) - ry, Math.round(cy) + ry]
  const ch: number[][] = [[], [], []]
  let [burnt, n] = [0, 0]
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const p = (y * img.width + x) * 4
    for (let c = 0; c < 3; c++) ch[c].push(img.data[p + c])
    n++
    if (Math.max(img.data[p], img.data[p + 1], img.data[p + 2]) >= 252) burnt++
  }
  const rgb = ch.map(median) as Point3
  return { rgb, mad: mean(ch.map((v, c) => mean(v.map((x) => Math.abs(x - rgb[c]))))), burnt: burnt / n }
}

/** The column of six neutrals next to at least four saturated squares, near the left or right edge. */
function findNeutrals(img: Rgba): Neutral | null {
  const { width: w, height: h } = img
  const H = Math.trunc(h * 0.88)
  for (const [x0, x1] of [[Math.trunc(w * 0.65), w], [0, Math.trunc(w * 0.35)]]) {
    const W = x1 - x0
    const sat = new Uint8Array(W * H)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = (y * w + x + x0) * 4
      const [r, g, b] = [img.data[p], img.data[p + 1], img.data[p + 2]]
      if (Math.max(r, g, b) - Math.min(r, g, b) > 38) sat[y * W + x] = 1
    }
    const [lo, hi] = [Math.max(14, Math.trunc(Math.min(h, w) * 0.028)), Math.trunc(Math.min(h, w) * 0.17)]
    const squares = blobs(open9(sat, W, H), W).filter((b) => b.w >= lo && b.w <= hi && b.h >= lo && b.h <= hi && b.w / b.h >= 0.6 && b.w / b.h <= 1.65 && b.area / (b.w * b.h) >= 0.58).sort((a, b) => a.cx - b.cx)
    const cols: (typeof squares)[] = []
    for (const s of squares) {
      const c = cols.find((k) => Math.abs(s.cx - mean(k.map((z) => z.cx))) < s.w * 0.65)
      if (c) c.push(s)
      else cols.push([s])
    }
    const good = cols.filter((c) => c.length >= 4).map((c) => ({ x: mean(c.map((z) => z.cx)), list: c.sort((a, b) => a.cy - b.cy) })).sort((a, b) => a.x - b.x)
    if (!good.length) continue
    const first = good[0].list
    const [bw, bh] = [median(first.map((z) => z.w)), median(first.map((z) => z.h))]
    const fits = (d: number, size: number) => d >= 1.05 * size && d <= 1.68 * size
    const dys = first.slice(1).map((z, i) => z.cy - first[i].cy).filter((d) => fits(d, bh))
    const py = dys.length ? median(dys) : bh * 1.28
    const dx = good.length > 1 ? good[1].x - good[0].x : 0
    const px = fits(dx, bw) ? dx : py
    const r = Math.max(5, Math.trunc(Math.min(bw, bh) * 0.2))
    let best: (Neutral & { score: number }) | null = null
    for (const gx of [good[0].x - px, good[good.length - 1].x + px]) {
      if (gx < 10 || gx >= W - 10) continue
      for (const z of first) for (let idx = 0; idx < 6; idx++) {
        const y0 = z.cy - idx * py
        if (y0 < -0.48 * py || y0 + 5 * py > H - 6) continue
        const found = [0, 1, 2, 3, 4, 5].map((k) => {
          const yy = Math.round(y0 + k * py)
          const yc = yy >= 0 ? clamp(yy, 5, H - 6) : Math.max(5, Math.round(y0 + 0.35 * bh))
          const [ry, rx] = [Math.min(r, yc, H - 1 - yc), Math.min(r, Math.round(gx), W - 1 - Math.round(gx))]
          return ry < 3 || rx < 3 ? null : { center: [x0 + Math.round(gx), yc] as Point, rgb: patch(img, x0 + gx, yc, rx, ry).rgb }
        })
        if (found.some((f) => !f)) continue
        const lum = (p: Point3) => 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]
        const whiteUp = lum(found[0]!.rgb) >= lum(found[5]!.rgb)
        const o = (whiteUp ? found : [...found].reverse()) as { center: Point; rgb: Point3 }[]
        const l = o.map((f) => lum(f.rgb))
        const s = Math.max(...o.map((f) => Math.max(...f.rgb) - Math.min(...f.rgb)))
        const falls = [0, 1, 2].every((c) => o[0].rgb[c] - o[1].rgb[c] >= -1 && [1, 2, 3, 4].every((k) => o[k].rgb[c] - o[k + 1].rgb[c] >= 2))
        if (!falls || s >= 34 || l[0] - l[5] < 85 || [0, 1, 2, 3, 4].some((k) => l[k] - l[k + 1] < 6)) continue
        const matched = first.filter((q) => Math.min(...[0, 1, 2, 3, 4, 5].map((k) => Math.abs(q.cy - (y0 + k * py)))) < 0.26 * py).length
        const score = matched * 100 + l[0] - l[5] - s * 2
        if (!best || score > best.score) best = { score, centers: o.map((f) => f.center), rgbs: o.map((f) => f.rgb), radius: r, topCropped: y0 < 12, topOob: whiteUp && y0 < 0 }
      }
    }
    if (best) return best
  }
  return null
}

/** The 18 colour patches beside the neutrals. Empty unless the first column reads blue, green, red, yellow, magenta, cyan. */
function findChromatic(img: Rgba, n: Neutral): ColorCard['chromatic'] {
  const { width: w, height: h } = img
  const gx = mean(n.centers.map((c) => c[0]))
  const ys = n.centers.map((c) => c[1])
  const py = median(ys.slice(1).map((y, i) => y - ys[i]))
  // The white patch can lie past the edge, so the line goes through the other five.
  const my = mean(ys.slice(1))
  const slope = [1, 2, 3, 4, 5].reduce((a, k) => a + (k - 3) * (ys[k] - my), 0) / 10
  const y = (k: number) => my + slope * (k - 3)
  const r = Math.max(8, Math.round(0.22 * Math.abs(py)))
  const inside = (cx: number, cy: number, edge = 0) => cx - r >= edge && cx + r < w - edge && cy - r >= edge && cy + r < h - edge
  const primaries = ([a, b, c, d, e, f]: Point3[]) => (a[2] - a[0]) + 0.5 * (a[2] - a[1]) + (2 * b[1] - b[0] - b[2]) + (2 * c[0] - c[1] - c[2])
    + (Math.min(d[0], d[1]) - d[2]) + (Math.min(e[0], e[2]) - e[1]) + (Math.min(f[1], f[2]) - f[0])
  let best = { score: 200, px: 0 }
  for (const sign of [1, -1]) for (const ratio of [1, 0.97, 1.03, 0.94, 1.06]) {
    const px = sign * Math.abs(py) * ratio
    if (![0, 5].every((k) => inside(gx + px, y(k)))) continue
    const score = primaries([0, 1, 2, 3, 4, 5].map((k) => patch(img, gx + px, y(k), r).rgb))
    if (score > best.score) best = { score, px }
  }
  if (!best.px) return []
  const read = (px: number) => [1, 2, 3].flatMap((col) => [0, 1, 2, 3, 4, 5].filter((k) => inside(gx + col * px, y(k), 4)).map((row) => ({ col, row, center: [gx + col * px, y(row)] as Point, ...patch(img, gx + col * px, y(row), r) })))
  let fine = { mad: Infinity, list: [] as ReturnType<typeof read> }
  // From the middle outwards, so an even patch gives its centre and not its edge.
  for (const i of [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, -6, 6, -7, 7, -8, 8]) {
    const px = best.px + (Math.sign(best.px) * Math.abs(py) * 0.04 * i) / 8
    const list = read(px)
    const mad = mean(list.map((p) => p.mad))
    if (list.length >= 12 && mad < fine.mad) fine = { mad, list }
  }
  const list = fine.list.filter((p) => p.mad <= 22)
  const c = list.filter((p) => p.col === 1).map((p) => p.rgb)
  if (c.length !== 6) return []
  const ok = c[0][2] > c[0][0] + 20 && c[1][1] > Math.max(c[1][0], c[1][2]) + 15 && c[2][0] > Math.max(c[2][1], c[2][2]) + 25
    && c[3][0] > c[3][2] + 40 && c[3][1] > c[3][2] + 30 && c[4][0] > c[4][1] + 20 && c[4][2] > c[4][1] + 10 && Math.min(c[5][1], c[5][2]) > c[5][0] + 20
  return ok ? list.map(({ col, row, center, rgb }) => ({ col, row, center, rgb, name: CLASSIC_POST2014_SRGB[col - 1][row].name })) : []
}

export function meanDeltaE(patches: readonly { col: number; row: number; rgb: Point3 }[], luts: Luts | null = null): number | null {
  if (!patches.length) return null
  const out = (p: Point3): Point3 => (luts ? [luts.r, luts.g, luts.b].map((l, c) => Math.round(l[Math.round(p[c])] * 255)) as Point3 : p)
  return mean(patches.map((p) => ciede2000(srgbU8ToLabD65(out(p.rgb)), srgbU8ToLabD65(CLASSIC_POST2014_SRGB[p.col - 1][p.row].rgb))))
}

/** `img` is the photo as shown, longest side 1600 pixels at most. `fullWidth` is the width of the original. */
export function detectColorCard(img: Rgba, fullWidth = img.width): ColorCard | null {
  for (const turn of [0, 90, 180, 270]) {
    const view = turnImage(img, turn)
    const n = findNeutrals(view)
    if (!n) continue
    const list = findChromatic(view, n)
    // A card lying another way is believed only with its colours.
    if (turn && !list.length) continue
    const { width: w, height: h } = view
    const back = (p: Point): Point => turnPoint([p[0] / w, p[1] / h], normTurn(360 - turn))
    const white = n.topOob ? 1 : patch(view, ...n.centers[0], n.radius).burnt
    const highlightClipped = n.rgbs[0].some((v) => v >= 252)
    const wire = encodeWire(n.rgbs, (highlightClipped ? FLAG_CLIPPED_252 : 0) | (n.topCropped ? FLAG_TOP_CROPPED : 0) | (n.topOob ? FLAG_TOP_PATCH_OOB : 0))
    // Over four steps, so rounding hardly counts. The white patch is left out, because it can lie past the edge.
    const pitch = Math.abs(n.centers[5][1] - n.centers[1][1]) / 4
    const all = [...n.centers, ...list.map((p) => p.center)].map(back)
    const [m, k] = [(0.5 * pitch) / img.width, (0.5 * pitch) / img.height]
    const bounds: NormBox = [Math.min(...all.map((p) => p[0])) - m, Math.min(...all.map((p) => p[1])) - k, Math.max(...all.map((p) => p[0])) + m, Math.max(...all.map((p) => p[1])) + k]
    return {
      neutrals: n.rgbs.map((rgb, i) => ({ rgb, center: back(n.centers[i]) })),
      chromatic: list.map((p) => ({ ...p, center: back(p.center) })),
      half: [(0.34 * pitch) / img.width, (0.34 * pitch) / img.height],
      bounds: bounds.map((v) => clamp(v, 0, 1)) as NormBox,
      pitchPx: (pitch * fullWidth) / img.width,
      wire, highlightClipped, clippedFraction: white,
      deltaE2000Before: meanDeltaE(list), deltaE2000After: meanDeltaE(list, lutsFromWire(wire)),
    }
  }
  return null
}
