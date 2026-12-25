/** Twelve drawn specimens to try the workbench without photos. Nothing is downloaded and no image file is shipped. */
import { CC_REF_SRGB_DESC, CLASSIC_POST2014_SRGB } from '../pipeline/colorCalibration'
import { fillPolygon } from '../pipeline/masks'
import { CARD_PITCH_MM } from '../pipeline/morphometrics'
import { maskShape } from '../pipeline/wingAttributes'
import type { AiPrediction, Point, SourceFile, WingAttributes, WingPosition } from '../types'

interface Look { fore: string; hind: string; band: string; edge: string; shape: 'broad' | 'long' | 'tailed'; clear?: boolean }
interface DemoSpecimen {
  file: string
  id: string
  recorded: string
  ai: string
  p: number
  second: string
  sex: 'male' | 'female'
  look: Look
  effect?: 'blur' | 'overexposed' | 'dark'
  /** On a copy stand: a wider photo with a colour card, a 1 mm ruler and the yellow light of the lamp. */
  stand?: 'plain' | 'split'
  /** Tiny camera shift, for photos of the same burst. */
  shift?: number
}

const BLUE: Look = { fore: '#2f6fc4', hind: '#2a62b0', band: '#8fc1f2', edge: '#17171c', shape: 'broad' }
const BROWN: Look = { fore: '#7a5b3c', hind: '#6d5136', band: '#d8c08d', edge: '#3a2a1c', shape: 'broad' }
const REDBAND: Look = { fore: '#1d1a1c', hind: '#231d1f', band: '#cf2a27', edge: '#0f0d0e', shape: 'long' }
const TIGER: Look = { fore: '#d3862a', hind: '#c8671d', band: '#f0d14e', edge: '#1f1712', shape: 'long' }
const FLAME: Look = { fore: '#e0661d', hind: '#e27426', band: '#8a3110', edge: '#2b1a12', shape: 'long' }
const GREEN: Look = { fore: '#4b3a2a', hind: '#4f3d2c', band: '#8fd07a', edge: '#241a13', shape: 'broad' }
const CATTLE: Look = { fore: '#191719', hind: '#1e1a1c', band: '#5fae6b', edge: '#0d0c0d', shape: 'tailed' }
const CLEAR: Look = { fore: '#8a7a5c', hind: '#8a7a5c', band: '#e8e0cc', edge: '#3a2418', shape: 'long', clear: true }
const PEACOCK: Look = { fore: '#5a2620', hind: '#64302a', band: '#d9362c', edge: '#1b1010', shape: 'broad' }

const dryas = { id: 'DEMO-005', recorded: 'Dryas iulia', ai: 'Dryas iulia', p: 0.97, second: 'Dione juno', sex: 'male', look: FLAME } as const

export const DEMO_SPECIMENS: DemoSpecimen[] = [
  { file: 'DEMO-001_D.jpg', id: 'DEMO-001', recorded: 'Morpho helenor', ai: 'Morpho helenor', p: 0.96, second: 'Morpho achilles', sex: 'male', look: BLUE, stand: 'plain' },
  { file: 'DEMO-001_V.jpg', id: 'DEMO-001', recorded: 'Morpho helenor', ai: 'Morpho helenor', p: 0.91, second: 'Morpho achilles', sex: 'male', look: BROWN },
  { file: 'DEMO-002_D.jpg', id: 'DEMO-002', recorded: 'Ithomia drymo', ai: 'Ithomia drymo', p: 0.94, second: 'Ithomia lichyi', sex: 'female', look: CLEAR, stand: 'split' },
  { file: 'DEMO-002_V.jpg', id: 'DEMO-002', recorded: 'Ithomia drymo', ai: 'Ithomia drymo', p: 0.91, second: 'Ithomia lichyi', sex: 'female', look: CLEAR },
  { file: 'DEMO-003_D.jpg', id: 'DEMO-003', recorded: 'Heliconius melpomene', ai: 'Heliconius erato', p: 0.93, second: 'Heliconius melpomene', sex: 'male', look: REDBAND },
  { file: 'DEMO-004_D.jpg', id: 'DEMO-004', recorded: 'Mechanitis polymnia', ai: 'Melinaea menophilus', p: 0.89, second: 'Mechanitis polymnia', sex: 'female', look: TIGER, stand: 'plain' },
  { file: 'DEMO-005_D.jpg', ...dryas },
  { file: 'DEMO-005_D_2.jpg', ...dryas, shift: 2 },
  { file: 'DEMO-005_D_3.jpg', ...dryas, shift: -2 },
  { file: 'DEMO-006_D.jpg', id: 'DEMO-006', recorded: 'Siproeta stelenes', ai: 'Siproeta stelenes', p: 0.88, second: 'Philaethria dido', sex: 'female', look: GREEN, effect: 'blur' },
  { file: 'DEMO-007_D.jpg', id: 'DEMO-007', recorded: 'Parides iphidamas', ai: 'Parides iphidamas', p: 0.86, second: 'Parides childrenae', sex: 'male', look: CATTLE, effect: 'overexposed' },
  { file: 'DEMO-008_D.jpg', id: 'DEMO-008', recorded: 'Anartia amathea', ai: 'Anartia amathea', p: 0.94, second: 'Anartia fatima', sex: 'female', look: PEACOCK, effect: 'dark' },
]

