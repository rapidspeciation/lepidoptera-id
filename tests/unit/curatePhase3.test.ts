/** Curate Workbench: mimicry rings, colour card, scale, wing areas and transparency. Every picture is drawn here. */
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer'
import { createHash } from 'node:crypto'
import { createApp, h, nextTick, type App, type Component } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import rings from '../../public/curate/mimicry_dore2022.json'
import ExportModal from '../../src/curate/components/ExportModal.vue'
import InspectorPanel from '../../src/curate/components/InspectorPanel.vue'
import { fitPhoto, rightOf, shownToStage, stageToPhoto, stageToShown, tickPaths } from '../../src/curate/components/stageGeometry'
import { auditStrings, curateEn, curateEs } from '../../src/curate/i18n'
import { demoAttributes } from '../../src/curate/io/demoDataset'
import { auditReportHtml, EXPORT_COLUMNS, toDelimited } from '../../src/curate/io/exports'
import { readFolder } from '../../src/curate/io/folderAccess'
import { applyLuts, CC_REF_SRGB_DESC, ciede2000, CLASSIC_POST2014_SRGB, detectColorCard, encodeWire, lutsFromWire, srgbU8ToLabD65 } from '../../src/curate/pipeline/colorCalibration'
import { turnImage, turnPoint, type Rgba } from '../../src/curate/pipeline/image'
import { fillPolygon, outline } from '../../src/curate/pipeline/masks'
import { mimicryOf, type MimicryTable } from '../../src/curate/pipeline/mimicryLookup'
import { CARD_PITCH_MM, detectRuler, measureTransparency, scaleOf, turnMeasures, wingAreas } from '../../src/curate/pipeline/morphometrics'
import { maskShape } from '../../src/curate/pipeline/wingAttributes'
import { createCurateDb, memoryBackend } from '../../src/curate/store/curateDb'
import { createCurateStore, type CurateStore } from '../../src/curate/store/curateStore'
import { newRecord, type ColorCard, type CurateSession, type Point, type Point3, type SpecimenRecord, type WingFound, type WingPosition } from '../../src/curate/types'
import { currentLocale } from '../../src/i18n'
import { setTaxonNameMap } from '../../src/lib/taxonomy/taxonNames'
import reference from './fixtures/colorLutReference.json'
import { FakeDisk } from './support/fakeDisk'

// The offline set is a matter of the browser. Here it always holds the ring table.
vi.mock('../../src/curate/io/curateOfflineCache', () => ({
  createCurateOfflineCache: () => ({ sync: async () => {}, installed: async () => null, readTable: async (path: string) => (path === 'curate/mimicry_dore2022.json' ? rings : null) }),
}))

const table = rings as unknown as MimicryTable
const canvas = (width: number, height: number, c: Point3): Rgba => {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set([...c, 255], i)
  return { width, height, data }
}
const rect = (img: Rgba, x0: number, y0: number, w: number, h: number, c: Point3) => {
  for (let y = Math.max(0, Math.round(y0)); y < Math.min(img.height, y0 + h); y++) for (let x = Math.max(0, Math.round(x0)); x < Math.min(img.width, x0 + w); x++) img.data.set(c, (y * img.width + x) * 4)
}
type Cast = (c: Point3) => Point3
const warm: Cast = ([r, g, b]) => [r * 0.97, g * 0.93, b * 0.86]
const PITCH = 98
function drawCard(img: Rgba, cast: Cast, x = 1220, y = 90): void {
  rect(img, x - 58, y - 58, 3 * PITCH + 116, 5 * PITCH + 116, [20, 20, 20])
  for (let col = 0; col < 4; col++) for (let row = 0; row < 6; row++) {
    const g = CC_REF_SRGB_DESC[row] * 255
    rect(img, x + col * PITCH - 39, y + row * PITCH - 39, 78, 78, cast(col ? CLASSIC_POST2014_SRGB[col - 1][row].rgb : [g, g, g]))
  }
}
/** Ticks with soft edges, because a tick rarely starts on a whole pixel. */
function drawRuler(img: Rgba, step: number, y = 880, x0 = 40, x1 = 1560): void {
  rect(img, x0 - 20, y - 10, x1 - x0 + 40, 70, [240, 240, 235])
  for (let t = 0; x0 + t * step < x1; t++) for (let k = 0; k < (t % 10 ? (t % 5 ? 20 : 26) : 38); k++) for (let x = Math.floor(x0 + t * step) - 2; x < x0 + t * step + 3; x++) {
    const v = 240 - 215 * Math.max(0, 1 - Math.abs(x - x0 - t * step) / 1.5)
    img.data.set([v, v, v], ((y + k) * img.width + x) * 4)
  }
}
const record = (p: Partial<SpecimenRecord>): SpecimenRecord => ({ ...newRecord({ file: new File(['x'], 'a.jpg'), relativePath: 'a.jpg' }, 'image'), width: 1600, height: 1000, ...p })

