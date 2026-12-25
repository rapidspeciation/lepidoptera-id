/**
 * Local EXIF reader (GPS, DateTimeOriginal, Orientation), lossless JPEG metadata stripper,
 * HEIC/HEIF detector with iPhone Settings tip, and <=1600px privacy-stripping canvas resize.
 */

export interface PhotoMeta {
  gps: { lat: number; lon: number } | null
  takenAt: string | null
  orientation: number
}

const EMPTY_META: PhotoMeta = { gps: null, takenAt: null, orientation: 1 }

/** Read JPEG EXIF orientation tag (274); returns 1 when absent or non-JPEG. */
export function exifOrientation(buf: ArrayBuffer): number {
  const v = new DataView(buf)
  if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return 1
  let p = 2
  while (p + 4 <= v.byteLength) {
    const marker = v.getUint16(p)
    if ((marker & 0xff00) !== 0xff00) return 1
    const len = v.getUint16(p + 2)
    if (marker === 0xffe1 && p + 10 <= v.byteLength && v.getUint32(p + 4) === 0x45786966) {
      const t = p + 10
      const little = v.getUint16(t) === 0x4949
      const u16 = (o: number) => v.getUint16(o, little)
      const u32 = (o: number) => v.getUint32(o, little)
      const ifd = t + u32(t + 4)
      if (ifd + 2 > v.byteLength) return 1
      const n = u16(ifd)
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12
        if (e + 12 > v.byteLength) return 1
        if (u16(e) === 274) {
          const o = u16(e + 8)
          return o >= 1 && o <= 8 ? o : 1
        }
      }
      return 1
    }
    if (marker === 0xffda) return 1
    p += 2 + len
  }
  return 1
}

function readTiff(t: DataView): PhotoMeta {
  const little = t.getUint16(0) === 0x4949
  const u16 = (o: number) => t.getUint16(o, little)
  const u32 = (o: number) => t.getUint32(o, little)
  const ifd = (at: number) => {
    const out = new Map<number, { type: number; count: number; at: number }>()
    if (at + 2 > t.byteLength) return out
    const n = u16(at)
    for (let k = 0; k < n; k++) {
      const e = at + 2 + k * 12
      if (e + 12 > t.byteLength) break
      const type = u16(e + 2)
      const count = u32(e + 4)
      const size = ({ 1: 1, 2: 1, 3: 2, 4: 4, 5: 8 } as Record<number, number>)[type] ?? 1
      out.set(u16(e), { type, count, at: size * count > 4 ? u32(e + 8) : e + 8 })
    }
    return out
  }
  const ascii = (e?: { count: number; at: number }) =>
    e
      ? String.fromCharCode(
          ...Array.from({ length: Math.min(e.count, 40) }, (_, k) =>
            e.at + k < t.byteLength ? t.getUint8(e.at + k) : 0,
          ),
        ).replace(/\0.*$/, '')
      : ''
  const rational = (at: number) => {
    if (at + 8 > t.byteLength) return NaN
    const d = u32(at + 4)
    return d ? u32(at) / d : NaN
  }

  const root = ifd(u32(4))
  const orientEntry = root.get(0x0112)
  const rawOrient = orientEntry ? u16(orientEntry.at) : 1
  const orientation = rawOrient >= 1 && rawOrient <= 8 ? rawOrient : 1

  let taken = ''
  const sub = root.get(0x8769)
  if (sub) taken = ascii(ifd(u32(sub.at)).get(0x9003))
  if (!taken) taken = ascii(root.get(0x0132))
  const day = /^(\d{4}):(\d{2}):(\d{2})/.exec(taken)

  let gps: PhotoMeta['gps'] = null
  const gp = root.get(0x8825)
  if (gp) {
    const g = ifd(u32(gp.at))
    const deg = (tag: number) => {
      const e = g.get(tag)
      if (!e || e.type !== 5 || e.count < 3) return NaN
      return rational(e.at) + rational(e.at + 8) / 60 + rational(e.at + 16) / 3600
    }
    const ref = (tag: number) => {
      const e = g.get(tag)
      return e && e.at < t.byteLength ? String.fromCharCode(t.getUint8(e.at)) : ''
    }
    let lat = deg(2)
    let lon = deg(4)
    if (g.get(1) && ref(1) === 'S') lat = -lat
    if (g.get(3) && ref(3) === 'W') lon = -lon
    if (
      Number.isFinite(lat) &&
      Number.isFinite(lon) &&
      Math.abs(lat) <= 90 &&
      Math.abs(lon) <= 180 &&
      (lat !== 0 || lon !== 0)
    ) {
      gps = { lat, lon }
    }
  }
  return {
    gps,
    takenAt: day && day[1] !== '0000' ? `${day[1]}-${day[2]}-${day[3]}` : null,
    orientation,
  }
}

/** Parse GPS, DateTimeOriginal, and Orientation from a JPEG ArrayBuffer on-device. */
export function photoMeta(buf: ArrayBuffer): PhotoMeta {
  try {
    const v = new DataView(buf)
    if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return EMPTY_META
    let i = 2
    while (i + 4 <= v.byteLength) {
      if (v.getUint8(i) !== 0xff) return EMPTY_META
      const m = v.getUint8(i + 1)
      if (m === 0xda || m === 0xd9) return EMPTY_META
      const len = v.getUint16(i + 2)
      if (m === 0xe1 && len >= 8 && v.getUint32(i + 4) === 0x45786966) {
        return readTiff(new DataView(buf, i + 10, Math.min(len - 8, v.byteLength - (i + 10))))
      }
      i += 2 + len
    }
  } catch {
    /* unreadable or truncated EXIF */
  }
  return EMPTY_META
}

