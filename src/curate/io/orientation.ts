/** EXIF facts of a photo: orientation, GPS, camera and time, for JPEG, TIFF-based RAW, CR3, RAF and HEIF. */
import { photoMeta } from '../../lib/geo/exifGps'
import type { ExifFacts } from '../types'
import { cr3Boxes, extractEmbeddedJpeg, heifItems, Tiff, type IfdEntry } from './rawPreview'

export const NO_EXIF: ExifFacts = { gps: null, takenAt: null, make: '', model: '', orientation: 1 }

type Tags = Map<number, IfdEntry>

function gpsFrom(t: Tiff, g: Tags): ExifFacts['gps'] {
  const degrees = (tag: number) => {
    const e = g.get(tag)
    return e && e.type === 5 && e.count >= 3 ? t.rational(e.at) + t.rational(e.at + 8) / 60 + t.rational(e.at + 16) / 3600 : NaN
  }
  const lat = degrees(2) * (t.text(g.get(1)) === 'S' ? -1 : 1)
  const lon = degrees(4) * (t.text(g.get(3)) === 'W' ? -1 : 1)
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0) ? { lat, lon } : null
}

function isoTime(raw: string): string | null {
  const m = /^(\d{4}):(\d{2}):(\d{2})(?: (\d{2}:\d{2}:\d{2}))?/.exec(raw)
  if (!m || m[1] === '0000') return null
  return `${m[1]}-${m[2]}-${m[3]}${m[4] ? `T${m[4]}` : ''}`
}

function factsFrom(t: Tiff, root: Tags, exif: Tags, gps: ExifFacts['gps'], exifTiff = t): ExifFacts {
  const o = t.num(root.get(0x112))
  return {
    gps,
    takenAt: isoTime(exifTiff.text(exif.get(0x9003))) ?? isoTime(t.text(root.get(0x132))),
    make: t.text(root.get(0x10f)),
    model: t.text(root.get(0x110)),
    orientation: o >= 1 && o <= 8 ? o : 1,
  }
}

export function tiffFacts(bytes: Uint8Array): ExifFacts {
  const t = new Tiff(bytes)
  const root = t.ifd(t.firstIfd()).tags
  const exif = t.ifd(t.num(root.get(0x8769))).tags
  const gps = root.has(0x8825) ? gpsFrom(t, t.ifd(t.num(root.get(0x8825))).tags) : null
  return factsFrom(t, root, exif, gps)
}

function jpegExif(b: Uint8Array): Uint8Array | null {
  let i = 2
  while (i + 10 <= b.length && b[i] === 0xff && b[i + 1] !== 0xda) {
    const len = (b[i + 2] << 8) | b[i + 3]
    if (b[i + 1] === 0xe1 && String.fromCharCode(...b.subarray(i + 4, i + 8)) === 'Exif') return b.subarray(i + 10, i + 2 + len)
    i += 2 + len
  }
  return null
}

export function readExifFacts(b: Uint8Array): ExifFacts {
  try {
    if (b[0] === 0xff && b[1] === 0xd8) {
      const tiff = jpegExif(b)
      if (!tiff) return NO_EXIF
      const base = photoMeta(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer)
      const more = tiffFacts(tiff)
      return { ...more, gps: base.gps, orientation: base.orientation, takenAt: more.takenAt ?? base.takenAt }
    }
    const kind = String.fromCharCode(...b.subarray(4, 12))
    if (kind.startsWith('ftypcrx')) {
      const boxes = cr3Boxes(b)
      const main = boxes.get('CMT1')
      if (!main) return NO_EXIF
      const t = new Tiff(main)
      const second = boxes.get('CMT2')
      const place = boxes.get('CMT4')
      const x = second ? new Tiff(second) : t
      const g = place ? new Tiff(place) : null
      return factsFrom(t, t.ifd(t.firstIfd()).tags, second ? x.ifd(x.firstIfd()).tags : new Map(),
        g ? gpsFrom(g, g.ifd(g.firstIfd()).tags) : null, x)
    }
    if (kind.startsWith('ftyp')) {
      const item = heifItems(b, 'Exif')[0]
      if (!item) return NO_EXIF
      const skip = 4 + new DataView(item.buffer, item.byteOffset).getUint32(0)
      return tiffFacts(item.subarray(skip))
    }
    if (String.fromCharCode(...b.subarray(0, 8)) === 'FUJIFILM') {
      const jpeg = extractEmbeddedJpeg(b)
      return jpeg ? readExifFacts(jpeg) : NO_EXIF
    }
    const order = String.fromCharCode(b[0], b[1])
    return order === 'II' || order === 'MM' ? tiffFacts(b) : NO_EXIF
  } catch {
    return NO_EXIF
  }
}

// ---- lossless rotation: only the two bytes of the Orientation tag change ----

export interface OrientationSlot {
  /** The number in the file, normally 1 to 8. */
  value: number
  /** Where its two bytes sit in the file. */
  offset: number
  littleEndian: boolean
}

const SCAN_BYTES = 256 * 1024
const text = (v: DataView, at: number, n: number) => String.fromCharCode(...new Uint8Array(v.buffer, v.byteOffset + at, Math.max(0, Math.min(n, v.byteLength - at))))

interface IfdAt { ifd: number; littleEndian: boolean }