describe('mimicry rings', () => {
  it('names one ring only when the table has one', () => {
    expect(mimicryOf('Aeria elara', table)).toEqual({ ring: 'EURIMEDIA', status: 'monomorphic', source: 'Doré et al. (2022)' })
    expect(mimicryOf('Aeria elara elara', table)).toMatchObject({ ring: 'EURIMEDIA', status: 'monomorphic' })
    expect(mimicryOf('Aremfoxia ferra', table)).toMatchObject({ ring: null, status: 'polymorphic', rings: ['CONFUSA', 'MESTRA'] })
    expect(mimicryOf('Episcada mira', table)).toMatchObject({ ring: null, status: 'sex_dependent', rings: ['AGNOSIA', 'LIBETHRIS'] })
    expect(mimicryOf('Morpho helenor', table)).toEqual({ ring: null, status: 'unknown', source: 'Doré et al. (2022)' })
    expect(mimicryOf('constructor', table).status).toBe('unknown')
  })
  it('asks the subspecies first and falls back to the species', () => {
    const [name] = Object.entries(table.subspecies).find(([n, v]) => v.status === 'monomorphic' && table.species[n.split(' ').slice(0, 2).join(' ')]?.status === 'polymorphic')!
    expect(mimicryOf(name, table).status).toBe('monomorphic')
    expect(mimicryOf('Aeria elara notlisted', table).ring).toBe('EURIMEDIA')
  })
  it('follows a renamed species', () => {
    setTaxonNameMap({ species: { 'Oldgenus elara': 'Aeria elara' }, leaves: {} } as never)
    expect(mimicryOf('Oldgenus elara', table).ring).toBe('EURIMEDIA')
    setTaxonNameMap(null)
  })
  it('carries no specimen numbers', () => {
    expect(JSON.stringify(rings)).not.toMatch(/CAM[\s_-]?\d/i)
    expect([Object.keys(table.species).length, Object.keys(table.subspecies).length]).toEqual([364, 1032])
  })
})

describe('colour card', () => {
  it('builds the same curves as the gallery', () => {
    const at = [0, 1, 20, 64, 100, 150, 200, 230, 245, 251, 254, 255]
    for (const ref of Object.values(reference)) {
      const l = lutsFromWire(ref.wire as [string, number])!
      expect(l.yTop).toBeCloseTo(ref.yTop, 9)
      for (const c of ['r', 'g', 'b'] as const) at.forEach((i, k) => expect(l[c][i]).toBeCloseTo(ref.at[c][k], 8))
    }
  })
  it('keeps a burnt white neutral', () => {
    const l = lutsFromWire(reference.burnt.wire as [string, number])!
    const px = new Uint8ClampedArray([255, 255, 255, 255])
    applyLuts(px, l)
    expect([l.clipped, px[0] === px[1] && px[1] === px[2]]).toEqual([true, true])
    expect(lutsFromWire(['AAAA', 0])).toBeNull()
  })
  it('gives the published CIEDE2000 values', () => {
    const pairs: [Point3, Point3, number][] = [
      [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425], [[50, 3.1571, -77.2803], [50, 0, -82.7485], 2.8615], [[50, 2.8361, -74.02], [50, 0, -82.7485], 3.4412],
      [[50, 0, 0], [50, -1, 2], 2.3669], [[50, 2.49, -0.001], [50, -2.49, 0.0009], 7.1792], [[50, 2.49, -0.001], [50, -2.49, 0.0011], 7.2195],
      [[50, 2.5, 0], [73, 25, -18], 27.1492], [[60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387], 1.2644], [[2.0776, 0.0795, -1.135], [0.9033, -0.0636, -0.5514], 0.9082],
    ]
    for (const [a, b, d] of pairs) { expect(Math.abs(ciede2000(a, b) - d)).toBeLessThan(1e-4); expect(ciede2000(b, a)).toBeCloseTo(ciede2000(a, b), 9) }
    expect(ciede2000([50, 10, 10], [50, 10, 10])).toBe(0)
    expect(srgbU8ToLabD65([255, 255, 255])[0]).toBeCloseTo(100, 4)
  })
  it.each([0, 90, 180, 270])('finds a card turned by %i degrees and brings its colours closer', (turn) => {
    const img = canvas(1600, 1000, [190, 186, 176])
    drawCard(img, warm)
    const card = detectColorCard(turnImage(img, turn), turn % 180 ? 2000 : 3200)!
    expect(card.chromatic).toHaveLength(18)
    expect(card.pitchPx / 2).toBeCloseTo(PITCH, 0)
    expect(card.deltaE2000After!).toBeLessThan(card.deltaE2000Before! * 0.5)
    expect(card.highlightClipped).toBe(false)
    const [x, y] = card.neutrals[0].center
    if (!turn) { expect(x * 1600).toBeCloseTo(1220, -1); expect(y * 1000).toBeCloseTo(90, -1) }
  })
  it('reports a burnt white patch, and no card where there is none', () => {
    const img = canvas(1600, 1000, [190, 186, 176])
    drawCard(img, ([r, g, b]) => [r * 1.06, g * 1.06, b * 1.06])
    const card = detectColorCard(img)!
    expect([card.highlightClipped, card.clippedFraction > 0.9, card.wire[1] & 1]).toEqual([true, true, 1])
    expect(detectColorCard(canvas(1600, 1000, [190, 186, 176]))).toBeNull()
  })
})

