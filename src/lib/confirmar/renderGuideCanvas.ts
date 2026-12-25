/**
 * Draws a complete Confirmar guide in one language onto an off-screen canvas and returns it as a JPEG,
 * ready for the PDF writer. Always light, since the result is meant for paper and messaging apps.
 */
import {
  GUIDE_KICKER, OVERLAY_SANS, OVERLAY_SERIF, guidePanels, layoutPanel, licenseNotice, panelUrl,
  type GuideLocale, type NativeGuide, type NativeGuidePanel, type NativeGuideStep, type RichSpan,
} from './nativeGuides'

const WIDTH = 1400
const MARGIN = 44
const INNER = WIDTH - 2 * MARGIN
const PAD = 26
const GAP = 24
const COLUMN = (INNER - 2 * PAD - GAP) / 2
/** iOS Safari refuses canvases above 16.7 megapixels. */
const MAX_PIXELS = 16_000_000

/** Light Morpho cobalt-blue archival tokens (`styles/tokens.css`). */
const C = {
  canvas: '#FAF8F3', surface: '#FFFFFF', recessed: '#EFECE4', ink: '#1C1B1A', ink2: '#45423D', muted: '#625E57',
  line: '#CBC6BC', a: '#0C4AA3', b: '#712A76', warn: '#804301', warnBg: '#FBF1DC',
}

type PanelImage = CanvasImageSource & { close?: () => void }

export interface RenderedGuide {
  jpeg: Uint8Array
  width: number
  height: number
}

export function renderScale(deviceMemory: number | undefined, logicalHeight: number): number {
  const wanted = deviceMemory !== undefined && deviceMemory < 4 ? 1 : 1.5
  return Math.min(wanted, Math.sqrt(MAX_PIXELS / (WIDTH * logicalHeight)))
}

async function loadPanelImage(url: string): Promise<PanelImage> {
  const res = await fetch(url, { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  const blob = await res.blob()
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob)
  const src = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.src = src
    await img.decode()
    return img
  } finally {
    URL.revokeObjectURL(src)
  }
}

interface TextStyle {
  size: number
  line: number
  color: string
  boldColor?: string
  weight?: number
  family?: string
  italic?: boolean
}

class Painter {
  /** While measuring, everything is laid out but nothing is drawn. */
  painting = false
  constructor(readonly ctx: CanvasRenderingContext2D) {}

  measure(block: () => number): number {
    const before = this.painting
    this.painting = false
    const height = block()
    this.painting = before
    return height
  }

  font(style: TextStyle, bold = false, italic = false): string {
    const weight = bold ? 700 : (style.weight ?? 400)
    return `${style.italic || italic ? 'italic ' : ''}${weight} ${style.size}px ${style.family ?? OVERLAY_SANS}`
  }

  box(x: number, y: number, w: number, h: number, radius: number, fill: string, stroke?: string, lineWidth = 1.5) {
    if (!this.painting) return
    const { ctx } = this
    const r = Math.min(radius, w / 2, h / 2)
    ctx.beginPath()
    ctx.moveTo(x + r, y)
    ctx.arcTo(x + w, y, x + w, y + h, r)
    ctx.arcTo(x + w, y + h, x, y + h, r)
    ctx.arcTo(x, y + h, x, y, r)
    ctx.arcTo(x, y, x + w, y, r)
    ctx.closePath()
    ctx.fillStyle = fill
    ctx.fill()
    if (stroke) {
      ctx.strokeStyle = stroke
      ctx.lineWidth = lineWidth
      ctx.stroke()
    }
  }

