/** Uncompressed ZIP files, split into numbered parts that each open on their own. Photos are already compressed. */

export const ZIP_PART_BYTES = 512 * 1024 * 1024
export const ZIP_PART_MAX = 1.5 * 1024 * 1024 * 1024
const MAX_ENTRIES = 60_000
const CHUNK = 4 * 1024 * 1024
/** Room per file for the lists each part carries, used only to plan ahead. */
const LIST_BYTES = 2048
const LIST_BASE = 65_536
const END_BYTES = 22

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n >>> 0
})
export function crc32(bytes: Uint8Array, seed = 0): number {
  let c = ~seed
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8)
  return ~c >>> 0
}
/** Reads the file in slices, so a big photo is never in memory whole. */
export async function crcOfBlob(blob: Blob): Promise<number> {
  let c = 0
  for (let at = 0; at < blob.size; at += CHUNK) c = crc32(new Uint8Array(await blob.slice(at, at + CHUNK).arrayBuffer()), c)
  return c
}

export interface ZipEntry {
  path: string
  size: number
  /** Called when the part is written, so derived images are made one part at a time. */
  open: () => Promise<Blob> | Blob
  modified?: number
  /** Photo the file belongs to. It decides which rows the list of a part gets. */
  recordId?: string
  /** Checksum, when it is already known. */
  crc?: number
}
export const blobEntry = (path: string, blob: Blob, modified?: number, recordId?: string): ZipEntry => ({ path, size: blob.size, open: () => blob, modified, recordId })

const utf8 = new TextEncoder()
/** What a file takes in a ZIP, with its two headers. */
const weight = (path: string, bytes: number) => bytes + 76 + 2 * utf8.encode(path).length
const capOf = (partBytes: number) => Math.min(partBytes, ZIP_PART_MAX)

/** The parts to expect from the sizes known beforehand. Files that fit in no part are refused. */
export function planZipParts(entries: readonly ZipEntry[], partBytes = ZIP_PART_BYTES): ZipEntry[][] {
  const cap = capOf(partBytes)
  const big = entries.find((e) => weight(e.path, e.size) + END_BYTES > cap)
  if (big) throw new RangeError(`Too large for a ZIP part: ${big.path}`)
  return split(entries, cap)
}
function split(entries: readonly ZipEntry[], cap: number): ZipEntry[][] {
  const parts: ZipEntry[][] = []
  let used = Infinity
  for (const e of entries) {
    const n = weight(e.path, e.size) + LIST_BYTES
    if (used + n > cap || parts[parts.length - 1].length >= MAX_ENTRIES) {
      parts.push([])
      used = LIST_BASE
    }
    parts[parts.length - 1].push(e)
    used += n
  }
  return parts
}

function dos(ms: number): [time: number, date: number] {
  const d = new Date(ms)
  if (d.getFullYear() < 1980) return [0, 33]
  return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()]
}

function header(signature: number, size: number, fields: [at: number, bytes: 2 | 4, value: number][]): Uint8Array {
  const out = new Uint8Array(size)
  const v = new DataView(out.buffer)
  v.setUint32(0, signature, true)
  for (const [at, bytes, value] of fields) bytes === 2 ? v.setUint16(at, value, true) : v.setUint32(at, value, true)
  return out
}

export interface ZipHooks {
  crc?: (b: Blob) => Promise<number>
  assemble?: (chunks: BlobPart[]) => Blob
}

export async function buildZip(entries: readonly ZipEntry[], { crc = crcOfBlob, assemble = (c) => new Blob(c, { type: 'application/zip' }) }: ZipHooks = {}): Promise<Blob> {
  const chunks: BlobPart[] = []
  const central: Uint8Array[] = []
  const seen = new Set<string>()
  let at = 0
  let listBytes = 0
  for (const e of entries) {
    const key = e.path.toLowerCase()
    if (seen.has(key)) throw new Error(`Twice in one ZIP: ${e.path}`)
    seen.add(key)
    const blob = await e.open()
    const name = utf8.encode(e.path)
    const [time, date] = dos(e.modified ?? Date.now())
    const sum = e.crc ?? (await crc(blob))
    // Bit 11 marks the name as UTF-8. Method 0 is "stored".
    const shared = (o: number): [number, 2 | 4, number][] => [
      [o, 2, 20], [o + 2, 2, 0x800], [o + 4, 2, 0], [o + 6, 2, time], [o + 8, 2, date],
      [o + 10, 4, sum], [o + 14, 4, blob.size], [o + 18, 4, blob.size], [o + 22, 2, name.length],
    ]
    chunks.push(header(0x04034b50, 30, shared(4)) as BlobPart, name as BlobPart, blob)
    const row = header(0x02014b50, 46, [[4, 2, 20], ...shared(6), [42, 4, at]])
    central.push(row, name)
    listBytes += row.length + name.length
    at += 30 + name.length + blob.size
  }
  if (at + listBytes > 0xffff_fffe) throw new Error('ZIP part over 4 GiB')
  const end = header(0x06054b50, 22, [[8, 2, entries.length], [10, 2, entries.length], [12, 4, listBytes], [16, 4, at]])
  return assemble([...chunks, ...(central as BlobPart[]), end as BlobPart])
}