describe('scale', () => {
  const img = canvas(1600, 1000, [190, 186, 176])
  drawRuler(img, 8.3)
  it('measures the tick of a ruler to better than half a percent, along or across the photo', () => {
    const r = detectRuler(img, 4800)!
    expect(Math.abs(r.pxPerTick / 3 / 8.3 - 1)).toBeLessThan(0.005)
    const up = turnImage(img, 90)
    expect(Math.abs(detectRuler(up, up.width)!.pxPerTick / 8.3 - 1)).toBeLessThan(0.02)
    expect(detectRuler(canvas(1600, 1000, [190, 186, 176]))).toBeNull()
  })
  it('gives no millimetres until the unit is confirmed or a known length is drawn', () => {
    const attributes = demoAttributes('DEMO-001_D.jpg')!
    const r = record({ attributes, morphometrics: { ruler: detectRuler(img), transparency: { status: 'abstain', reason: 'noWings' } } })
    expect(scaleOf(r)).toMatchObject({ status: 'unit_unverified', pxPerMm: null, method: 'ruler' })
    expect(wingAreas(r).forewing_left).toMatchObject({ mm2: null })
    r.scaleConfirmed = true
    const { px2, mm2 } = wingAreas(r).forewing_left!
    expect(mm2! / (px2 / 8.3 ** 2)).toBeCloseTo(1, 1)
    r.scaleConfirmed = false
    r.scaleCaliper = { x1: 0.1, y1: 0.5, x2: 0.225, y2: 0.5, mm: 20 }
    expect(scaleOf(r)).toMatchObject({ status: 'metric', pxPerMm: 10, method: 'caliper' })
    expect(wingAreas(r).forewing_left!.mm2).toBeCloseTo(px2 / 100, 6)
    turnMeasures(r, 90)
    Object.assign(r, { width: 1000, height: 1600 })
    expect(scaleOf(r).pxPerMm).toBeCloseTo(10, 6)
  })
  it('takes the card as a backup, and still asks', () => {
    drawCard(img, warm)
    const colorCard = detectColorCard(img)!
    expect(scaleOf(record({ colorCard }))).toMatchObject({ status: 'unit_unverified', method: 'colorchecker' })
    expect(scaleOf(record({ colorCard, scaleConfirmed: true })).pxPerMm! / (PITCH / CARD_PITCH_MM)).toBeCloseTo(1, 1)
  })
})

describe('wing outlines', () => {
  it('traces a mask and fills it back', () => {
    const shape: Point[] = [[10, 10], [80, 20], [60, 70], [20, 60]]
    const mask = fillPolygon(shape, 100, 90)
    const back = fillPolygon(outline(mask, 100, 0.8), 100, 90)
    const count = (m: Uint8Array) => m.reduce((a, b) => a + b, 0)
    expect(Math.abs(count(back) / count(mask) - 1)).toBeLessThan(0.03)
    expect(maskShape(mask, 100, 0, 0, 100, 90)!.areaShare).toBe(count(mask) / 9000)
  })
})

/** A see-through wing pair: `T` is the light that passes once, over white on the left and black on the right. */
function clearwing(T: number, white: number, black: number, skew = 0): { img: Rgba; wings: WingFound[] } {
  const [W, H] = [900, 600]
  const lin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)
  const enc = (l: number) => 255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055)
  const img = canvas(W, H, [black, black, black])
  rect(img, 0, 0, 450, H, [white, white, white])
  const left: Point[] = [[430, 280], [240, 120], [150, 160], [170, 300], [420, 330]]
  const right: Point[] = skew ? [[470, 280], [510, 100], [530, 100], [500, 420], [470, 330]] : left.map(([x, y]) => [W - x, y])
  const wings = ([['forewing_left', left], ['forewing_right', right]] as [WingPosition, Point[]][]).map(([position, pts]) => {
    const mask = fillPolygon(pts, W, H)
    for (let i = 0; i < mask.length; i++) if (mask[i]) { const v = enc(0.05 + T * T * lin(img.data[i * 4])); img.data.set([v, v, v], i * 4) }
    return { ...maskShape(mask, W, 0, 0, W, H)!, position, box: [0, 0, 1, 1] as [number, number, number, number], pDorsal: 1, pForewing: 1 }
  })
  return { img, wings }
}
describe('clearwing transparency', () => {
  const read = (c: ReturnType<typeof clearwing>) => measureTransparency(c.img, c.wings)
  it('reads the light a wing lets through over white and black', () => {
    const t = read(clearwing(0.7, 235, 20))
    if (t.status !== 'ok') throw new Error(t.reason)
    expect(Math.abs(t.pct - 70)).toBeLessThan(1.5)
    expect([t.hyalineFrac, t.iou > 0.95]).toEqual([1, true])
    expect(read(clearwing(0, 235, 20))).toMatchObject({ status: 'ok', hyalineFrac: 0 })
  })
  it('says nothing when a condition fails', () => {
    expect(read(clearwing(0.7, 200, 200))).toEqual({ status: 'abstain', reason: 'singleBackground' })
    expect(read(clearwing(0.7, 150, 40))).toEqual({ status: 'abstain', reason: 'singleBackground' })
    expect(read(clearwing(0.7, 250, 20))).toEqual({ status: 'abstain', reason: 'whiteClipped' })
    expect(read(clearwing(0.7, 235, 20, 1))).toEqual({ status: 'abstain', reason: 'misaligned' })
    expect(measureTransparency(canvas(900, 600, [9, 9, 9]), [])).toEqual({ status: 'abstain', reason: 'noWings' })
  })
})

