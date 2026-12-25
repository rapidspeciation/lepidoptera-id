/**
 * Finds the JPEG a camera already stored inside a RAW or HEIF file, in plain TypeScript.
 * TIFF-based RAW (CR2, NEF, ARW, DNG, PEF, SRW, RW2), Olympus ORF, Canon CR3, Fuji RAF, and HEIF files with a JPEG item.
 */
export const RAW_EXTENSIONS = ['cr2', 'cr3', 'nef', 'arw', 'dng', 'orf', 'pef', 'srw', 'rw2', 'raf'] as const
const RAW_NAME = new RegExp(`\\.(${RAW_EXTENSIONS.join('|')})$`, 'i')
export const isRawName = (name: string): boolean => RAW_NAME.test(name)

const TYPE_BYTES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 13: 4 }

export interface IfdEntry {
  type: number
  count: number
  /** Offset of the value itself, whether it is inline or elsewhere. */
  at: number
}

/** Bounds-checked TIFF reader. Offsets in the file are relative to `base`. */
export class Tiff {
  readonly view: DataView
  readonly little: boolean
  constructor(bytes: Uint8Array, readonly base = 0, little?: boolean) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.little = little ?? this.view.getUint16(base) === 0x4949
  }
  u16(o: number): number { return o >= 0 && o + 2 <= this.view.byteLength ? this.view.getUint16(o, this.little) : 0 }
  u32(o: number): number { return o >= 0 && o + 4 <= this.view.byteLength ? this.view.getUint32(o, this.little) : 0 }
  firstIfd(): number { return this.u32(this.base + 4) }

  ifd(offset: number): { tags: Map<number, IfdEntry>; next: number } {
    const at = this.base + offset
    const tags = new Map<number, IfdEntry>()
    const n = offset > 0 ? this.u16(at) : 0
    if (!n || at + 2 + n * 12 > this.view.byteLength) return { tags, next: 0 }
    for (let k = 0; k < n; k++) {
      const e = at + 2 + k * 12
      const type = this.u16(e + 2)
      const count = this.u32(e + 4)
      const inline = (TYPE_BYTES[type] ?? 1) * count <= 4
      tags.set(this.u16(e), { type, count, at: inline ? e + 8 : this.base + this.u32(e + 8) })
    }
    return { tags, next: this.u32(at + 2 + n * 12) }
  }
  num(e: IfdEntry | undefined, i = 0): number {
    if (!e || i >= e.count) return 0
    return e.type === 3 ? this.u16(e.at + i * 2) : this.u32(e.at + i * 4)
  }
  text(e: IfdEntry | undefined, max = 64): string {
    if (!e) return ''
    let out = ''
    for (let i = 0; i < Math.min(e.count, max) && e.at + i < this.view.byteLength; i++) {
      const c = this.view.getUint8(e.at + i)
      if (!c) break
      out += String.fromCharCode(c)
    }
    return out.trim()
  }
  rational(at: number): number {
    const d = this.u32(at + 4)
    return d ? this.u32(at) / d : NaN
  }
}

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n))

/** True for a baseline or progressive JPEG a browser can show. RAW data itself is often stored as lossless JPEG. */
export function isViewableJpeg(b: Uint8Array): boolean {
  if (b.length < 8 || b[0] !== 0xff || b[1] !== 0xd8) return false
  let i = 2
  while (i + 4 <= b.length && b[i] === 0xff) {
    const m = b[i + 1]
    if (m === 0xff) { i++; continue }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return m <= 0xc2
    if (m === 0xda) return false
    i += 2 + ((b[i + 2] << 8) | b[i + 3])
  }
  return false
}

function largestJpeg(b: Uint8Array, spans: [at: number, len: number][]): Uint8Array | null {
  let best: Uint8Array | null = null
  for (const [at, len] of spans) {
    if (at <= 0 || len <= (best?.length ?? 0) || at + len > b.length) continue
    const jpeg = b.subarray(at, at + len)
    if (isViewableJpeg(jpeg)) best = jpeg
  }
  return best
}

function olympusSpans(t: Tiff, bytes: Uint8Array): [number, number][] {
  const { tags } = t.ifd(t.firstIfd())
  const note = t.ifd(t.num(tags.get(0x8769))).tags.get(0x927c)
  if (!note) return []
  const head = ascii(bytes, note.at, 10)
  // Newer notes count offsets from their own start, the oldest ones from the file.
  const [skip, base] = head.startsWith('OM SYSTEM') ? [16, note.at] : head.startsWith('OLYMPUS\0') ? [12, note.at] : [8, t.base]
  if (!/^(OLYMP|OM SYSTEM)/.test(head)) return []
  const n = new Tiff(bytes, base, t.little)
  const root = n.ifd(note.at + skip - base).tags
  const settings = root.get(0x2020)
  if (!settings) return []
  const inner = n.ifd(settings.type === 13 || settings.type === 4 ? n.num(settings) : settings.at - base).tags
  return [[base + n.num(inner.get(0x101)), n.num(inner.get(0x102))]]
}

