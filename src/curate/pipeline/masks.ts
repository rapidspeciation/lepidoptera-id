/** Operations on one-byte masks: blobs, distances, outlines. No DOM. */
import type { Point } from '../types'

export interface Blob2 { x: number; y: number; w: number; h: number; area: number; cx: number; cy: number }

/** Groups of touching pixels, corners included. */
export function blobs(m: Uint8Array, w: number): Blob2[] {
  const seen = new Uint8Array(m.length)
  const h = m.length / w
  const out: Blob2[] = []
  const stack: number[] = []
  for (let s = 0; s < m.length; s++) {
    if (!m[s] || seen[s]) continue
    let [x0, y0, x1, y1, n, sx, sy] = [w, h, 0, 0, 0, 0, 0]
    seen[s] = 1
    stack.push(s)
    while (stack.length) {
      const p = stack.pop()!
      const [x, y] = [p % w, (p / w) | 0]
      n++; sx += x; sy += y
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
      for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1); v++) for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) {
        const q = v * w + u
        if (m[q] && !seen[q]) { seen[q] = 1; stack.push(q) }
      }
    }
    out.push({ x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, area: n, cx: sx / n, cy: sy / n })
  }
  return out
}

/** Removes everything a 9 x 9 square does not fit in. Outside the image does not count against a pixel. */
export function open9(m: Uint8Array, w: number, h: number): Uint8Array {
  const pass = (src: Uint8Array, along: boolean, want: number): Uint8Array => {
    const out = new Uint8Array(src.length)
    const [len, lines, step, jump] = along ? [w, h, 1, w] : [h, w, w, 1]
    for (let l = 0; l < lines; l++) {
      let last = -9
      const base = l * jump
      // `last` is the nearest pixel so far that decides, seen from four pixels ahead.
      for (let i = 0; i < len + 4; i++) {
        if (i < len && (src[base + i * step] ? 1 : 0) === want) last = i
        const at = i - 4
        if (at >= 0) out[base + at * step] = last >= at - 4 ? want : 1 - want
      }
    }
    return out
  }
  return pass(pass(pass(pass(m, true, 0), false, 0), true, 1), false, 1)
}

/** Squared distance of every pixel to the nearest one set in `m`. */
export function distance2(m: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e12
  const f = Float32Array.from(m, (v) => (v ? 0 : INF))
  const n = Math.max(w, h)
  const [line, v, z] = [new Float64Array(n), new Int32Array(n), new Float64Array(n + 1)]
  const run = (base: number, step: number, len: number) => {
    for (let i = 0; i < len; i++) line[i] = f[base + i * step]
    let k = 0
    v[0] = 0; z[0] = -INF; z[1] = INF
    const cut = (q: number, p: number) => (line[q] + q * q - line[p] - p * p) / (2 * (q - p))
    for (let q = 1; q < len; q++) {
      let s = cut(q, v[k])
      while (s <= z[k]) s = cut(q, v[--k])
      v[++k] = q; z[k] = s; z[k + 1] = INF
    }
    k = 0
    for (let q = 0; q < len; q++) {
      while (z[k + 1] < q) k++
      f[base + q * step] = (q - v[k]) ** 2 + line[v[k]]
    }
  }
  for (let x = 0; x < w; x++) run(x, w, h)
  for (let y = 0; y < h; y++) run(y * w, 1, w)
  return f
}

/** Pixels whose centre lies inside the outline, given in pixels. */
export function fillPolygon(points: readonly Point[], w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    const cy = y + 0.5
    const xs: number[] = []
    for (let i = 0; i < points.length; i++) {
      const [a, b] = [points[i], points[(i + 1) % points.length]]
      if (a[1] <= cy !== b[1] <= cy) xs.push(a[0] + ((cy - a[1]) / (b[1] - a[1])) * (b[0] - a[0]))
    }
    xs.sort((a, b) => a - b)
    for (let i = 0; i + 1 < xs.length; i += 2) out.fill(1, y * w + Math.min(w, Math.max(0, Math.ceil(xs[i] - 0.5))), y * w + Math.min(w, Math.max(0, Math.ceil(xs[i + 1] - 0.5))))
  }
  return out
}

/** Outline of the first blob met from the top, along pixel edges, with points closer than `eps` to the line left out. */
export function outline(m: Uint8Array, w: number, eps = 1): Point[] {
  const start = m.indexOf(1)
  if (start < 0) return []
  const h = m.length / w
  const on = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && m[y * w + x] === 1
  const [sx, sy] = [start % w, (start / w) | 0]
  // Walks with the mask on the right: 0 right, 1 down, 2 left, 3 up.
  const STEP = [[1, 0], [0, 1], [-1, 0], [0, -1]]
  const AHEAD = [[[0, -1], [0, 0]], [[0, 0], [-1, 0]], [[-1, 0], [-1, -1]], [[-1, -1], [0, -1]]]
  let [x, y, d] = [sx, sy, 0]
  const pts: Point[] = [[x, y]]
  for (let guard = 0; guard < 4 * m.length; guard++) {
    x += STEP[d][0]; y += STEP[d][1]
    if (x === sx && y === sy) break
    const [l, r] = AHEAD[d].map(([dx, dy]) => on(x + dx, y + dy))
    const next = !r ? (d + 1) % 4 : l ? (d + 3) % 4 : d
    if (next !== d) pts.push([x, y])
    d = next
  }
  const thin = (a: number, b: number): Point[] => {
    const [p, q] = [pts[a], pts[b % pts.length]]
    const len = Math.hypot(q[0] - p[0], q[1] - p[1])
    let [far, at] = [0, -1]
    for (let i = a + 1; i < b; i++) {
      const [ux, uy] = [pts[i][0] - p[0], pts[i][1] - p[1]]
      const dist = len ? Math.abs((q[0] - p[0]) * uy - (q[1] - p[1]) * ux) / len : Math.hypot(ux, uy)
      if (dist > far) [far, at] = [dist, i]
    }
    return far > eps ? [...thin(a, at), ...thin(at, b)] : [p]
  }
  return pts.length > 3 ? thin(0, pts.length) : pts
}