describe('table', () => {
  it('fills every measured column', () => {
    const img = canvas(1600, 1000, [190, 186, 176])
    drawCard(img, warm)
    const r = record({
      attributes: demoAttributes('DEMO-001_D.jpg'), colorCard: detectColorCard(img), scaleCaliper: { x1: 0, y1: 0, x2: 0.1, y2: 0, mm: 20 },
      morphometrics: { ruler: null, transparency: { status: 'ok', pct: 61.234, hyalineFrac: 0.8, iou: 0.9 } }, mimicry: mimicryOf('Aeria elara', table),
    })
    const [head, row] = toDelimited([r], '\t').trimEnd().split('\r\n').map((l) => l.split('\t'))
    const cell = (k: string) => row[head.indexOf(k)]
    expect(head).toEqual(EXPORT_COLUMNS.map((c) => c.key))
    expect([cell('mimicryRing'), cell('mimicryStatus'), cell('pxPerMm'), cell('scaleMethod'), cell('transparencyPct'), cell('transparencyStatus'), cell('colorCheckerClipped')])
      .toEqual(['EURIMEDIA', 'monomorphic', '8.0000', 'caliper', '61.23', 'ok', 'no'])
    for (const k of ['lfwAreaMm2', 'rfwAreaMm2', 'lhwAreaMm2', 'rhwAreaMm2', 'deltaE2000Before', 'deltaE2000After']) expect(Number(cell(k)), k).toBeGreaterThan(0)
    const plain = toDelimited([record({ ...r, scaleCaliper: null })], '\t').trimEnd().split('\r\n')[1].split('\t')
    expect([plain[head.indexOf('lfwAreaMm2')], plain[head.indexOf('scaleMethod')]]).toEqual(['', 'colorchecker (unit_unverified)'])
  })
  it('keeps the wire of a card to 18 bytes', () => {
    expect(atob(encodeWire(Array.from({ length: 6 }, () => [1, 2, 3] as Point3), 0)[0])).toHaveLength(18)
  })
})

// ---- from here on: what the curator sees and does ----

const RULER = { from: [0.05, 0.9], to: [0.95, 0.9], offset: 0.01, step: 0.005, major: 3, pxPerTick: 7.2 } as { from: Point; to: Point; offset: number; step: number; major: number; pxPerTick: number }
/** A card photographed under warm light. */
const warmWire = encodeWire(CC_REF_SRGB_DESC.map((v) => warm([v * 255, v * 255, v * 255]).map(Math.round) as Point3), 0)
const cardOf = (over: Partial<ColorCard> = {}): ColorCard => ({
  neutrals: CC_REF_SRGB_DESC.map((v, i) => ({ center: [0.7, 0.1 + i * 0.1], rgb: [v * 255, v * 255, v * 255] })), chromatic: [{ col: 1, row: 0, name: 'blue', center: [0.76, 0.1], rgb: [40, 60, 150] }],
  half: [0.02, 0.03], bounds: [0.66, 0.05, 0.95, 0.7], pitchPx: 7.2 * CARD_PITCH_MM, wire: warmWire, highlightClipped: false, clippedFraction: 0, deltaE2000Before: 7.94, deltaE2000After: 4.62, ...over,
})
const abstain = { status: 'abstain', reason: 'singleBackground' } as const
const measuredRecord = (id: string, over: Partial<SpecimenRecord> = {}): SpecimenRecord => ({
  ...newRecord({ file: new File(['x'], id), relativePath: id }, 'image'), width: 1600, height: 1000, attributes: demoAttributes('DEMO-001_D.jpg'),
  colorCard: cardOf(), morphometrics: { ruler: structuredClone(RULER), transparency: abstain }, ...over,
})
const sessionOf = (mode: CurateSession['mode']): CurateSession => ({ id: 's', name: 'Tray 4', mode, handle: null, createdAt: '', updatedAt: '', total: 1, reviewed: 0 })

describe('places on the photo', () => {
  it('undoes zoom, pan and every turn', () => {
    for (const turn of [0, 90, 180, 270]) for (const view of [{ s: 1, x: 0, y: 0 }, { s: 3.7, x: -412, y: -96 }]) {
      const f = fitPhoto(880, 630, 1.6, turn)
      const [sw, sh] = turn % 180 ? [f.ph, f.pw] : [f.pw, f.ph]
      expect([sw <= 880.001, sh <= 630.001, Math.abs(f.pw / f.ph - 1.6) < 1e-9]).toEqual([true, true, true])
      // What CSS does: turn around the middle of the photo, then zoom and pan.
      const [px, py]: Point = [0.12, 0.83]
      const [a, dx, dy] = [(turn * Math.PI) / 180, (px - 0.5) * f.pw, (py - 0.5) * f.ph]
      const at: Point = [view.x + view.s * (440 + dx * Math.cos(a) - dy * Math.sin(a)), view.y + view.s * (315 + dx * Math.sin(a) + dy * Math.cos(a))]
      const [x, y] = stageToPhoto(at, view, f)
      expect([x, y].map((v) => +v.toFixed(9))).toEqual([px, py])
      const shown = shownToStage(turnPoint([px, py], turn), view, f)
      expect(Math.hypot(shown[0] - at[0], shown[1] - at[1])).toBeLessThan(1e-9)
      expect(stageToShown(at, view, f)[0]).toBeCloseTo(turnPoint([px, py], turn)[0], 9)
    }
  })
  it('keeps the part right of the divider on screen, whatever the turn', () => {
    for (const turn of [0, 90, 180, 270]) {
      const [t, r, b, l] = rightOf(0.3, turn).slice(6, -1).split(' ').map((v) => parseFloat(v) / 100)
      const kept = (p: Point) => { const [x, y] = turnPoint(p, 360 - turn); return x >= l && x <= 1 - r && y >= t && y <= 1 - b }
      expect([kept([0.31, 0.1]), kept([0.99, 0.9]), kept([0.29, 0.5]), kept([0.01, 0.5])], String(turn)).toEqual([true, true, false, false])
    }
  })
  it('draws every tick, each tenth one longer, and down from a level ruler', () => {
    const { short, long } = tickPaths(RULER, 1600, 1000)
    const lines = (d: string) => d.split('M').slice(1).map((v) => v.split('L').map((q) => q.split(' ').map(Number)))
    expect([lines(short).length + lines(long).length, lines(long).length]).toEqual([199, 20])
    const [[a, b]] = lines(long)
    expect(a[0]).toBeCloseTo(0.05 + 0.9 * (0.01 + 3 * 0.005), 4)
    expect(b[0]).toBeCloseTo(a[0], 5)
    expect((b[1] - a[1]) / (lines(short)[0][1][1] - lines(short)[0][0][1])).toBeCloseTo(2, 2)
    expect(b[1]).toBeGreaterThan(a[1])
  })
})

