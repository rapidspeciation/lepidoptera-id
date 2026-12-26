/** Decodes photos two at a time into small previews, and measures them on the way. Full-size pixels are freed at once. */
import { colorGrid, dHashFromGray } from '../pipeline/embeddings'
import { luminance, measureQc, QC_EDGE } from '../pipeline/qcFlags'
import type { ExifFacts, QcFlags } from '../types'
import { readExifFacts } from './orientation'
import { extractEmbeddedJpeg } from './rawPreview'

export const THUMB_EDGE = 420
export const MAX_DECODES = 2
export const MAX_MEMORY_THUMBS = 200
const JPEG_HEAD = 256 * 1024

export class UnreadablePhotoError extends Error {}

export interface UprightBitmap {
  bitmap: ImageBitmap
  exif: ExifFacts
  /** EXIF orientation still to apply when drawing. Browsers already applied the one inside a JPEG. */
  turn: number
  width: number
  height: number
}

export async function decodePhoto(file: Blob, kind: 'image' | 'raw' | 'heic'): Promise<UprightBitmap> {
  const bytes = new Uint8Array(await (kind === 'image' ? file.slice(0, JPEG_HEAD) : file).arrayBuffer())
  const exif = readExifFacts(bytes)
  let bitmap: ImageBitmap | null = null
  let turn = 1
  if (kind !== 'raw') bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null)
  if (!bitmap && kind !== 'image') {
    const jpeg = extractEmbeddedJpeg(bytes)
    if (jpeg) {
      const blob = new Blob([jpeg as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
      bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' }).catch(() => null)
      if (readExifFacts(jpeg).orientation === 1) turn = exif.orientation
    }
  }
  if (!bitmap) throw new UnreadablePhotoError('no readable image')
  const [width, height] = turn >= 5 ? [bitmap.height, bitmap.width] : [bitmap.width, bitmap.height]
  return { bitmap, exif, turn, width, height }
}

/** Canvas transform that shows EXIF orientation `turn` upright in a `w` x `h` box. */
export function orientationMatrix(turn: number, w: number, h: number): [number, number, number, number, number, number] {
  const m: Record<number, [number, number, number, number, number, number]> = {
    2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h], 5: [0, 1, 1, 0, 0, 0],
    6: [0, 1, -1, 0, w, 0], 7: [0, -1, -1, 0, w, h], 8: [0, -1, 1, 0, 0, h],
  }
  return m[turn] ?? [1, 0, 0, 1, 0, 0]
}

export function drawUpright(p: UprightBitmap, maxEdge: number): HTMLCanvasElement {
  const scale = Math.min(1, maxEdge / Math.max(p.width, p.height))
  const w = Math.max(1, Math.round(p.width * scale))
  const h = Math.max(1, Math.round(p.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: maxEdge <= QC_EDGE })!
  ctx.imageSmoothingQuality = 'high'
  ctx.setTransform(...orientationMatrix(p.turn, w, h))
  if (p.turn >= 5) ctx.drawImage(p.bitmap, 0, 0, h, w)
  else ctx.drawImage(p.bitmap, 0, 0, w, h)
  return canvas
}

function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return
  canvas.width = 0
  canvas.height = 0
}

/** Full size, upright, and turned clockwise by 0, 90, 180 or 270 degrees. */
export function drawTurned(p: UprightBitmap, clockwise: number): HTMLCanvasElement {
  const up = drawUpright(p, Infinity)
  if (!(clockwise % 360)) return up
  try {
    const out = document.createElement('canvas')
    ;[out.width, out.height] = clockwise % 180 ? [up.height, up.width] : [up.width, up.height]
    const g = out.getContext('2d')!
    g.translate(out.width / 2, out.height / 2)
    g.rotate((clockwise * Math.PI) / 180)
    g.drawImage(up, -up.width / 2, -up.height / 2)
    return out
  } finally {
    releaseCanvas(up)
  }
}

export function toJpeg(canvas: HTMLCanvasElement, quality = 0.85): Promise<Blob> {
  return new Promise((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error('encode failed'))), 'image/jpeg', quality))
}

