/** Small RGBA image operations for the Curate models. No DOM, so the worker and the tests run the same code. */
import type { NormBox } from '../../lib/inference/types'

export interface Rgba { width: number; height: number; data: Uint8ClampedArray }
export type Turn = 0 | 90 | 180 | 270
export const normTurn = (deg: number): Turn => ((((Math.round(deg / 90) * 90) % 360) + 360) % 360) as Turn

export function cropImage(img: Rgba, x0: number, y0: number, w: number, h: number): Rgba {
  const out = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y++) {
    const s = ((y0 + y) * img.width + x0) * 4
    out.set(img.data.subarray(s, s + w * 4), y * w * 4)
  }
  return { width: w, height: h, data: out }
}

/** Turned clockwise by quarter turns. */
export function turnImage(img: Rgba, clockwise: number): Rgba {
  const t = normTurn(clockwise)
  if (!t) return img
  const { width: W, height: H } = img
  const [w, h] = t === 180 ? [W, H] : [H, W]
  const from = new Uint32Array(img.data.buffer, img.data.byteOffset, W * H)
  const to = new Uint32Array(w * h)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = t === 90 ? x * w + (H - 1 - y) : t === 180 ? (H - 1 - y) * w + (W - 1 - x) : (W - 1 - x) * w + y
      to[d] = from[y * W + x]
    }
  }
  return { width: w, height: h, data: new Uint8ClampedArray(to.buffer) }
}

/** A box of a photo, once that photo is turned clockwise. */
export function turnBox([x0, y0, x1, y1]: NormBox, clockwise: number): NormBox {
  switch (normTurn(clockwise)) {
    case 90: return [1 - y1, x0, 1 - y0, x1]
    case 180: return [1 - x1, 1 - y1, 1 - x0, 1 - y0]
    case 270: return [y0, 1 - x1, y1, 1 - x0]
    default: return [x0, y0, x1, y1]
  }
}

/** A point of a photo, once that photo is turned clockwise. */
export function turnPoint([x, y]: readonly [number, number], clockwise: number): [number, number] {
  switch (normTurn(clockwise)) {
    case 90: return [1 - y, x]
    case 180: return [1 - x, 1 - y]
    case 270: return [y, 1 - x]
    default: return [x, y]
  }
}