export const demoTable = (): string => ['filename,catalogNumber,scientificName,sex,side,locality,eventDate',
  ...DEMO_SPECIMENS.map((d, i) => [d.file, d.id, d.recorded, d.sex, /_V/.test(d.file) ? 'ventral' : 'dorsal',
    i % 2 ? 'Demo ridge trail' : 'Demo river station', `2026-03-${String(10 + i).padStart(2, '0')}`].join(','))].join('\n')

export function demoPrediction(file: string): AiPrediction | null {
  const d = DEMO_SPECIMENS.find((x) => x.file === file)
  if (!d) return null
  const rest = 1 - d.p
  return {
    modelKind: 'demo', modelVersion: 'demo', species: d.ai, genus: d.ai.split(' ')[0], genusP: Math.min(0.99, d.p + rest / 2),
    subspecies: null, top: [{ name: d.ai, p: d.p }, { name: d.second, p: rest * 0.7 }], calibrated: true,
    wingBoxes: ([[0.1, 0.14, 0.49, 0.56], [0.51, 0.14, 0.9, 0.56], [0.2, 0.48, 0.49, 0.88], [0.51, 0.48, 0.8, 0.88]] as [number, number, number, number][])
      .map(([x0, y0, x1, y1]) => {
        const f = demoFrame(d)
        const [x, y] = [(v: number) => (f.x + (v * DEMO_W - DEMO_W / 2)) / f.w, (v: number) => (f.y + (v * DEMO_H - DEMO_H / 2 - 6)) / f.h]
        return { box: [x(x0), y(y0), x(x1), y(y1)] as [number, number, number, number], confidence: 0.95 }
      }),
    wingsFound: true, lifeStage: null,
  }
}

export const DEMO_W = 960
export const DEMO_H = 720
/** The copy stand: 6.5 pixels are 1 mm. */
export const STAND = { w: 1600, h: 1000, x: 760, y: 440, pxPerMm: 6.5, cardX: 1230, cardY: 90, rulerX: 60, rulerY: 890, rulerMm: 165 } as const
const demoFrame = (d: DemoSpecimen) => (d.stand ? STAND : { w: DEMO_W, h: DEMO_H, x: DEMO_W / 2 + (d.shift ?? 0), y: DEMO_H / 2 + 6 })

const SHAPES: Record<Look['shape'], { fore: number[][]; hind: number[][] }> = {
  broad: { fore: [[20, -60, 180, -260, 370, -215], [390, -120, 330, -20, 250, 10], [170, 20, 80, 10, 8, 0]], hind: [[90, 0, 200, 10, 262, 60], [290, 150, 220, 240, 130, 236], [70, 220, 30, 120, 8, 20]] },
  long: { fore: [[20, -70, 200, -240, 378, -196], [386, -130, 300, -40, 210, -6], [140, 16, 70, 8, 8, 0]], hind: [[80, -4, 180, -6, 240, 40], [262, 110, 190, 196, 110, 190], [60, 176, 26, 100, 8, 20]] },
  tailed: { fore: [[20, -70, 190, -250, 350, -210], [370, -120, 290, -20, 220, 8], [150, 20, 70, 10, 8, 0]], hind: [[80, 0, 180, 4, 226, 60], [252, 130, 206, 176, 196, 244], [150, 190, 60, 170, 8, 20]] },
}