describe('scale, rings and saved sessions in the store', () => {
  let store: CurateStore
  beforeEach(() => { vi.stubGlobal('caches', {}); store = createCurateStore(createCurateDb(memoryBackend())) })
  afterEach(() => { store.cancelBatch(); vi.unstubAllGlobals() })
  const at = (id: string) => store.byId.value.get(id)!

  it('takes a caliper line over the ruler, and gives the ruler back without it', () => {
    store.records.value = [measuredRecord('a.jpg')]
    store.confirmMetricRuler('a.jpg')
    expect(scaleOf(at('a.jpg'))).toMatchObject({ method: 'ruler', pxPerMm: 7.2 })
    store.setCaliper('a.jpg', { x1: 0.1, y1: 0.5, x2: 0.2, y2: 0.5, mm: 20 })
    expect(scaleOf(at('a.jpg'))).toMatchObject({ method: 'caliper', pxPerMm: 8 })
    store.setCaliper('a.jpg', null)
    expect(scaleOf(at('a.jpg')).method).toBe('ruler')
    store.setCaliper('missing.jpg', null)
  })
  it('confirms for all photos only what the curator saw: ticks do not vouch for a card', () => {
    const none = { ruler: null, transparency: abstain }
    store.records.value = [measuredRecord('a.jpg'), measuredRecord('b.jpg'), measuredRecord('card.jpg', { morphometrics: none }), measuredRecord('bare.jpg', { morphometrics: none, colorCard: false })]
    const confirmed = () => store.records.value.filter((r) => r.scaleConfirmed).map((r) => r.id)
    store.confirmMetricRuler('a.jpg', { all: true })
    expect(confirmed()).toEqual(['a.jpg', 'b.jpg'])
    store.confirmMetricRuler('card.jpg')
    store.confirmMetricRuler('bare.jpg')
    expect(confirmed()).toEqual(['a.jpg', 'b.jpg', 'card.jpg'])
    store.confirmMetricRuler('b.jpg', { value: false })
    expect(confirmed()).toEqual(['a.jpg', 'card.jpg'])
    store.confirmMetricRuler('a.jpg', { all: true, value: false })
    expect(confirmed()).toEqual(['card.jpg'])
  })
  it('names rings from recorded and reviewed names, never from an unreviewed AI name', async () => {
    store.records.value = [measuredRecord('a.jpg'), measuredRecord('ai.jpg')]
    at('a.jpg').recorded.scientificName = 'Aeria elara'
    at('ai.jpg').ai = { species: 'Aeria elara', genus: 'Aeria', genusP: 0.9, top: [{ name: 'Aeria elara', p: 0.9 }], wingBoxes: [] } as never
    await store.loadRings()
    expect(at('a.jpg').mimicry).toMatchObject({ ring: 'EURIMEDIA' })
    expect(at('ai.jpg').mimicry).toBeNull()
    store.acceptAi('ai.jpg')
    expect(at('ai.jpg').mimicry).toMatchObject({ ring: 'EURIMEDIA' })
    store.undoDecision('ai.jpg')
    expect(at('ai.jpg').mimicry).toBeNull()
  })
  it('opens a session saved before anything was measured', async () => {
    const db = createCurateDb(memoryBackend())
    const old = JSON.parse(JSON.stringify(measuredRecord('old.jpg'))) as Record<string, unknown>
    for (const k of ['colorCard', 'morphometrics', 'scaleCaliper', 'scaleConfirmed', 'mimicry']) delete old[k]
    // Wings of that time had no outline.
    old.attributes = { side: 'dorsal', pDorsal: 1, turn: 0, wings: [{ box: [0.1, 0.1, 0.5, 0.5], position: 'forewing_left', pDorsal: 1, pForewing: 1 }] }
    ;(old.recorded as { scientificName: string }).scientificName = 'Aeria elara'
    await db.saveRecords('s', [old as unknown as SpecimenRecord])
    await db.saveSession(sessionOf('files'))
    store = createCurateStore(db)
    await store.resume(sessionOf('files'))
    const r = at('old.jpg')
    expect(r).toMatchObject({ colorCard: null, morphometrics: null, scaleCaliper: null, scaleConfirmed: false })
    await store.loadRings()
    expect(r.mimicry).toMatchObject({ ring: 'EURIMEDIA' })
    expect([wingAreas(r), scaleOf(r).status, store.derivables.value]).toEqual([{}, 'none', { color: 0, masks: 0 }])
    store.setCaliper('old.jpg', { x1: 0, y1: 0, x2: 0.1, y2: 0, mm: 10 })
    await store.checkpoint()
    expect((await db.records('s'))[0].scaleCaliper).toMatchObject({ mm: 10 })
    expect(toDelimited([r], ',')).toContain('EURIMEDIA')
  })
})