/** Absolute position of IFD0 for the TIFF block at `base`. Old Olympus and Panasonic RAW files use their own magic number. */
function firstIfd(v: DataView, base: number): IfdAt | null {
  if (base + 8 > v.byteLength) return null
  const order = v.getUint16(base)
  if (order !== 0x4949 && order !== 0x4d4d) return null
  const littleEndian = order === 0x4949
  if (![42, 0x4f52, 0x5352, 0x55].includes(v.getUint16(base + 2, littleEndian))) return null
  return { ifd: base + v.getUint32(base + 4, littleEndian), littleEndian }
}

/** `shift` is the position of the view inside the file. */
function slotIn(v: DataView, { ifd, littleEndian }: IfdAt, shift = 0): OrientationSlot | null {
  const at = ifd - shift
  if (at < 0 || at + 2 > v.byteLength) return null
  for (let i = 0, n = v.getUint16(at, littleEndian); i < n; i++) {
    const entry = at + 2 + 12 * i
    if (entry + 12 > v.byteLength) return null
    if (v.getUint16(entry, littleEndian) !== 0x112) continue
    if (v.getUint16(entry + 2, littleEndian) !== 3 || v.getUint32(entry + 4, littleEndian) !== 1) return null
    return { value: v.getUint16(entry + 8, littleEndian), offset: entry + 8 + shift, littleEndian }
  }
  return null
}

function* boxes(v: DataView, start: number, end: number): Generator<{ type: string; start: number; end: number }> {
  for (let at = start; at + 8 <= Math.min(end, v.byteLength);) {
    let size = v.getUint32(at)
    let header = 8
    if (size === 1 && at + 16 <= v.byteLength) { size = Number(v.getBigUint64(at + 8)); header = 16 }
    if (size === 0) size = end - at
    if (size < header) return
    yield { type: text(v, at + 4, 4), start: at + header, end: at + size }
    at += size
  }
}

function tiffBase(v: DataView): number | null {
  if (v.byteLength < 12) return null
  if (v.getUint16(0) === 0xffd8) {
    for (let at = 2; at + 10 <= v.byteLength && v.getUint8(at) === 0xff;) {
      const marker = v.getUint8(at + 1)
      if (marker === 0xda || marker === 0xd9) return null
      if (marker === 0xe1 && text(v, at + 4, 6) === 'Exif\0\0') return at + 10
      at += 2 + v.getUint16(at + 2)
    }
    return null
  }
  if (text(v, 4, 8) === 'ftypcrx ') {
    for (const moov of boxes(v, 0, v.byteLength)) if (moov.type === 'moov') {
      for (const u of boxes(v, moov.start, moov.end)) if (u.type === 'uuid' && u.start + 4 <= v.byteLength && v.getUint32(u.start) === 0x85c0b687) {
        for (const c of boxes(v, u.start + 16, u.end)) if (c.type === 'CMT1') return c.start
      }
    }
    return null
  }
  return 0
}

/** Null when the file has no Orientation tag to change: stripped JPEG, PNG, HEIC and RAF. */
export async function readOrientationSlot(file: Blob): Promise<OrientationSlot | null> {
  const v = new DataView(await file.slice(0, SCAN_BYTES).arrayBuffer())
  const base = tiffBase(v)
  const at = base === null ? null : firstIfd(v, base)
  if (!at) return null
  if (base === 0 && at.ifd + 2 > v.byteLength) {
    // TIFF writers often put the tag list after the pixels.
    return slotIn(new DataView(await file.slice(at.ifd, at.ifd + 65_536).arrayBuffer()), at, at.ifd)
  }
  return slotIn(v, at)
}

const TURNS = [[1, 6, 3, 8], [2, 7, 4, 5]]

/** Orientation number after turning the shown photo clockwise. Mirrored photos stay mirrored. */
export function turnOrientation(value: number, clockwise: number): number {
  const ring = TURNS.find((t) => t.includes(value)) ?? TURNS[0]
  const steps = ((Math.round(clockwise / 90) % 4) + 4) % 4
  return ring[(Math.max(0, ring.indexOf(value)) + steps) % 4]
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

/**
 * Writes the tag in place and reads it back. Returns the number that was there before.
 * Null means the file has no tag. Such a file is never written to.
 */
export async function writeOrientation(handle: FileSystemFileHandle, value: number): Promise<number | null> {
  const before = await handle.getFile()
  const slot = await readOrientationSlot(before)
  if (!slot) return null
  if (slot.value === value) return value
  const around = async (f: Blob) => new Uint8Array(await f.slice(Math.max(0, slot.offset - 4096), slot.offset + 4096).arrayBuffer())
  const expected = await around(before)
  const bytes = new Uint8Array(2)
  new DataView(bytes.buffer).setUint16(0, value, slot.littleEndian)
  expected.set(bytes, Math.min(4096, slot.offset))
  const out = await handle.createWritable({ keepExistingData: true })
  try {
    await out.write({ type: 'write', position: slot.offset, data: bytes })
  } catch (err) {
    await out.abort?.().catch(() => {})
    throw err
  }
  await out.close()
  const after = await handle.getFile()
  if (after.size !== before.size || !same(await around(after), expected)) throw new Error(`Orientation could not be verified: ${handle.name}`)
  return slot.value
}