function tiffPreview(b: Uint8Array): Uint8Array | null {
  const t = new Tiff(b)
  const spans: [number, number][] = []
  const queue = [t.firstIfd()]
  const seen = new Set<number>()
  while (queue.length && seen.size < 32) {
    const offset = queue.shift()!
    if (!offset || seen.has(offset)) continue
    seen.add(offset)
    const { tags, next } = t.ifd(offset)
    queue.push(next)
    const subs = tags.get(0x14a)
    for (let i = 0; subs && i < Math.min(subs.count, 8); i++) queue.push(t.num(subs, i))
    spans.push([t.num(tags.get(0x201)), t.num(tags.get(0x202))])
    const compression = t.num(tags.get(0x103))
    const strips = tags.get(0x111)
    if ((compression === 6 || compression === 7) && strips?.count === 1) {
      spans.push([t.num(strips), t.num(tags.get(0x117))])
    }
    const panasonic = tags.get(0x2e)
    if (panasonic) spans.push([panasonic.at, panasonic.count])
  }
  spans.push(...olympusSpans(t, b))
  return largestJpeg(b, spans)
}

interface Box { type: string; start: number; end: number }

export function* isoBoxes(b: Uint8Array, start = 0, end = b.length): Generator<Box> {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let at = start
  while (at + 8 <= end) {
    let size = v.getUint32(at)
    let head = 8
    if (size === 1 && at + 16 <= end) {
      size = v.getUint32(at + 8) * 2 ** 32 + v.getUint32(at + 12)
      head = 16
    } else if (size === 0) size = end - at
    if (size < head) return
    yield { type: ascii(b, at + 4, 4), start: at + head, end: Math.min(end, at + size) }
    at += size
  }
}

const CR3_META = '85c0b687820f11e08111f4ce462b6a48'
const CR3_PREVIEW = 'eaf42b5e1c984b88b9fbb7dc406e4d16'
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

/** Payloads of Canon's own boxes: `CMT1` (main tags), `CMT2` (exposure), `CMT4` (GPS), `THMB` and `PRVW`. */
export function cr3Boxes(b: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>()
  const collect = (start: number, end: number) => {
    for (const x of isoBoxes(b, start, end)) out.set(x.type, b.subarray(x.start, x.end))
  }
  for (const top of isoBoxes(b)) {
    if (top.type === 'moov') {
      for (const x of isoBoxes(b, top.start, top.end)) {
        if (x.type === 'uuid' && hex(b.subarray(x.start, x.start + 16)) === CR3_META) collect(x.start + 16, x.end)
      }
    } else if (top.type === 'uuid' && hex(b.subarray(top.start, top.start + 16)) === CR3_PREVIEW) {
      collect(top.start + 24, top.end)
    }
  }
  return out
}

function cr3Preview(b: Uint8Array): Uint8Array | null {
  const boxes = cr3Boxes(b)
  for (const type of ['PRVW', 'THMB']) {
    const p = boxes.get(type)
    if (!p) continue
    // A short header (size, width, height) comes first and its length differs between the two boxes.
    for (let i = 0; i < Math.min(48, p.length - 3); i++) {
      if (p[i] === 0xff && p[i + 1] === 0xd8 && p[i + 2] === 0xff && isViewableJpeg(p.subarray(i))) return p.subarray(i)
    }
  }
  return null
}

/** Items of a HEIF file by type, for example `Exif` or an embedded `jpeg` preview. */
export function heifItems(b: Uint8Array, wanted: string): Uint8Array[] {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const meta = [...isoBoxes(b)].find((x) => x.type === 'meta')
  if (!meta) return []
  const parts = [...isoBoxes(b, meta.start + 4, meta.end)]
  const iinf = parts.find((x) => x.type === 'iinf')
  const iloc = parts.find((x) => x.type === 'iloc')
  if (!iinf || !iloc) return []
  const ids = new Set<number>()
  for (const x of isoBoxes(b, iinf.start + (b[iinf.start] ? 8 : 6), iinf.end)) {
    if (x.type !== 'infe' || b[x.start] < 2) continue
    const wide = b[x.start] === 3
    if (ascii(b, x.start + (wide ? 10 : 8), 4) === wanted) ids.add(wide ? v.getUint32(x.start + 4) : v.getUint16(x.start + 4))
  }
  const version = b[iloc.start]
  const sizes = v.getUint16(iloc.start + 4)
  const [offBytes, lenBytes, baseBytes, idxBytes] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15, version ? sizes & 15 : 0]
  let at = iloc.start + 6
  const read = (n: number) => {
    let x = 0
    for (let i = 0; i < n; i++) x = x * 256 + b[at++]
    return x
  }
  const count = read(version < 2 ? 2 : 4)
  const out: Uint8Array[] = []
  for (let i = 0; i < count && at < iloc.end; i++) {
    const id = read(version < 2 ? 2 : 4)
    const method = version ? read(2) & 15 : 0
    read(2)
    const base = read(baseBytes)
    const extents = read(2)
    for (let k = 0; k < extents; k++) {
      read(idxBytes)
      const offset = base + read(offBytes)
      const length = read(lenBytes)
      if (ids.has(id) && method === 0 && extents === 1 && offset + length <= b.length) out.push(b.subarray(offset, offset + length))
    }
  }
  return out
}

/** The largest JPEG stored in the file, or null when there is none this reader understands. */
export function extractEmbeddedJpeg(b: Uint8Array): Uint8Array | null {
  try {
    if (b.length < 16) return null
    if (ascii(b, 0, 15) === 'FUJIFILMCCD-RAW' && b.length >= 92) {
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
      return largestJpeg(b, [[v.getUint32(84), v.getUint32(88)]])
    }
    if (ascii(b, 4, 4) === 'ftyp') {
      if (ascii(b, 8, 4).startsWith('crx')) return cr3Preview(b)
      return heifItems(b, 'jpeg').filter(isViewableJpeg).sort((x, y) => y.length - x.length)[0] ?? null
    }
    const order = ascii(b, 0, 2)
    return order === 'II' || order === 'MM' ? tiffPreview(b) : null
  } catch {
    return null
  }
}
