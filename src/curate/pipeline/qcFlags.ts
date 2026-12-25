/** Quick photo checks on a small copy of the photo. They ask for a second look and never reject a photo. */
import type { QcFlags, QcIssue } from '../types'

/** Longest side of the copy the checks run on, so the limits below mean the same for every camera. */
export const QC_EDGE = 512
/**
 * Checked on 96 ordinary specimen and field photos: sharpness 335 or more, and 20 or less once blurred by 0.6 % of the
 * long side. Burnt-out area 0.09 at most (clear wings on white), and 95th percentile of brightness 103 or more.
 */
export const QC_LIMITS = { sharpness: 45, blown: 0.12, dark: 90 } as const
const TILES = 8

export function luminance(rgba: Uint8ClampedArray | Uint8Array, count: number): Float32Array {
  const y = new Float32Array(count)
  for (let i = 0, p = 0; i < count; i++, p += 4) y[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]
  return y
}

/**
 * Laplacian variance of the sharpest tenth of an 8 x 8 grid. A plain museum background has no detail,
 * so a whole-photo average would call every small specimen blurry.
 */
export function laplacianSharpness(y: Float32Array, w: number, h: number): number {
  const sum = new Float64Array(TILES * TILES)
  const sq = new Float64Array(TILES * TILES)
  const n = new Float64Array(TILES * TILES)
  for (let r = 1; r < h - 1; r++) {
    const row = Math.floor((r * TILES) / h) * TILES
    for (let c = 1; c < w - 1; c++) {
      const i = r * w + c
      const v = 4 * y[i] - y[i - 1] - y[i + 1] - y[i - w] - y[i + w]
      const k = row + Math.floor((c * TILES) / w)
      sum[k] += v
      sq[k] += v * v
      n[k]++
    }
  }
  const variance = Array.from(n, (m, k) => (m ? sq[k] / m - (sum[k] / m) ** 2 : 0)).sort((a, b) => b - a)
  const top = variance.slice(0, Math.ceil(variance.length / 10))
  return top.reduce((a, b) => a + b, 0) / top.length
}

const BLOWN = 252

/** Pixels of a pure white backdrop: blown ones joined to the edge of the photo. A white backdrop is not a fault. */
function backdropPixels(blown: Uint8Array, w: number, h: number): number {
  const stack: number[] = []
  const push = (i: number) => { if (blown[i] === 1) { blown[i] = 2; stack.push(i) } }
  for (let c = 0; c < w; c++) { push(c); push((h - 1) * w + c) }
  for (let r = 0; r < h; r++) { push(r * w); push(r * w + w - 1) }
  let n = 0
  while (stack.length) {
    const i = stack.pop()!
    const c = i % w
    n++
    if (c) push(i - 1)
    if (c < w - 1) push(i + 1)
    if (i >= w) push(i - w)
    if (i < (h - 1) * w) push(i + w)
  }
  return n
}

export function measureQc(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): QcFlags {
  const count = w * h
  const y = luminance(rgba, count)
  const hist = new Uint32Array(256)
  const white = new Uint8Array(count)
  let blown = 0
  for (let i = 0, p = 0; i < count; i++, p += 4) {
    hist[Math.min(255, Math.round(y[i]))]++
    if (rgba[p] >= BLOWN && rgba[p + 1] >= BLOWN && rgba[p + 2] >= BLOWN) { white[i] = 1; blown++ }
  }
  let brightP95 = 255
  for (let left = count * 0.05; brightP95 > 0 && (left -= hist[brightP95]) > 0; brightP95--);
  const backdrop = backdropPixels(white, w, h)
  const qc = { sharpness: laplacianSharpness(y, w, h), blownFraction: (blown - backdrop) / Math.max(1, count - backdrop), brightP95 }
  return { ...qc, issues: qcIssues(qc) }
}

/** `wings` is the number of wings the detector found, or null when the AI has not seen the photo. */
export function qcIssues(qc: Pick<QcFlags, 'sharpness' | 'blownFraction' | 'brightP95'>, wings: number | null = null): QcIssue[] {
  const issues: QcIssue[] = []
  const dark = qc.brightP95 < QC_LIMITS.dark
  if (dark) issues.push('underexposed')
  // Dim photos lose contrast, so their sharpness is judged on the range they have.
  const contrast = dark ? Math.max(0.1, qc.brightP95 / 200) ** 2 : 1
  if (qc.sharpness < QC_LIMITS.sharpness * contrast) issues.push('blurry')
  if (qc.blownFraction >= QC_LIMITS.blown) issues.push('overexposed')
  // Four wings when spread, one or two when closed. None, or three, needs a look.
  if (wings === 0 || wings === 3) issues.push('missingWings')
  return issues
}
