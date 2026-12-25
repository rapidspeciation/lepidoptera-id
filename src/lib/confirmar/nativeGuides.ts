/**
 * Native bilingual Confirmar guides: the loader for `confirmar/confirmar_native_guides.json`, and the
 * label and arrow geometry shared by the on-screen SVG overlay and the PDF renderer.
 */
export type GuideLocale = 'en' | 'es'

export interface RichSpan {
  text: string
  bold?: boolean
  italic?: boolean
}

export interface NativeGuideNote {
  title: string
  body: string
  amber?: boolean
}

export interface NativeGuideLocaleMeta {
  region: string
  regionDetail: string | null
  viewBadge: string | null
  subtitle: string | null
  subspeciesA: string | null
  subspeciesB: string | null
  speciesSubtitleA: string | null
  subspeciesPills: string[] | null
  wingspanA: string | null
  wingspanB: string | null
  fieldNote: NativeGuideNote | null
  fieldTip: NativeGuideNote | null
  /** Photo attribution. The CC licenses require it wherever the panels are shown. */
  footer: string
}

export interface NativeGuideArrow {
  x0En: number
  y0En: number
  x0Es: number
  y0Es: number
  x1: number
  y1: number
  color: string
  halo?: string
  width?: number
  head?: number
}

export interface NativeGuidePill {
  role: 'callout' | 'callout_note' | 'sex_tag'
  cxEn: number
  cyEn: number
  cxEs: number
  cyEs: number
  anchor: 'mm' | 'lm' | 'rm'
  en: string
  es: string
  bg: string
  border: string
  color: string
  fontSize?: number
}

type Bilingual = Record<GuideLocale, string>

export interface NativeGuidePanel {
  side: 'a' | 'b' | 'ab'
  path: string
  width: number
  height: number
  bytes: number
  sha256: string
  viewTag?: Bilingual | null
  columnLabel?: Bilingual | null
  overlayTitle?: (Bilingual & { x: number; y: number }) | null
  /** Already drawn in the panel image (Latin names, so they need no translation). */
  silhouetteLabels?: string[]
  arrows: NativeGuideArrow[]
  pills: NativeGuidePill[]
}

export interface NativeGuideStepText {
  title: string
  view: string | null
  caution: string | null
  captionA: RichSpan[]
  captionB: RichSpan[]
}

export interface NativeGuideStep {
  num: number
  singleStage?: boolean
  en: NativeGuideStepText
  es: NativeGuideStepText
  panels: NativeGuidePanel[]
}

export interface NativeGuide {
  cardId: string
  pairId: string
  wave: string
  layoutKind: 'studio_dv' | 'field_cc'
  speciesA: string
  speciesB: string
  taxonA: string
  taxonB: string
  thumb: { path: string; width: number; height: number; bytes: number; sha256: string }
  en: NativeGuideLocaleMeta
  es: NativeGuideLocaleMeta
  steps: NativeGuideStep[]
}

export interface NativeGuideDoc {
  schema: 'confirmar-native-guides/1'
  counts: { guides: number; steps: number; panels: number; thumbs: number; panelBytes: number; thumbBytes: number }
  guides: Record<string, NativeGuide>
}

/** Fixed line above every guide, on screen and in the PDF. */
export const GUIDE_KICKER: Bilingual = { en: 'How to tell them apart', es: 'Cómo distinguirlas' }

const defaultBase = () => import.meta.env?.BASE_URL ?? './'
const withSlash = (base: string) => (base.endsWith('/') ? base : `${base}/`)

const docMemo = new Map<string, Promise<NativeGuideDoc>>()

