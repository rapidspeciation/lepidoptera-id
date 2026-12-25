/**
 * Pure geometry for wing-box framing (Zoom-to-wings >= 1.4x gain) and numbered wing-box badges
 * with 44x44 px hit boxes and collision rail placement.
 */
import type { NormBox } from '../inference/types'

export const CROP_MARGIN = 0.78
export const MIN_GAIN = 1.4
export const BADGE = 24
export const TAP = 44
const STEP = BADGE + 2

export interface Size {
  w: number
  h: number
}

export interface FrameRect {
  left: number
  top: number
  width: number
  height: number
}

export interface CropViewRect {
  x: number
  y: number
  vw: number
  vh: number
  k: number
}

export function fitScale(fit: 'contain' | 'cover', W: number, H: number, CW: number, CH: number): number {
  return fit === 'cover' ? Math.max(CW / W, CH / H) : Math.min(CW / W, CH / H)
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

export function cropView(
  box: NormBox | null | undefined,
  nat: Size | null | undefined,
  frame: Size | null | undefined,
  fit: 'contain' | 'cover' = 'contain',
): CropViewRect | null {
  const W = nat?.w
  const H = nat?.h
  const CW = frame?.w
  const CH = frame?.h
  if (!Array.isArray(box) || box.length !== 4 || !W || !H || !CW || !CH) return null
  const bw = Math.max(1, (box[2] - box[0]) * W)
  const bh = Math.max(1, (box[3] - box[1]) * H)
  const k = Math.max(bw / CW, bh / CH) / CROP_MARGIN
  if (k >= Math.min(W / CW, H / CH)) return null
  if (1 / k < MIN_GAIN * fitScale(fit, W, H, CW, CH)) return null
  const vw = CW * k
  const vh = CH * k
  return {
    x: clamp(((box[0] + box[2]) / 2) * W - vw / 2, 0, W - vw),
    y: clamp(((box[1] + box[3]) / 2) * H - vh / 2, 0, H - vh),
    vw,
    vh,
    k,
  }
}

const pct = (v: number, of: number) => `${((v / of) * 100).toFixed(3)}%`
const px = (v: number) => `${Number(v.toFixed(2))}px`

export function cropLayout(opts: {
  box?: NormBox | null
  nat: Size
  frame: Size
  fit?: 'contain' | 'cover'
  zoomed?: boolean
  hasViewBox?: boolean
}) {
  const fit = opts.fit ?? 'contain'
  const zoomed = opts.zoomed ?? true
  const W = opts.nat?.w || 0
  const H = opts.nat?.h || 0
  const CW = opts.frame?.w || 0
  const CH = opts.frame?.h || 0
  const view = cropView(opts.box, opts.nat, opts.frame, fit)
  const v = zoomed ? view : null
  if (v) {
    const rect: FrameRect = { left: -v.x / v.k, top: -v.y / v.k, width: W / v.k, height: H / v.k }
    if (opts.hasViewBox) {
      return {
        view: v,
        zoomable: true,
        rect,
        imgClass: 'fit-cover',
        imgStyle: {
          objectViewBox: `inset(${pct(v.y, H)} ${pct(W - v.x - v.vw, W)} ${pct(H - v.y - v.vh, H)} ${pct(v.x, W)})`,
        } as Record<string, string>,
      }
    }
    return {
      view: v,
      zoomable: true,
      rect,
      imgClass: 'boxed',
      imgStyle: {
        width: px(rect.width),
        height: px(rect.height),
        left: px(rect.left),
        top: px(rect.top),
        maxWidth: 'none',
      } as Record<string, string>,
    }
  }
  let rect: FrameRect | null = null
  if (W && H && CW && CH) {
    const s = fitScale(fit, W, H, CW, CH)
    rect = { left: (CW - W * s) / 2, top: (CH - H * s) / 2, width: W * s, height: H * s }
  }
  return {
    view: null,
    zoomable: Boolean(view),
    rect,
    imgClass: `fit-${fit === 'cover' ? 'cover' : 'contain'}`,
    imgStyle: null,
  }
}

export function boxInFrame(box: NormBox | null | undefined, rect: FrameRect | null): FrameRect | null {
  if (!rect || !Array.isArray(box)) return null
  return {
    left: rect.left + box[0] * rect.width,
    top: rect.top + box[1] * rect.height,
    width: (box[2] - box[0]) * rect.width,
    height: (box[3] - box[1]) * rect.height,
  }
}

export interface WingMarkInput {
  index: number
  box: NormBox
  badge?: boolean
  selected?: boolean
}

export interface PlacedWingMark extends WingMarkInput {
  rect: FrameRect
  badgeAt: { x: number; y: number } | null
  tap: boolean
}

export function placeMarks(
  marks: readonly WingMarkInput[],
  rect: FrameRect | null,
  frame: Size,
): (PlacedWingMark | null)[] {
  const CW = frame?.w || 0
  const CH = frame?.h || 0
  if (!rect || !CW || !CH || !Array.isArray(marks)) return []
  const maxX = CW - BADGE - 3
  const maxY = CH - BADGE - 3
  const placed: { x: number; y: number }[] = []
  const free = (x: number, y: number) =>
    placed.every((p) => Math.abs(p.x - x) >= BADGE || Math.abs(p.y - y) >= BADGE)
  const findSpot = (bx: number, by: number) => {
    for (let y = by; y <= maxY; y += STEP) {
      for (let x = bx; x <= maxX; x += STEP) if (free(x, y)) return { x, y }
    }
    for (let y = 3; y <= maxY; y += STEP) {
      for (let x = 3; x <= maxX; x += STEP) if (free(x, y)) return { x, y }
    }
    return null
  }
  const out = marks.map((m): PlacedWingMark | null => {
    const b = boxInFrame(m?.box, rect)
    if (!b) return null
    const cx = b.left + b.width / 2
    const cy = b.top + b.height / 2
    if (cx < 0 || cx > CW || cy < 0 || cy > CH) return null
    if (m.badge === false) return { ...m, rect: b, badgeAt: null, tap: false }
    const at = findSpot(clamp(Math.max(b.left, 0) + 3, 3, maxX), clamp(Math.max(b.top, 0) + 3, 3, maxY))
    if (at) placed.push(at)
    return { ...m, rect: b, badgeAt: at, tap: Boolean(at) }
  })

  const shown = out.filter((m): m is PlacedWingMark => Boolean(m?.badgeAt))
  const half = TAP / 2
  const center = (m: PlacedWingMark) => ({ x: m.badgeAt!.x + BADGE / 2, y: m.badgeAt!.y + BADGE / 2 })
  for (const a of shown) {
    const p = center(a)
    const inside = p.x - half >= 0 && p.y - half >= 0 && p.x + half <= CW && p.y + half <= CH
    const alone = shown.every((o) => {
      if (o === a) return true
      const q = center(o)
      return Math.abs(q.x - p.x) >= TAP || Math.abs(q.y - p.y) >= TAP
    })
    a.tap = inside && alone
  }
  return out
}