export interface PhotoAnalysis {
  thumb: Blob
  width: number
  height: number
  exif: ExifFacts
  qc: QcFlags
  dHash: string
  colors: string
  /** Upright copy for the AI (longest side 1600 px, like Field Mode), when asked for. */
  forAi: Blob | null
}

export async function analyzePhoto(file: Blob, kind: 'image' | 'raw' | 'heic', aiEdge = 0): Promise<PhotoAnalysis> {
  const photo = await decodePhoto(file, kind)
  let small: HTMLCanvasElement | null = null
  let tiny: HTMLCanvasElement | null = null
  let thumbCanvas: HTMLCanvasElement | null = null
  let aiCanvas: HTMLCanvasElement | null = null
  try {
    small = drawUpright(photo, QC_EDGE)
    const ctx = small.getContext('2d')!
    const qc = measureQc(ctx.getImageData(0, 0, small.width, small.height).data, small.width, small.height)
    tiny = document.createElement('canvas')
    tiny.width = 9
    tiny.height = 8
    const tinyCtx = tiny.getContext('2d', { willReadFrequently: true })!
    tinyCtx.imageSmoothingQuality = 'high'
    tinyCtx.drawImage(small, 0, 0, 9, 8)
    const cells = tinyCtx.getImageData(0, 0, 9, 8).data
    const dHash = dHashFromGray(luminance(cells, 72))
    releaseCanvas(small)
    small = null
    releaseCanvas(tiny)
    tiny = null
    thumbCanvas = drawUpright(photo, THUMB_EDGE)
    const thumb = await toJpeg(thumbCanvas, 0.8)
    releaseCanvas(thumbCanvas)
    thumbCanvas = null
    let forAi: Blob | null = null
    if (aiEdge) {
      aiCanvas = drawUpright(photo, aiEdge)
      forAi = await toJpeg(aiCanvas, 0.9)
      releaseCanvas(aiCanvas)
      aiCanvas = null
    }
    return { thumb, width: photo.width, height: photo.height, exif: photo.exif, qc, dHash, colors: colorGrid(cells), forAi }
  } finally {
    releaseCanvas(small)
    releaseCanvas(tiny)
    releaseCanvas(thumbCanvas)
    releaseCanvas(aiCanvas)
    photo.bitmap.close()
  }
}

/** Runs at most `limit` jobs at once. The newest request goes first, so the photos on screen win while scrolling. */
export function createDecodeQueue(limit = MAX_DECODES) {
  const waiting: { run: () => Promise<void>; cancelled: () => boolean }[] = []
  let active = 0
  function pump(): void {
    while (active < limit && waiting.length) {
      const job = waiting.pop()!
      if (job.cancelled()) continue
      active++
      void job.run().finally(() => { active--; pump() })
    }
  }
  return {
    add<T>(work: () => Promise<T>, cancelled: () => boolean = () => false): Promise<T> {
      return new Promise<T>((ok, no) => {
        waiting.push({ cancelled: () => cancelled() && (no(new DOMException('skipped', 'AbortError')), true), run: () => work().then(ok, no) })
        pump()
      })
    },
    get active() { return active },
  }
}

/** Preview addresses by photo, oldest use dropped first. Dropped addresses are released right away. */
export function createThumbCache(max = MAX_MEMORY_THUMBS, onDrop: (id: string) => void = () => {}) {
  const kept = new Map<string, { url: string; blob: Blob }>()
  const drop = (id: string) => {
    const hit = kept.get(id)
    if (!hit) return
    kept.delete(id)
    URL.revokeObjectURL(hit.url)
    onDrop(id)
  }
  return {
    get(id: string): string | undefined {
      const hit = kept.get(id)
      if (hit) { kept.delete(id); kept.set(id, hit) }
      return hit?.url
    },
    blob: (id: string): Blob | null => kept.get(id)?.blob ?? null,
    set(id: string, blob: Blob): string {
      drop(id)
      const url = URL.createObjectURL(blob)
      kept.set(id, { url, blob })
      while (kept.size > max) drop(kept.keys().next().value!)
      return url
    },
    drop,
    clear() { for (const id of [...kept.keys()]) drop(id) },
    get size() { return kept.size },
  }
}