  /** Wrapped rich text; returns the height used. */
  text(spans: string | RichSpan[], x: number, y: number, maxWidth: number, style: TextStyle, align: 'left' | 'center' = 'left'): number {
    const { ctx } = this
    const list = typeof spans === 'string' ? [{ text: spans }] : spans
    type Piece = { text: string; font: string; color: string; width: number }
    const lines: { pieces: Piece[]; width: number }[] = [{ pieces: [], width: 0 }]
    for (const span of list as RichSpan[]) {
      const font = this.font(style, span.bold, span.italic)
      const color = span.bold ? (style.boldColor ?? style.color) : style.color
      ctx.font = font
      for (const text of span.text.match(/\s+|\S+/g) ?? []) {
        const width = ctx.measureText(text).width
        let line = lines[lines.length - 1]
        const blank = !text.trim()
        // Punctuation glued to the previous span ("spots" + ",") stays on its line.
        const glued = !blank && line.pieces.length > 0 && line.pieces[line.pieces.length - 1].text.trim() !== ''
        if (!blank && !glued && line.width + width > maxWidth && line.pieces.length) {
          line = { pieces: [], width: 0 }
          lines.push(line)
        }
        if (blank && !line.pieces.length) continue
        line.pieces.push({ text, font, color, width })
        line.width += width
      }
    }
    if (this.painting) {
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'left'
      lines.forEach((line, i) => {
        let at = align === 'center' ? x + (maxWidth - line.width) / 2 : x
        for (const piece of line.pieces) {
          ctx.font = piece.font
          ctx.fillStyle = piece.color
          ctx.fillText(piece.text, at, y + style.line * (i + 0.5))
          at += piece.width
        }
      })
    }
    return lines.length * style.line
  }

  /** Warning triangle in a `size` square, like the one on screen. */
  warning(x: number, y: number, size: number, color: string) {
    if (!this.painting) return
    const { ctx } = this
    ctx.strokeStyle = color
    ctx.fillStyle = color
    ctx.lineWidth = size * 0.1
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(x + size * 0.5, y + size * 0.1)
    ctx.lineTo(x + size * 0.95, y + size * 0.88)
    ctx.lineTo(x + size * 0.05, y + size * 0.88)
    ctx.closePath()
    ctx.stroke()
    ctx.beginPath()
    ctx.moveTo(x + size * 0.5, y + size * 0.38)
    ctx.lineTo(x + size * 0.5, y + size * 0.58)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(x + size * 0.5, y + size * 0.74, size * 0.06, 0, Math.PI * 2)
    ctx.fill()
  }

  chipWidth(text: string, size = 16): number {
    this.ctx.font = this.font({ size, line: 0, color: '', weight: 600 })
    return this.ctx.measureText(text).width + size * 1.5
  }

  /** Rounded label; returns its width. */
  chip(text: string, x: number, y: number, color: string, size = 16): number {
    const width = this.chipWidth(text, size)
    this.box(x, y, width, size * 1.9, size, C.recessed, C.line)
    this.text(text, x + size * 0.75, y, Infinity, { size, line: size * 1.9, color, weight: 600 })
    return width
  }
}

function drawPanel(p: Painter, image: PanelImage, panel: NativeGuidePanel, locale: GuideLocale, x: number, y: number, width: number) {
  if (!p.painting) return
  const { ctx } = p
  const scale = width / panel.width
  const overlay = layoutPanel(panel, locale)
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(scale, scale)
  ctx.drawImage(image, 0, 0, panel.width, panel.height)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const a of overlay.arrows) {
    const shaft = (color: string, lineWidth: number) => {
      ctx.strokeStyle = color
      ctx.lineWidth = lineWidth
      ctx.beginPath()
      ctx.moveTo(a.x0, a.y0)
      ctx.lineTo(a.xs, a.ys)
      ctx.stroke()
    }
    const head = () => {
      ctx.beginPath()
      a.head.forEach(([hx, hy], i) => (i ? ctx.lineTo(hx, hy) : ctx.moveTo(hx, hy)))
      ctx.closePath()
    }
    if (a.halo) {
      shaft(a.halo, a.width + 2.6)
      head()
      ctx.lineWidth = 2.6
      ctx.stroke()
    }
    shaft(a.color, a.width)
    head()
    ctx.fillStyle = a.color
    ctx.fill()
  }
  const label = (l: { x: number; y: number; w: number; h: number; text: string; fontSize: number; bg: string; border: string; color: string }, radius: number) => {
    p.box(l.x, l.y, l.w, l.h, radius, l.bg, l.border, 1.4)
    p.text(l.text, l.x, l.y, l.w, { size: l.fontSize, line: l.h, color: l.color, weight: 600 }, 'center')
  }
  if (overlay.viewTag) label(overlay.viewTag, 4)
  if (overlay.columnLabel) {
    const l = overlay.columnLabel
    p.box(l.x, l.y, l.w, l.h, l.h / 2, l.bg, l.border)
    ctx.fillStyle = l.dot
    ctx.beginPath()
    ctx.arc(l.x + l.fontSize * 0.75, l.y + l.h / 2, l.fontSize * 0.24, 0, Math.PI * 2)
    ctx.fill()
    p.text(l.text, l.x + l.fontSize * 1.3, l.y, Infinity, { size: l.fontSize, line: l.h, color: l.color, family: OVERLAY_SERIF, italic: true })
  }
  if (overlay.title) {
    const { x: tx, y: ty, text, fontSize, color } = overlay.title
    p.text(text, tx - 300, ty - fontSize, 600, { size: fontSize, line: fontSize * 2, color, weight: 600 }, 'center')
  }
  overlay.pills.forEach((l) => label(l, l.h / 2))
  ctx.restore()
}