describe('calibrated copies and wing masks', () => {
  const GREY: Point3 = [198, 189, 174]
  let written: { type: string; fills: string[]; pixel: number[] | null }[]
  /** Holds one colour instead of pixels. What a real canvas makes of it is checked in Chromium. */
  function fakeCanvas(): void {
    written = []
    vi.stubGlobal('File', NodeFile)
    vi.stubGlobal('Blob', NodeBlob)
    URL.createObjectURL = () => 'blob:thumb'
    URL.revokeObjectURL = () => {}
    const make = document.createElement.bind(document)
    vi.stubGlobal('createImageBitmap', async () => ({ width: 40, height: 30, close() {} }))
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return make(tag)
      const fills: string[] = []
      let pixel: number[] | null = null
      const canvas = { width: 0, height: 0, toBlob(done: (b: Blob) => void, type: string) { written.push({ type, fills, pixel }); done(new Blob([`${type} ${canvas.width}x${canvas.height}`])) } }
      const g = new Proxy({ canvas } as Record<string, unknown>, { get: (o, k: string) => (k in o ? o[k] : k === 'fill' ? () => fills.push(String(o.fillStyle)) : k === 'getImageData' ? (_x: number, _y: number, w: number, hh: number) => ({ width: w, height: hh, data: new Uint8ClampedArray(w * hh * 4).map((_, i) => [...GREY, 255][i % 4]) }) : k === 'putImageData' ? (d: ImageData) => { pixel = [...d.data.slice(0, 3)] } : () => {}) })
      return Object.assign(canvas, { getContext: () => g })
    }) as never)
  }
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
  const sha = (d: FakeDisk) => Object.fromEntries([...d.files].map(([p, f]) => [p, `${createHash('sha256').update(f.data).digest('hex')} ${f.lastModified}`]))
  async function open(writable: boolean) {
    const disk = new FakeDisk()
    disk.put('a.jpg', 'photo a')
    disk.put('b.png', 'photo b')
    disk.put('plain.jpg', 'photo c')
    disk.put('a.cr2', 'raw a')
    const store = createCurateStore(createCurateDb(memoryBackend()))
    // The measures are given below, so no worker is needed.
    Object.assign(store.modules, { wings: false, morphometrics: false, colorCalibration: false, ocr: false })
    const src = await readFolder(disk.dirHandle())
    await store.openFolder(writable ? src : { ...src, handle: null })
    await store.runBatch()
    written = []
    for (const id of ['a.jpg', 'b.png']) Object.assign(store.byId.value.get(id)!, { attributes: demoAttributes('DEMO-001_D.jpg'), colorCard: cardOf(), problem: null })
    return { disk, store }
  }

  it('writes only below its own export folder and never touches a photo', async () => {
    fakeCanvas()
    const { disk, store } = await open(true)
    store.rotate('b.png', 90)
    const before = sha(disk)
    expect(store.derivables.value).toEqual({ color: 2, masks: 2 })
    expect(await store.exportDerived('color')).toBe(2)
    expect(await store.exportDerived('masks')).toBe(2)
    const after = sha(disk)
    expect(Object.fromEntries(Object.keys(before).map((p) => [p, after[p]]))).toEqual(before)
    expect(Object.fromEntries(Object.keys(after).filter((p) => !(p in before)).sort().map((p) => [p, disk.text(p)]))).toEqual({
      'exports/color_calibrated/a.jpg': 'image/jpeg 40x30', 'exports/color_calibrated/b_png.jpg': 'image/jpeg 30x40',
      'exports/wing_masks/a_mask.png': 'image/png 40x30', 'exports/wing_masks/a_overlay.jpg': 'image/jpeg 40x30',
      'exports/wing_masks/b_png_mask.png': 'image/png 30x40', 'exports/wing_masks/b_png_overlay.jpg': 'image/jpeg 30x40',
    })
    // The warm grey became neutral, and each picture holds four wings.
    const [r, g, b] = written[0].pixel!
    expect([Math.abs(r - g) <= 1, Math.abs(g - b) <= 1]).toEqual([true, true])
    expect(written.slice(2).map((w) => new Set(w.fills).size)).toEqual([4, 4, 4, 4])
    // The copies are not photos of the next visit.
    expect((await readFolder(disk.dirHandle())).files.map((f) => f.relativePath).filter((p) => p.startsWith('exports'))).toEqual([])
  })
  it('puts the same files in a ZIP when the folder is read-only', async () => {
    fakeCanvas()
    const { disk, store } = await open(false)
    const before = sha(disk)
    const names: string[] = []
    for (const kind of ['color', 'masks'] as const) for await (const z of store.zipDerived(kind)) names.push(...(new TextDecoder().decode(await z.blob.arrayBuffer()).match(/(?:color_calibrated|wing_masks)\/\w+\.(?:jpg|png)/g) ?? []))
    expect([...new Set(names)].sort()).toEqual(['color_calibrated/a.jpg', 'color_calibrated/b_png.jpg', 'wing_masks/a_mask.png', 'wing_masks/a_overlay.jpg', 'wing_masks/b_png_mask.png', 'wing_masks/b_png_overlay.jpg'])
    expect(sha(disk)).toEqual(before)
    expect(await store.exportDerived('color')).toBe('readOnly')
  })
})

