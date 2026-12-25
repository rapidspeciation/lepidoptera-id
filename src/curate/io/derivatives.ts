/** Pictures made from a photo for the exports folder: calibrated colours and wing masks. The photo is only read. */
import { applyLuts, type Luts } from '../pipeline/colorCalibration'
import { turnPoint } from '../pipeline/image'
import { WING_COLORS } from '../pipeline/morphometrics'
import type { WingFound } from '../types'
import { toJpeg } from './thumbnailStream'

const STRIP = 512

/** Full size, strip by strip, so a large photo never needs a second copy in memory. */
export function calibrateCanvas(canvas: HTMLCanvasElement, luts: Luts): HTMLCanvasElement {
  const g = canvas.getContext('2d')!
  for (let y = 0; y < canvas.height; y += STRIP) {
    const part = g.getImageData(0, y, canvas.width, Math.min(STRIP, canvas.height - y))
    applyLuts(part.data, luts)
    g.putImageData(part, 0, y)
  }
  return canvas
}
export const calibratedJpeg = (canvas: HTMLCanvasElement, luts: Luts): Promise<Blob> => toJpeg(calibrateCanvas(canvas, luts), 0.95)

function paint(g: CanvasRenderingContext2D, wings: readonly WingFound[], turn: number, alpha: number): void {
  const { width: w, height: h } = g.canvas
  for (const wing of wings) {
    if (!wing.position || !wing.polygon) continue
    g.beginPath()
    for (const p of wing.polygon) { const [x, y] = turnPoint(p, turn); g.lineTo(x * w, y * h) }
    g.closePath()
    g.fillStyle = g.strokeStyle = WING_COLORS[wing.position]
    g.globalAlpha = alpha
    g.fill()
    g.globalAlpha = 1
    g.lineWidth = Math.max(2, w / 600)
    if (alpha < 1) g.stroke()
  }
}
/** The photo with its wings tinted, and the wings alone on black. */
export async function wingMaskFiles(canvas: HTMLCanvasElement, wings: readonly WingFound[], turn: number): Promise<{ overlay: Blob; mask: Blob }> {
  const flat = document.createElement('canvas')
  ;[flat.width, flat.height] = [canvas.width, canvas.height]
  const g = flat.getContext('2d')!
  g.fillRect(0, 0, flat.width, flat.height)
  paint(g, wings, turn, 1)
  const mask = await new Promise<Blob>((ok, no) => flat.toBlob((b) => (b ? ok(b) : no(new Error('encode failed'))), 'image/png'))
  paint(canvas.getContext('2d')!, wings, turn, 0.4)
  return { overlay: await toJpeg(canvas, 0.92), mask }
}