function drawGuide(p: Painter, guide: NativeGuide, locale: GuideLocale, images: Map<string, PanelImage>): number {
  const meta = guide[locale]
  let y = 34

  // Kicker with the region and view labels at the right
  p.text(GUIDE_KICKER[locale].toUpperCase(), MARGIN, y, 520, { size: 17, line: 31, color: C.muted, weight: 700 })
  let right = WIDTH - MARGIN
  // One combined wingspan covers both species on the field-photo guides.
  const shared = guide.layoutKind === 'field_cc' ? meta.wingspanA : null
  for (const text of [shared, meta.viewBadge, meta.region]) {
    if (!text) continue
    right -= p.chipWidth(text)
    p.chip(text, right, y, C.ink2)
    right -= 10
  }
  y += 48

  // Species A and B
  const half = (INNER - GAP) / 2
  const species = (side: 'A' | 'B', x: number) => {
    const color = side === 'A' ? C.a : C.b
    const lines = [
      side === 'A' ? meta.speciesSubtitleA : null,
      side === 'A' ? meta.subspeciesA : meta.subspeciesB,
      ...(meta.subspeciesPills ?? []).filter((t) => t.startsWith(side)),
    ].filter((t): t is string => Boolean(t))
    const wingspan = side === 'A' ? (shared ? null : meta.wingspanA) : meta.wingspanB
    let h = 22
    h += p.text(side === 'A' ? guide.taxonA : guide.taxonB, x + 20, y + h, half - 40,
      { size: 31, line: 40, color, weight: 700, family: OVERLAY_SERIF, italic: true }, 'center')
    for (const text of lines) h += p.text(text, x + 20, y + h, half - 40, { size: 17, line: 25, color: C.ink2, italic: true }, 'center')
    if (wingspan) {
      h += 8
      p.chip(wingspan, x + (half - p.chipWidth(wingspan)) / 2, y + h, color)
      h += 31
    }
    return h + 18
  }
  const headH = Math.max(p.measure(() => species('A', 0)), p.measure(() => species('B', 0)))
  for (const [side, x, color] of [['A', MARGIN, C.a], ['B', MARGIN + half + GAP, C.b]] as const) {
    p.box(x, y, half, headH, 8, C.surface, color, 2)
    p.box(x, y, half, 7, 3, color)
    species(side, x)
  }
  p.box(WIDTH / 2 - 23, y + headH / 2 - 23, 46, 46, 23, C.canvas, C.line)
  p.text('vs.', WIDTH / 2 - 23, y + headH / 2 - 23, 46, { size: 18, line: 46, color: C.muted, family: OVERLAY_SERIF, italic: true }, 'center')
  y += headH + 14

  for (const text of [meta.subtitle, meta.regionDetail]) {
    if (text) y += p.text(text, MARGIN, y, INNER, { size: 19, line: 28, color: C.ink2 }, 'center') + 6
  }
  y += 6

  const step = (s: NativeGuideStep) => {
    const text = s[locale]
    const x = MARGIN + PAD
    const viewW = text.view ? p.chipWidth(text.view) : 0
    let h = 20
    p.box(x, y + h, 38, 38, 19, C.ink)
    p.text(String(s.num), x, y + h, 38, { size: 20, line: 38, color: C.surface, weight: 700 }, 'center')
    if (text.view) p.chip(text.view, WIDTH - MARGIN - PAD - viewW, y + h + 4, C.ink2)
    h += Math.max(38, p.text(text.title, x + 52, y + h + 3, INNER - 2 * PAD - 72 - viewW, { size: 24, line: 32, color: C.ink, weight: 700 }) + 6)
    h += 12
    if (text.caution) {
      const style = { size: 18, line: 26, color: C.warn, weight: 600 }
      const width = INNER - 2 * PAD
      const ch = p.measure(() => p.text(text.caution!, 0, 0, width - 62, style)) + 16
      p.box(x, y + h, width, ch, 6, C.warnBg, C.warn)
      p.warning(x + 14, y + h + 10, 22, C.warn)
      p.text(text.caution, x + 46, y + h + 8, width - 62, style)
      h += ch + 12
    }
    const single = s.panels.length === 1
    const widths = s.panels.map(() => (single ? INNER - 2 * PAD : COLUMN))
    s.panels.forEach((panel, i) => drawPanel(p, images.get(panel.path)!, panel, locale, x + i * (COLUMN + GAP), y + h, widths[i]))
    h += Math.max(...s.panels.map((panel, i) => (panel.height * widths[i]) / panel.width)) + 14
    const caption = (spans: RichSpan[], cx: number, boldColor: string) =>
      p.text(spans, cx + 14, y + h, COLUMN - 20, { size: 19.5, line: 28, color: C.ink, boldColor })
    const capH = Math.max(p.measure(() => caption(text.captionA, x, C.a)), p.measure(() => caption(text.captionB, x, C.b)))
    p.box(x, y + h, 4, capH, 2, C.a)
    p.box(x + COLUMN + GAP, y + h, 4, capH, 2, C.b)
    caption(text.captionA, x, C.a)
    caption(text.captionB, x + COLUMN + GAP, C.b)
    return h + capH + 22
  }
  for (const s of guide.steps) {
    const h = p.measure(() => step(s))
    p.box(MARGIN, y, INNER, h, 8, C.surface, C.line)
    step(s)
    y += h + 18
  }

  for (const note of [meta.fieldNote, meta.fieldTip]) {
    if (!note) continue
    const amber = note.amber ?? false
    const block = () => {
      let h = 16
      h += p.text(note.title, MARGIN + PAD, y + h, INNER - 2 * PAD, { size: 20, line: 29, color: amber ? C.warn : C.a, weight: 700 }) + 4
      h += p.text(note.body, MARGIN + PAD, y + h, INNER - 2 * PAD, { size: 19, line: 28, color: C.ink })
      return h + 18
    }
    const h = p.measure(block)
    p.box(MARGIN, y, INNER, h, 8, amber ? C.warnBg : C.surface, amber ? C.warn : C.a)
    block()
    y += h + 14
  }

  y += 4
  y += p.text(meta.footer, MARGIN, y, INNER, { size: 16, line: 24, color: C.muted }, 'center')
  const license = licenseNotice(guide, locale)
  if (license) y += p.text([license.edited, ...license.urls].join(' · '), MARGIN, y, INNER, { size: 16, line: 24, color: C.muted }, 'center')
  y += p.text('Lepidoptera ID', MARGIN, y, INNER, { size: 15, line: 24, color: C.muted, weight: 600 }, 'center')
  return Math.ceil(y + 22)
}