describe('Inspector and export window', () => {
  let app: App | null = null
  let store: CurateStore
  const warnings: string[] = []
  const $ = <T extends Element = HTMLElement>(q: string) => document.querySelector<T>(q)!
  const row = (k: string) => $(`[data-measure="${k}"]`)?.textContent?.replace(/\s+/g, ' ').trim()
  const click = async (el: Element | undefined) => { (el as HTMLElement).click(); await nextTick() }
  const button = (text: string, within = 'body') => [...document.querySelectorAll(`${within} button`)].find((b) => b.textContent!.includes(text))
  const press = async (key: string, target: EventTarget = window, shiftKey = false) => { target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })); await nextTick() }
  const mount = async (view: Component, props: Record<string, unknown>) => {
    app = createApp({ render: () => h(view, { store, ...props }) })
    app.config.warnHandler = (m) => { warnings.push(m) }
    app.mount(document.body.appendChild(document.createElement('div')))
    await nextTick()
    await nextTick()
  }
  const inspect = async (list: SpecimenRecord[], start = list[0].id) => {
    store.records.value = list
    for (const r of list) store.thumbUrls.set(r.id, 'blob:photo')
    await mount(InspectorPanel, { ids: list.map((r) => r.id), start })
  }
  beforeEach(() => {
    currentLocale.value = 'en'
    warnings.length = 0
    // A stage of 800 by 500 pixels, which the 1600 by 1000 photo fills.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500)
    store = createCurateStore(createCurateDb(memoryBackend()))
  })
  afterEach(() => { app?.unmount(); app = null; document.body.innerHTML = ''; vi.restoreAllMocks(); expect(warnings).toEqual([]) })

  it('shows areas in pixels until the ruler is confirmed, for one photo or all, and can take it back', async () => {
    await inspect([measuredRecord('a.jpg'), measuredRecord('b.jpg')])
    const areas = () => [...document.querySelectorAll('.insp__areas li')].map((e) => e.textContent)
    expect(areas()).toHaveLength(4)
    expect(areas().every((t) => t!.endsWith('px²'))).toBe(true)
    expect(row('scale')).toContain(curateEn.tickIsMm)
    expect(row('scale')).toContain(curateEn.scaleAgrees)
    await click(button(curateEn.confirmOne))
    expect(areas().every((t) => t!.endsWith('mm²'))).toBe(true)
    expect(row('scale')).toContain('7.20 px/mm (ruler)')
    expect(store.records.value.map((r) => r.scaleConfirmed)).toEqual([true, false])
    await click(button(curateEn.undo, '[data-measure="scale"]'))
    await click(button(curateEn.confirmAll))
    expect(store.records.value.map((r) => r.scaleConfirmed)).toEqual([true, true])
    await click(button(curateEn.undoAll))
    expect(store.records.value.map((r) => r.scaleConfirmed)).toEqual([false, false])
  })
  it('gives transparency or the reason for none, the colour error with its warning, and the ring', async () => {
    await inspect([
      measuredRecord('a.jpg', { mimicry: mimicryOf('Aeria elara', table), colorCard: cardOf({ highlightClipped: true }), morphometrics: { ruler: null, transparency: { status: 'ok', pct: 65.42, hyalineFrac: 1, iou: 0.9 } } }),
      measuredRecord('b.jpg', { mimicry: mimicryOf('Aremfoxia ferra', table) }),
      measuredRecord('c.jpg', { mimicry: mimicryOf('Episcada mira', table), colorCard: false }),
      measuredRecord('d.jpg', { mimicry: mimicryOf('Morpho helenor', table), colorCard: false }),
    ])
    expect([row('transparency'), row('ring')]).toEqual(['Transparency65.4 %', 'Mimicry ringEurimedia'])
    expect(row('color')).toBe(`Color error ΔE20007.9 → 4.6${curateEn.whiteBurnt}`)
    expect(row('scale')).toContain(curateEn.cardIsStandard)
    await press('ArrowRight')
    expect([row('transparency'), row('ring')]).toEqual(['TransparencyN/A (single background)', 'Mimicry ringPolymorphic — verify morphConfusa, Mestra'])
    expect(row('color')).not.toContain(curateEn.whiteBurnt)
    await press('ArrowRight')
    expect([row('ring'), row('color')]).toEqual(['Mimicry ringSex-dependentAgnosia, Libethris', undefined])
    await press('ArrowRight')
    expect(row('ring')).toBeUndefined()
  })
  it('switches masks with M and colours with C, but not while typing', async () => {
    await inspect([measuredRecord('a.jpg'), measuredRecord('b.jpg')])
    const masks = () => document.querySelectorAll('[data-layer="masks"] polygon').length
    await press('m')
    expect(masks()).toBe(4)
    await press('m', $('input'))
    await press('c', $('input'))
    expect([masks(), $('.stage__slider')]).toEqual([4, null])
    await press('c')
    const slider = $('.stage__slider')
    expect([slider.getAttribute('role'), slider.getAttribute('aria-valuenow')]).toEqual(['slider', '50'])
    expect($('feComponentTransfer').getAttribute('color-interpolation-filters')).toBe('sRGB')
    expect($('feFuncR').getAttribute('tableValues')!.split(' ')).toHaveLength(256)
    // The arrow keys stay with the slider. Anywhere else they change the photo.
    await press('ArrowLeft', slider)
    await press('ArrowRight', slider, true)
    expect([slider.getAttribute('aria-valuenow'), $('.insp__title h2').textContent]).toEqual(['58', 'a.jpg'])
    await press('End', slider)
    expect($<HTMLElement>('.stage__after').style.clipPath).toContain('100')
    await press('ArrowRight')
    expect([$('.insp__title h2').textContent, masks()]).toEqual(['b.jpg', 4])
    await press('m')
    expect(masks()).toBe(0)
  })
  it('hides switches that have nothing to show', async () => {
    await inspect([measuredRecord('a.jpg', { attributes: null, colorCard: false, morphometrics: null })])
    expect([...document.querySelectorAll<HTMLElement>('[data-layer-switch]')].map((b) => b.dataset.layerSwitch)).toEqual(['caliper'])
    await press('c')
    expect($('.stage__slider')).toBeNull()
  })
  it('measures a known length by dragging or by two clicks, on a turned photo too', async () => {
    await inspect([measuredRecord('a.jpg', { morphometrics: null, colorCard: false })])
    const point = async (type: string, x: number, y: number, on: Element = $('.stage')) => { on.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, bubbles: true })); await nextTick() }
    const line = () => { const l = store.records.value[0].scaleCaliper; return l && [l.x1, l.y1, l.x2, l.y2, l.mm].map((v) => +v.toFixed(4)) }
    await click(button(curateEn.layerCaliperHint))
    expect($('.stage__hint').textContent).toBe(curateEn.caliperHint)
    await click(button('20 mm'))
    await point('pointerdown', 80, 250)
    await point('pointermove', 200, 250)
    await point('pointerup', 240, 250)
    expect(line()).toEqual([0.1, 0.5, 0.3, 0.5, 20])
    expect(row('scale')).toContain('16.00 px/mm (caliper)')
    // Another length in the box changes the scale at once. Nonsense does not.
    const input = $<HTMLInputElement>('.insp__mm')
    for (const v of ['10', '0', '-3', '']) { input.value = v; input.dispatchEvent(new Event('input')); await nextTick() }
    expect(line()![4]).toBe(10)
    const end = document.querySelectorAll('.stage__end')[1]
    await press('ArrowRight', end, true)
    expect(line()![2]).toBeCloseTo(0.3125, 4)
    expect($('.insp__title h2').textContent).toBe('a.jpg')
    await click(button(curateEn.undo, '[data-measure="scale"]'))
    expect(line()).toBeNull()
    // On its side the photo is 312.5 wide and 500 high: across the screen now runs along its height.
    await press('r')
    await point('pointerdown', 400, 100)
    await point('pointerup', 400, 100)
    await point('pointerdown', 400, 104)
    expect(line()).toBeNull()
    await point('pointerup', 400, 104)
    await point('pointerdown', 400, 300)
    expect(line()).toEqual([0.2, 0.5, 0.6, 0.5, 10])
  })
  it('offers both kinds of copies, and says where they went', async () => {
    store.records.value = [measuredRecord('a.jpg')]
    const files = new Map([['a.jpg', new File(['x'], 'a.jpg')]])
    store.derivables = { value: { color: files.size, masks: 3 } } as never
    store.session.value = sessionOf('handle')
    store.exportDerived = vi.fn(async (kind) => (kind === 'color' ? 1 : 'denied' as const)) as never
    await mount(ExportModal, { name: 'Tray 4' })
    expect($('[data-export="color"]').textContent).toContain('Color-calibrated copies (1)')
    expect($('[data-export="masks"]').textContent).toContain('exports/wing_masks/')
    await click($('[data-export="color"]'))
    await vi.waitFor(() => expect($('.export__note.is-ok').textContent).toContain('Saved in exports/color_calibrated/: 1.'))
    await click($('[data-export="masks"]'))
    await vi.waitFor(() => expect($('.export__note').textContent).toContain(curateEn.changeDenied))
    const asked: string[] = []
    store.zipDerived = async function* (kind) { asked.push(kind) }
    store.session.value = sessionOf('files')
    await nextTick()
    await click($('[data-export="masks"]'))
    await vi.waitFor(() => expect($('.export__note.is-ok')).toBeTruthy())
    expect(asked).toEqual(['masks'])
  })
  it('prints the measures in the mismatch report, in both languages', () => {
    const r = measuredRecord('a.jpg', { mimicry: mimicryOf('Aremfoxia ferra', table), colorCard: cardOf({ highlightClipped: true }), mismatch: { level: 'species', recorded: 'A b', predicted: 'C d', p: 0.9 } })
    const text = () => new DOMParser().parseFromString(auditReportHtml([r], new Map(), auditStrings([r], 'Tray'), String), 'text/html').body.textContent!.replace(/\s+/g, ' ')
    expect(text()).toMatch(/Wing areasLFW [\d,]+ px² · RFW .+TransparencyN\/A \(single background\) Color error ΔE20007\.9 → 4\.6 · White patch burnt out Mimicry ringPolymorphic — verify morph: Confusa, Mestra/)
    r.scaleConfirmed = true
    currentLocale.value = 'es'
    expect(text()).toMatch(/AA izq\. [\d.,]+ mm².+Escala7,20 px\/mm \(regla\).+Anillo miméticoPolimórfica/)
    expect(text()).not.toContain('undefined')
    const deep = (o: object): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? deep(v).map((x) => `${k}.${x}`) : [k]))
    expect(deep(curateEs).sort()).toEqual(deep(curateEn).sort())
  })
})