/** Outline of a drawn wing, in pixels of its photo. */
function wingPoints(curves: number[][], side: 1 | -1, x: number, y: number): Point[] {
  const out: Point[] = []
  let [px, py] = [8, 0]
  for (const [ax, ay, bx, by, cx, cy] of curves) {
    for (let i = 0; i < 16; i++) {
      const t = i / 16
      const [k0, k1, k2, k3] = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3]
      out.push([x + side * (k0 * px + k1 * ax + k2 * bx + k3 * cx), y + k0 * py + k1 * ay + k2 * by + k3 * cy])
    }
    ;[px, py] = [cx, cy]
  }
  return out
}
const drawn = new Map<string, WingAttributes>()
/** The wings as drawn. A real photo gets them from the wing models. */
export function demoAttributes(file: string): WingAttributes | null {
  const d = DEMO_SPECIMENS.find((s) => s.file === file)
  if (!d) return null
  const known = drawn.get(file)
  if (known) return structuredClone(known)
  const { w, h, x, y } = demoFrame(d)
  const shapes = SHAPES[d.look.shape]
  const dorsal = !/_V/.test(file)
  const wings = ([['forewing_left', -1], ['forewing_right', 1], ['hindwing_left', -1], ['hindwing_right', 1]] as [WingPosition, 1 | -1][]).flatMap(([position, side]) => {
    const front = fillPolygon(wingPoints(shapes.fore, side, x, y), w, h)
    const isFore = position.startsWith('fore')
    // The forewing covers part of the hindwing.
    const mask = isFore ? front : fillPolygon(wingPoints(shapes.hind, side, x, y), w, h).map((v, i) => (front[i] ? 0 : v))
    const shape = maskShape(mask, w, 0, 0, w, h)
    if (!shape) return []
    const [xs, ys] = [shape.polygon.map((p) => p[0]), shape.polygon.map((p) => p[1])]
    return [{ ...shape, position, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as [number, number, number, number], pDorsal: dorsal ? 0.99 : 0.01, pForewing: isFore ? 0.99 : 0.01 }]
  })
  const out: WingAttributes = { side: dorsal ? 'dorsal' : 'ventral', pDorsal: dorsal ? 0.99 : 0.01, wings, turn: 0 }
  drawn.set(file, out)
  return structuredClone(out)
}

function drawStand(ctx: CanvasRenderingContext2D, split: boolean): void {
  const { w, h, x, pxPerMm, cardX, cardY, rulerX, rulerY, rulerMm } = STAND
  ctx.fillStyle = split ? '#141414' : '#cfcbc0'
  ctx.fillRect(0, 0, w, h)
  if (split) {
    ctx.fillStyle = '#ececec'
    ctx.fillRect(0, 0, x, h)
  }
  const [pitch, side] = [CARD_PITCH_MM * pxPerMm, 0.8 * CARD_PITCH_MM * pxPerMm]
  ctx.fillStyle = '#1b1b1b'
  ctx.fillRect(cardX - 58, cardY - 58, 3 * pitch + 116, 5 * pitch + 116)
  for (let col = 0; col < 4; col++) for (let row = 0; row < 6; row++) {
    const grey = CC_REF_SRGB_DESC[row] * 255
    const [r, g, b] = col ? CLASSIC_POST2014_SRGB[col - 1][row].rgb : [grey, grey, grey]
    ctx.fillStyle = `rgb(${r}, ${g}, ${b})`
    ctx.fillRect(cardX + col * pitch - side / 2, cardY + row * pitch - side / 2, side, side)
  }
  ctx.fillStyle = '#f4f2ec'
  ctx.fillRect(rulerX - 20, rulerY - 12, rulerMm * pxPerMm + 40, 72)
  ctx.fillStyle = '#15130f'
  for (let t = 0; t <= rulerMm; t++) ctx.fillRect(rulerX + t * pxPerMm - 1, rulerY, 2, t % 10 ? (t % 5 ? 20 : 26) : 38)
}

