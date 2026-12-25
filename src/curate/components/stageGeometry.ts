/** Where a point of the stage lies on the photo, whatever the zoom, the pan and the turn being previewed. No DOM. */
import type { ViewTransform } from '../../lib/media/zoomPan'
import { turnPoint } from '../pipeline/image'
import type { Point, RulerReading } from '../types'

/** What the photo strip below the stage switches on and off. */
export interface StageLayers { boxes: boolean; masks: boolean; card: boolean; ruler: boolean; caliper: boolean; colors: boolean }
export const DEFAULT_LAYERS: StageLayers = { boxes: true, masks: false, card: false, ruler: false, caliper: false, colors: false }

/** Size of the stage and of the photo lying unturned in its middle, in screen pixels at zoom 1. */
export interface StageFit { w: number; h: number; pw: number; ph: number; turn: number }

/** The largest photo of this shape that fits the stage once it is turned. */
export function fitPhoto(w: number, h: number, ratio: number, turn: number): StageFit {
  const pw = turn % 180 ? Math.min(h, w * ratio) : Math.min(w, h * ratio)
  return { w, h, pw, ph: pw / ratio, turn }
}
const shownSize = (f: StageFit): [number, number] => (f.turn % 180 ? [f.ph, f.pw] : [f.pw, f.ph])

/** Share of the photo as it shows, already turned. Outside the photo it goes below 0 or above 1. */
export function stageToShown([x, y]: Point, view: ViewTransform, f: StageFit): Point {
  const [sw, sh] = shownSize(f)
  return [((x - view.x) / view.s - (f.w - sw) / 2) / sw, ((y - view.y) / view.s - (f.h - sh) / 2) / sh]
}
/** Place on the stage of a share of the photo as it shows. */
export function shownToStage([x, y]: Point, view: ViewTransform, f: StageFit): Point {
  const [sw, sh] = shownSize(f)
  return [view.x + view.s * ((f.w - sw) / 2 + x * sw), view.y + view.s * ((f.h - sh) / 2 + y * sh)]
}
/** Share of the photo itself, the way every measure is saved. */
export const stageToPhoto = (p: Point, view: ViewTransform, f: StageFit): Point => turnPoint(stageToShown(p, view, f), 360 - f.turn)

export const inside = ([x, y]: Point): Point => [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))]

/** Crop that leaves the part right of `split` on screen, on a photo the page turns afterwards. */
export function rightOf(split: number, turn: number): string {
  const cut = `${(split * 100).toFixed(2)}%`
  return `inset(${({ 0: ['0', '0', '0', cut], 90: ['0', '0', cut, '0'], 180: ['0', cut, '0', '0'], 270: [cut, '0', '0', '0'] } as Record<number, string[]>)[turn].join(' ')})`
}

/** SVG paths of the short and the long ticks, in shares of a photo `w` by `h` pixels. */
export function tickPaths(r: RulerReading, w: number, h: number): { short: string; long: string } {
  const [dx, dy] = [(r.to[0] - r.from[0]) * w, (r.to[1] - r.from[1]) * h]
  const out = { short: '', long: '' }
  if (!(dx || dy) || !(r.step > 0)) return out
  // Ticks point to the right of the way the row runs: down, for a ruler lying along the photo.
  const [nx, ny] = [(-dy * r.step) / w, (dx * r.step) / h]
  for (let i = 0; r.offset + i * r.step <= 1; i++) {
    const t = r.offset + i * r.step
    const [x, y] = [r.from[0] + t * (r.to[0] - r.from[0]), r.from[1] + t * (r.to[1] - r.from[1])]
    const major = i % 10 === r.major
    const len = major ? 5 : 2.5
    out[major ? 'long' : 'short'] += `M${x.toFixed(5)} ${y.toFixed(5)}L${(x + nx * len).toFixed(5)} ${(y + ny * len).toFixed(5)}`
  }
  return out
}