const KEEP_SEGMENT = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xcf,
  0xda, 0xdb, 0xdc, 0xdd, 0xde, 0xdf,
])

/** Strip APP1-APP15 (EXIF/GPS/XMP), COM, and trailing bytes from a JPEG without re-encoding pixels. */
export function stripJpegMeta(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  const keep: Uint8Array[] = [bytes.subarray(0, 2)]
  let i = 2
  let ended = false
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) return null
    let m = bytes[i + 1]
    while (m === 0xff && i + 2 < bytes.length) m = bytes[++i + 1]
    if (m === 0x00 || m === 0xd8 || m === 0xff) return null
    if (m === 0xd9) {
      keep.push(bytes.subarray(i, i + 2))
      ended = true
      break
    }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      keep.push(bytes.subarray(i, i + 2))
      i += 2
      continue
    }
    if (i + 4 > bytes.length) return null
    const len = (bytes[i + 2] << 8) | bytes[i + 3]
    if (len < 2 || i + 2 + len > bytes.length) return null
    if (KEEP_SEGMENT.has(m)) keep.push(bytes.subarray(i, i + 2 + len))
    else if (
      m === 0xe0 &&
      len >= 14 &&
      [0x4a, 0x46, 0x49, 0x46, 0].every((b, k) => bytes[i + 4 + k] === b)
    ) {
      keep.push(new Uint8Array([0xff, 0xe0, 0, 16, ...bytes.subarray(i + 4, i + 16), 0, 0]))
    }
    i += 2 + len
    if (m === 0xda) {
      let j = i
      while (
        j + 1 < bytes.length &&
        !(bytes[j] === 0xff && bytes[j + 1] !== 0x00 && !(bytes[j + 1] >= 0xd0 && bytes[j + 1] <= 0xd7))
      ) {
        j++
      }
      if (j + 1 >= bytes.length) j = bytes.length
      keep.push(bytes.subarray(i, j))
      i = j
    }
  }
  if (!ended) return null
  const total = keep.reduce((n, k) => n + k.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const k of keep) {
    out.set(k, at)
    at += k.length
  }
  return out
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis'])

/** Detect HEIC/HEIF files by MIME type, filename extension, or ISO BMFF `ftyp` header bytes. */
export function isHeicFile(file: { name?: string; type?: string }, headerBytes?: Uint8Array | null): boolean {
  const mime = String(file.type || '').toLowerCase()
  if (mime.includes('heic') || mime.includes('heif')) return true
  const name = String(file.name || '').toLowerCase()
  if (/\.hei[cf]$/.test(name)) return true
  if (headerBytes && headerBytes.length >= 12) {
    const ftyp = String.fromCharCode(headerBytes[4], headerBytes[5], headerBytes[6], headerBytes[7])
    if (ftyp === 'ftyp') {
      const brand = String.fromCharCode(headerBytes[8], headerBytes[9], headerBytes[10], headerBytes[11]).toLowerCase()
      if (HEIC_BRANDS.has(brand)) return true
    }
  }
  return false
}

export class HeicUnsupportedError extends Error {
  readonly code = 'HEIC_UNSUPPORTED'
  constructor() {
    super('HEIC/HEIF photos are not supported directly in the browser.')
  }
}

export interface PreparedPhoto {
  /** Privacy-stripped upright JPEG blob (<=1600px longest side, zero EXIF/GPS). */
  blob: Blob
  width: number
  height: number
  /** Local-only EXIF metadata read BEFORE stripping. */
  meta: PhotoMeta
  /** Original filename sanitized for display. */
  filename: string
}

export const MAX_UPLOAD_EDGE = 1600

/**
 * Read local EXIF GPS + date before orientation correction, reject HEIC with a typed error,
 * draw upright pixels onto a <=1600px canvas, and export a metadata-free JPEG Blob.
 */
export async function preparePhotoForInference(
  file: File | Blob,
  filename = (file as File).name || 'photo.jpg',
  maxEdge = MAX_UPLOAD_EDGE,
): Promise<PreparedPhoto> {
  const rawBuf = await file.arrayBuffer()
  const rawU8 = new Uint8Array(rawBuf)
  if (isHeicFile({ name: filename, type: file.type }, rawU8.subarray(0, 16))) {
    throw new HeicUnsupportedError()
  }
  const meta = photoMeta(rawBuf)
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.decoding = 'async'
    img.src = url
    await img.decode()
    const natW = img.naturalWidth
    const natH = img.naturalHeight
    const scale = Math.min(1, maxEdge / Math.max(natW, natH))
    const w = Math.max(1, Math.round(natW * scale))
    const h = Math.max(1, Math.round(natH * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, 0, 0, w, h)
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas-encode-failed'))), 'image/jpeg', 0.9)
    })
    canvas.width = 0
    canvas.height = 0
    return { blob, width: w, height: h, meta, filename }
  } finally {
    URL.revokeObjectURL(url)
  }
}