function wing(ctx: CanvasRenderingContext2D, curves: number[][], fill: string, look: Look, seed: number): void {
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(8, 0)
  for (const c of curves) ctx.bezierCurveTo(...(c as [number, number, number, number, number, number]))
  ctx.closePath()
  ctx.fillStyle = fill
  ctx.globalAlpha = look.clear ? 0.35 : 1
  ctx.fill()
  ctx.globalAlpha = 1
  ctx.lineWidth = 16
  ctx.strokeStyle = look.edge
  ctx.save()
  ctx.clip()
  ctx.stroke()
  const [tx, ty] = curves[0].slice(4)
  ctx.strokeStyle = look.band
  ctx.globalAlpha = 0.85
  ctx.lineWidth = 24
  ctx.beginPath()
  ctx.moveTo(tx * 0.42, ty * 1.3 - 40)
  ctx.quadraticCurveTo(tx * 0.72, ty * 0.35, tx * 0.62, 60 + Math.abs(ty) * 0.9)
  ctx.stroke()
  ctx.globalAlpha = 0.65
  ctx.strokeStyle = look.edge
  ctx.lineWidth = 2
  for (let v = 0; v < 9; v++) {
    const a = v / 8
    ctx.beginPath()
    ctx.moveTo(8, 0)
    ctx.quadraticCurveTo(tx * 0.4, ty * 0.5 + a * 60, tx * (1.1 - a * 0.35), ty + a * (Math.abs(ty) + 190))
    ctx.stroke()
  }
  ctx.globalAlpha = 0.9
  ctx.fillStyle = look.band
  for (let s = 0; s < 6; s++) {
    ctx.beginPath()
    ctx.arc(tx * (0.93 - s * 0.05), ty * 0.8 + s * (26 + seed), 5, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
  ctx.restore()
}

const cardLabel = 1270

export function drawDemoSpecimen(ctx: CanvasRenderingContext2D, d: DemoSpecimen, seed: number): void {
  if (d.stand) drawStand(ctx, d.stand === 'split')
  else {
    ctx.fillStyle = '#cfcbc0'
    ctx.fillRect(0, 0, DEMO_W, DEMO_H)
  }
  const at = demoFrame(d)
  ctx.save()
  ctx.translate(at.x, at.y)
  const { fore, hind } = SHAPES[d.look.shape]
  for (const side of [-1, 1]) {
    ctx.save()
    ctx.scale(side, 1)
    wing(ctx, hind, d.look.hind, d.look, seed % 5)
    wing(ctx, fore, d.look.fore, d.look, seed % 3)
    ctx.strokeStyle = '#2a211b'
    ctx.lineWidth = 3
    ctx.beginPath()
    ctx.moveTo(4, -70)
    ctx.quadraticCurveTo(30, -150, 78, -190)
    ctx.stroke()
    ctx.restore()
  }
  ctx.fillStyle = '#2a211b'
  for (const [y, rx, ry] of [[-66, 12, 14], [-22, 17, 38], [78, 12, 72]]) {
    ctx.beginPath()
    ctx.ellipse(0, y, rx, ry, 0, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
  if (d.stand) {
    ctx.fillStyle = '#fbfaf5'
    ctx.fillRect(cardLabel, 800, 210, 60)
    ctx.fillStyle = '#26231f'
    ctx.font = '600 26px sans-serif'
    ctx.fillText(d.id, cardLabel + 16, 839)
    ctx.globalCompositeOperation = 'multiply'
    ctx.fillStyle = 'rgb(250, 239, 221)'
    ctx.fillRect(0, 0, at.w, at.h)
    ctx.globalCompositeOperation = 'source-over'
    return
  }
  ctx.fillStyle = '#fbfaf5'
  ctx.fillRect(28, DEMO_H - 88, 210, 60)
  ctx.fillStyle = '#26231f'
  ctx.font = '600 26px sans-serif'
  ctx.fillText(d.id, 44, DEMO_H - 49)
  ctx.fillRect(DEMO_W - 228, DEMO_H - 40, 200, 4)
  for (let t = 0; t <= 10; t++) ctx.fillRect(DEMO_W - 228 + t * 20 - 1, DEMO_H - (t % 5 ? 52 : 62), 2, t % 5 ? 14 : 24)
  if (d.effect === 'dark') {
    ctx.globalAlpha = 0.76
    ctx.fillStyle = '#050506'
    ctx.fillRect(0, 0, DEMO_W, DEMO_H)
    ctx.globalAlpha = 1
  } else if (d.effect === 'overexposed') {
    // A flash too close: the middle burns out and the outline and wing tips survive.
    const glare = ctx.createRadialGradient(DEMO_W / 2, DEMO_H / 2, 210, DEMO_W / 2, DEMO_H / 2, 480)
    glare.addColorStop(0, '#e7e7e7')
    glare.addColorStop(1, '#707070')
    ctx.globalCompositeOperation = 'lighter'
    ctx.fillStyle = glare
    ctx.fillRect(0, 0, DEMO_W, DEMO_H)
    ctx.globalCompositeOperation = 'source-over'
  } else if (d.effect === 'blur') {
    // Out of focus: drawn very small and enlarged again, which works in every browser.
    const small = document.createElement('canvas')
    small.width = DEMO_W / 20
    small.height = DEMO_H / 20
    const s = small.getContext('2d')!
    s.imageSmoothingQuality = 'high'
    s.drawImage(ctx.canvas, 0, 0, small.width, small.height)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(small, 0, 0, DEMO_W, DEMO_H)
  }
}

export async function createDemoFiles(): Promise<SourceFile[]> {
  const out: SourceFile[] = []
  for (const [i, d] of DEMO_SPECIMENS.entries()) {
    const canvas = document.createElement('canvas')
    ;[canvas.width, canvas.height] = d.stand ? [STAND.w, STAND.h] : [DEMO_W, DEMO_H]
    drawDemoSpecimen(canvas.getContext('2d')!, d, d.shift === undefined ? i : 6)
    const blob = await new Promise<Blob>((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error('encode failed'))), 'image/jpeg', 0.92))
    out.push({ file: new File([blob], d.file, { type: 'image/jpeg', lastModified: Date.UTC(2026, 2, 10 + i) }), relativePath: d.file })
  }
  return out
}