/** Loads the guides once per base URL; a failed load is forgotten so the next call tries again. */
export function loadNativeGuides(
  baseUrl = defaultBase(),
  fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
): Promise<NativeGuideDoc> {
  const url = `${withSlash(baseUrl)}confirmar/confirmar_native_guides.json`
  const known = docMemo.get(url)
  if (known) return known
  const loading = (async () => {
    const res = await fetchImpl(url, { credentials: 'same-origin' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const doc = (await res.json()) as NativeGuideDoc
    if (doc.schema !== 'confirmar-native-guides/1') throw new Error(`Unexpected guide schema: ${doc.schema}`)
    return doc
  })()
  docMemo.set(url, loading)
  loading.catch(() => docMemo.delete(url))
  return loading
}

/** Address of a panel or preview, versioned by its content. */
export function panelUrl(panel: Pick<NativeGuidePanel, 'path' | 'sha256'>, baseUrl = defaultBase()): string {
  return `${withSlash(baseUrl)}${panel.path}?v=${panel.sha256.slice(0, 10)}`
}

const LICENSE_URLS: [RegExp, string][] = [
  [/\bCC BY(?!-)/, 'creativecommons.org/licenses/by/4.0'],
  [/\bCC BY-SA\b/, 'creativecommons.org/licenses/by-sa/4.0'],
  [/\bCC0\b/, 'creativecommons.org/publicdomain/zero/1.0'],
]
const EDITED: Bilingual = { en: 'Cropped & annotated', es: 'Recortadas y anotadas' }

/**
 * What the Creative Commons licenses ask for besides the names in `footer`: that the photos were changed,
 * and where to read each license used. Null for the guides made from museum photos.
 */
export function licenseNotice(guide: NativeGuide, locale: GuideLocale): { edited: string; urls: string[] } | null {
  if (guide.layoutKind !== 'field_cc') return null
  const urls = LICENSE_URLS.filter(([license]) => license.test(guide[locale].footer)).map(([, url]) => url)
  return { edited: EDITED[locale], urls }
}

export const guidePanels = (guide: NativeGuide): NativeGuidePanel[] => guide.steps.flatMap((s) => s.panels)

// --- Overlay geometry, in panel pixels ---

export const OVERLAY_SANS = "'Fira Sans', system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
export const OVERLAY_SERIF = "Georgia, 'Times New Roman', serif"

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

export interface PlacedLabel extends Box {
  text: string
  fontSize: number
  bg: string
  border: string
  color: string
}

export interface PlacedArrow {
  x0: number
  y0: number
  /** End of the shaft, at the base of the arrowhead. */
  xs: number
  ys: number
  head: [number, number][]
  color: string
  halo: string | null
  width: number
}

export interface PanelOverlay {
  arrows: PlacedArrow[]
  pills: PlacedLabel[]
  viewTag: PlacedLabel | null
  columnLabel: (PlacedLabel & { dot: string }) | null
  title: { x: number; y: number; text: string; fontSize: number; color: string } | null
}

let measureCtx: CanvasRenderingContext2D | null | undefined
const widthMemo = new Map<string, number>()

/** Width without a canvas: on the wide side, so no common system font is wider than its label. */
export function estimateTextWidth(text: string, fontSize: number, bold: boolean): number {
  return text.length * fontSize * (bold ? 0.62 : 0.6)
}

/** Text width at `fontSize`, measured with the browser's own font, or estimated without a canvas. */
function textWidth(text: string, fontSize: number, style: string): number {
  if (measureCtx === undefined) {
    measureCtx =
      typeof document !== 'undefined' && typeof CanvasRenderingContext2D !== 'undefined'
        ? document.createElement('canvas').getContext('2d')
        : null
  }
  if (!measureCtx) return estimateTextWidth(text, fontSize, style.startsWith('600'))
  const key = `${style}|${text}`
  let per100 = widthMemo.get(key)
  if (per100 === undefined) {
    measureCtx.font = style
    per100 = measureCtx.measureText(text).width
    widthMemo.set(key, per100)
  }
  return (per100 * fontSize) / 100
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const EDGE = 4

/** Keeps a box inside the panel, so no label is cut off at an edge. */
export function clampBox(box: Box, width: number, height: number): Box {
  const w = Math.min(box.w, width - 2 * EDGE)
  const h = Math.min(box.h, height - 2 * EDGE)
  return { w, h, x: clamp(box.x, EDGE, width - EDGE - w), y: clamp(box.y, EDGE, height - EDGE - h) }
}

function placePill(pill: NativeGuidePill, panel: NativeGuidePanel, locale: GuideLocale, scale: number): PlacedLabel {
  const text = pill[locale]
  const cx = (locale === 'en' ? pill.cxEn : pill.cxEs) * panel.width
  const cy = (locale === 'en' ? pill.cyEn : pill.cyEs) * panel.height
  const wanted = (pill.fontSize ?? 14.5) * scale
  const natural = textWidth(text, wanted, `600 100px ${OVERLAY_SANS}`)
  const pad = wanted * 0.72
  const w = natural + 2 * pad
  const h = wanted * 1.84
  const x = pill.anchor === 'lm' ? cx : pill.anchor === 'rm' ? cx - w : cx - w / 2
  const box = clampBox({ x, y: cy - h / 2, w, h }, panel.width, panel.height)
  // Wider than the whole panel: shrink the text to fit instead of cutting it.
  const fontSize = wanted * Math.min(1, box.w / w)
  return { ...box, text, fontSize, bg: pill.bg, border: pill.border, color: pill.color }
}

function placeCornerLabel(text: string, panel: NativeGuidePanel, scale: number, serif: boolean): Box & { fontSize: number } {
  const wanted = (serif ? 14.5 : 12.5) * scale
  const natural = textWidth(text, wanted, serif ? `italic 100px ${OVERLAY_SERIF}` : `600 100px ${OVERLAY_SANS}`)
  const w = natural + wanted * (serif ? 2.2 : 1.3)
  const box = clampBox({ x: serif ? 10 : 6, y: serif ? 11 : 6, w, h: wanted * 1.75 }, panel.width, panel.height)
  return { ...box, fontSize: wanted * Math.min(1, box.w / w) }
}

interface ArrowEnds {
  tail: Point
  tip: Point
  /** Index of the pill the arrow starts from, or -1. */
  owner: number
  /** Length as drawn on the original plate. */
  natural: number
}

type Point = [number, number]

/** An arrow starts from the first pill whose edge is this close to its stored tail. */
const OWNER_REACH = 18
/** No label comes closer than this to an arrow tip, so the mark it points at stays visible. */
export const TIP_CLEARANCE = 6
/** Shaft that must show outside the labels, for every arrow longer than `LONG_ARROW` on the plate. */
export const MIN_SHAFT = 16
export const LONG_ARROW = 22

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const near = ([x, y]: Point, b: Box, pad: number) =>
  x > b.x - pad && x < b.x + b.w + pad && y > b.y - pad && y < b.y + b.h + pad

/** The part of the straight line a-b, as fractions of its length, that lies inside a box. */
function insideSpan([ax, ay]: Point, [bx, by]: Point, box: Box): Point | null {
  let from = 0
  let to = 1
  for (const [start, delta, lo, hi] of [[ax, bx - ax, box.x, box.x + box.w], [ay, by - ay, box.y, box.y + box.h]]) {
    if (!delta) {
      if (start <= lo || start >= hi) return null
      continue
    }
    const t1 = (lo - start) / delta
    const t2 = (hi - start) / delta
    from = Math.max(from, Math.min(t1, t2))
    to = Math.min(to, Math.max(t1, t2))
  }
  return from < to ? [from, to] : null
}

/** Length of an arrow, tip included, that is not hidden under any label. */
export function visibleShaft(tail: Point, tip: Point, boxes: Box[]): number {
  const spans = boxes.flatMap((b) => { const s = insideSpan(tail, tip, b); return s ? [s] : [] }).sort((a, b) => a[0] - b[0])
  let hidden = 0
  let reached = 0
  for (const [from, to] of spans) {
    hidden += Math.max(0, to - Math.max(from, reached))
    reached = Math.max(reached, to)
  }
  return (1 - hidden) * Math.hypot(tip[0] - tail[0], tip[1] - tail[1])
}

function arrowEnds(arrow: NativeGuideArrow, panel: NativeGuidePanel, locale: GuideLocale, pills: Box[]): ArrowEnds {
  const x0 = (locale === 'en' ? arrow.x0En : arrow.x0Es) * panel.width
  const y0 = (locale === 'en' ? arrow.y0En : arrow.y0Es) * panel.height
  const tip: Point = [arrow.x1 * panel.width, arrow.y1 * panel.height]
  const natural = Math.hypot(tip[0] - x0, tip[1] - y0)
  // The stored tail touches the pill as it was drawn on the plate. The device font can make the pill
  // a little narrower or wider, so pull a nearby tail onto its edge (the pill is painted on top).
  for (const [owner, p] of pills.entries()) {
    const nx = clamp(x0, p.x + 2, p.x + p.w - 2)
    const ny = clamp(y0, p.y + 2, p.y + p.h - 2)
    if (Math.hypot(nx - x0, ny - y0) <= OWNER_REACH) return { tail: [nx, ny], tip, owner, natural }
  }
  return { tail: [x0, y0], tip, owner: -1, natural }
}

/** Where the shortest line from `tip` meets a round-ended pill, 2 px under its border. */
function tailOnPill([x, y]: Point, p: Box): Point {
  const r = Math.min(p.w, p.h) / 2
  const cx = clamp(x, p.x + r, p.x + p.w - r)
  const cy = clamp(y, p.y + r, p.y + p.h - r)
  const d = Math.hypot(x - cx, y - cy) || 1
  return [cx + ((x - cx) / d) * (r - 2), cy + ((y - cy) / d) * (r - 2)]
}

function drawArrow(arrow: NativeGuideArrow, { tail: [x0, y0], tip: [x1, y1] }: ArrowEnds): PlacedArrow {
  const length = Math.hypot(x1 - x0, y1 - y0) || 1
  const ux = (x1 - x0) / length
  const uy = (y1 - y0) / length
  const head = Math.min(arrow.head ?? 9.5, length)
  const half = head * 0.5
  const xs = x1 - ux * head
  const ys = y1 - uy * head
  return {
    x0, y0, xs, ys,
    head: [[x1, y1], [xs - uy * half, ys + ux * half], [xs + uy * half, ys - ux * half]],
    color: arrow.color,
    halo: arrow.halo ?? null,
    width: arrow.width ?? 2.2,
  }
}

/** Whether pill `i` hides a label, an arrow tip or most of an arrow. */
function pillCollides(i: number, pills: Box[], fixed: Box[], ends: ArrowEnds[]): boolean {
  const pill = pills[i]
  return fixed.some((b) => overlaps(pill, b)) ||
    pills.some((b, k) => k !== i && overlaps(pill, b)) ||
    ends.some((e) =>
      near(e.tip, pill, TIP_CLEARANCE) ||
      // Even an arrow drawn short must show once its pill has moved.
      (e.natural >= LONG_ARROW && insideSpan(e.tail, e.tip, pill) !== null && visibleShaft(e.tail, e.tip, pills) < MIN_SHAFT))
}

/**
 * At the original size a few plates still have a pill on a mark, an arrow or another label. Each such
 * pill moves the shortest way out, preferably straight back from the mark it points at.
 */
function separatePills(panel: NativeGuidePanel, pills: PlacedLabel[], fixed: Box[], ends: ArrowEnds[]): void {
  for (let i = pills.length - 1; i >= 0; i--) {
    if (!pillCollides(i, pills, fixed, ends)) continue
    const own = ends.filter((e) => e.owner === i)
    const start = pills[i]
    const from = own[0]
    const back = from
      ? Math.atan2(from.tail[1] - from.tip[1], from.tail[0] - from.tip[0])
      : Math.atan2(start.y + start.h / 2 - panel.height / 2, start.x + start.w / 2 - panel.width / 2)
    let best: { cost: number; box: Box; tails: Point[] } | null = null
    for (const [rank, turn] of [0, 0.25, -0.25, 0.5, -0.5, 0.75, -0.75, 1].entries()) {
      const angle = back + turn * Math.PI
      const weight = 1 + 0.15 * rank
      for (let d = 2; d <= 240 && (!best || d * weight < best.cost); d += 2) {
        const box = clampBox({ ...start, x: start.x + Math.cos(angle) * d, y: start.y + Math.sin(angle) * d }, panel.width, panel.height)
        const tails = own.map((e) => tailOnPill(e.tip, box))
        const movedPills = pills.map((p, k) => (k === i ? box : p))
        const movedEnds = ends.map((e) => (e.owner === i ? { ...e, tail: tails[own.indexOf(e)], natural: LONG_ARROW } : e))
        if (pillCollides(i, movedPills, fixed, movedEnds) || movedEnds.some((e) => e.owner === i && visibleShaft(e.tail, e.tip, movedPills) < MIN_SHAFT)) continue
        best = { cost: d * weight, box, tails }
        break
      }
    }
    if (!best) continue
    pills[i] = { ...start, ...best.box }
    own.forEach((e, k) => { e.tail = best!.tails[k] })
  }
}

/**
 * Places every label and arrow of a panel in one language. `labelScale` enlarges the labels for small
 * screens; it is reduced as far as needed, down to the original size, so that no label covers another
 * label, the mark an arrow points at, or the arrow itself.
 */
export function layoutPanel(panel: NativeGuidePanel, locale: GuideLocale, labelScale = 1): PanelOverlay {
  for (let scale = Math.max(1, labelScale); ; scale = Math.max(1, scale - 0.05)) {
    const pills = panel.pills.map((p) => placePill(p, panel, locale, scale))
    const tagText = panel.viewTag?.[locale]
    const viewTag = tagText
      ? { ...placeCornerLabel(tagText, panel, scale, false), text: tagText, bg: 'rgba(28,35,44,0.92)', border: 'transparent', color: '#ffffff' }
      : null
    const colText = panel.columnLabel?.[locale]
    const columnLabel = colText
      ? {
          ...placeCornerLabel(colText, panel, scale, true), text: colText, bg: '#fdfcf9', border: '#ddd6c8',
          color: panel.side === 'b' ? '#472860' : '#0d4a4f', dot: panel.side === 'b' ? '#613b80' : '#13666b',
        }
      : null
    const title = panel.overlayTitle
      ? {
          x: panel.overlayTitle.x * panel.width, y: panel.overlayTitle.y * panel.height,
          text: panel.overlayTitle[locale], fontSize: 14.5 * scale, color: '#46433c',
        }
      : null
    const fixed: Box[] = [viewTag, columnLabel, title && titleBox(title)].filter((b) => b !== null)
    const ends = panel.arrows.map((a) => arrowEnds(a, panel, locale, pills))
    const collides = pills.some((_, i) => pillCollides(i, pills, fixed, ends)) ||
      fixed.some((a, i) => fixed.slice(i + 1).some((b) => overlaps(a, b)))
    if (collides) {
      if (scale > 1) continue
      separatePills(panel, pills, fixed, ends)
    }
    return { pills, viewTag, columnLabel, title, arrows: panel.arrows.map((a, i) => drawArrow(a, ends[i])) }
  }
}

export function titleBox(title: NonNullable<PanelOverlay['title']>): Box {
  const w = textWidth(title.text, title.fontSize, `600 100px ${OVERLAY_SANS}`)
  const h = title.fontSize * 1.3
  return { x: title.x - w / 2, y: title.y - h / 2, w, h }
}