export const zipPartName = (i: number): string => `curate_export_part${String(i + 1).padStart(2, '0')}.zip`

/** A file as it went into a part. */
export interface PackedFile { path: string; bytes: number; crc32: number; recordId?: string }
export interface ZipPart {
  name: string
  blob: Blob
  index: number
  /** Expected parts. Copies are made on the way, so only the last part knows for sure. */
  total: number
  /** Files so far that fit in no part. */
  leftOut: { path: string; bytes: number }[]
}
/** Lists of one part. `last` part: nothing follows, so whatever belongs to no file goes here. */
export type PartLists = (files: readonly PackedFile[], part: { index: number; last: boolean; leftOut: ZipPart['leftOut'] }) => ZipEntry[]
interface Packed { entry: ZipEntry; blob: Blob; crc: number; weight: number }

/**
 * One part at a time. The next one starts only after the caller has saved the last. The limit holds for the finished
 * file with its lists and headers, measured on what was really written, not on what was expected.
 */
export async function* zipParts(entries: readonly ZipEntry[], lists: PartLists, partBytes = ZIP_PART_BYTES, hooks: ZipHooks = {}): AsyncGenerator<ZipPart> {
  const cap = capOf(partBytes)
  const planned = split(entries, cap).length
  const crc = hooks.crc ?? crcOfBlob
  const leftOut: ZipPart['leftOut'] = []
  /** Opened, but waiting for the next part. */
  let held: Packed[] = []
  let at = 0
  for (let index = 0; ; index++) {
    const part: Packed[] = []
    let used = END_BYTES
    while (part.length < MAX_ENTRIES && (held.length || at < entries.length)) {
      let next = held.shift()
      if (!next) {
        const entry = entries[at++]
        const blob = await entry.open()
        const n = weight(entry.path, blob.size)
        if (n + END_BYTES > cap) { leftOut.push({ path: entry.path, bytes: blob.size }); continue }
        next = { entry, blob, crc: await crc(blob), weight: n }
      }
      if (used + next.weight > cap) { held.unshift(next); break }
      part.push(next)
      used += next.weight
    }
    // The lists need room too, so the files at the end of the part may have to wait for the next one.
    let extra: ZipEntry[] = []
    let closed = false
    for (;;) {
      const last: boolean = !closed && !held.length && at >= entries.length
      extra = lists(part.map((p) => ({ path: p.entry.path, bytes: p.blob.size, crc32: p.crc, recordId: p.entry.recordId })), { index, last, leftOut })
      let over = used + extra.reduce((n, e) => n + weight(e.path, e.size), 0) - cap
      if (over <= 0) { closed = !last; break }
      if (part.length > 1) {
        while (over > 0 && part.length > 1) {
          const back = part.pop()!
          held.unshift(back)
          used -= back.weight
          over -= back.weight
        }
      } else if (last && part.length) closed = true
      else if (part.length) {
        const [big] = part.splice(0)
        used -= big.weight
        leftOut.push({ path: big.entry.path, bytes: big.blob.size })
      } else throw new RangeError('The lists of a ZIP part are over its limit')
    }
    if (part.length || !closed) {
      const blob = await buildZip([...part.map(({ entry, blob: body, crc: sum }) => ({ ...entry, open: () => body, crc: sum })), ...extra], hooks)
      if (blob.size > cap) throw new RangeError(`ZIP part over its limit: ${zipPartName(index)}`)
      yield { name: zipPartName(index), blob, index, total: closed ? Math.max(planned, index + 2) : index + 1, leftOut: [...leftOut] }
    } else index--
    if (!closed) return
  }
}

/** The files of a part with size and checksum, so each part can be checked without the others. */
export function partManifest(files: readonly PackedFile[], part: Parameters<PartLists>[1], table: string): string {
  return `${JSON.stringify({ schema: 'curate-export/1', part: part.index + 1, last: part.last, table, files: files.map((f) => ({ path: f.path, bytes: f.bytes, crc32: f.crc32.toString(16).padStart(8, '0') })), leftOut: part.leftOut }, null, 1)}\n`
}