export async function renderGuideJpeg(guide: NativeGuide, locale: GuideLocale): Promise<RenderedGuide> {
  const panels = guidePanels(guide)
  const settled = await Promise.allSettled(panels.map((panel) => loadPanelImage(panelUrl(panel))))
  const images = new Map<string, PanelImage>()
  settled.forEach((r, i) => { if (r.status === 'fulfilled') images.set(panels[i].path, r.value) })
  const canvas = document.createElement('canvas')
  try {
    const failed = settled.find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas unavailable')
    const painter = new Painter(ctx)
    const height = drawGuide(painter, guide, locale, images)
    const scale = renderScale((navigator as Navigator & { deviceMemory?: number }).deviceMemory, height)
    canvas.width = Math.round(WIDTH * scale)
    canvas.height = Math.round(height * scale)
    ctx.scale(scale, scale)
    ctx.fillStyle = C.canvas
    ctx.fillRect(0, 0, WIDTH, height + 1)
    painter.painting = true
    drawGuide(painter, guide, locale, images)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9))
    if (!blob) throw new Error('JPEG encoding failed')
    return { jpeg: new Uint8Array(await blob.arrayBuffer()), width: canvas.width, height: canvas.height }
  } finally {
    for (const image of images.values()) image.close?.()
    // Safari keeps the pixels until the canvas is shrunk.
    canvas.width = canvas.height = 0
  }
}
