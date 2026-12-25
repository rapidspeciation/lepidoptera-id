/** Ways to open photos (folder picker, folder input, drag and drop), RAW + JPEG pairing, and reconnecting a session. */
import { newRecord, type SourceFile, type SpecimenRecord } from '../types'
import { isRawName } from './rawPreview'
import { currentPath } from './renamePlan'

const IMAGE = /\.(jpe?g|png|webp|avif|tiff?)$/i
const HEIC = /\.hei[cf]$/i
const TABLE = /\.(csv|tsv|json)$/i

export interface OpenedFolder {
  name: string
  handle: FileSystemDirectoryHandle | null
  files: SourceFile[]
}

type AccessMode = 'read' | 'readwrite'
type PermissionHandle = FileSystemDirectoryHandle & {
  queryPermission?: (o: { mode: AccessMode }) => Promise<PermissionState>
  requestPermission?: (o: { mode: AccessMode }) => Promise<PermissionState>
}
type PickerWindow = Window & { showDirectoryPicker?: (o?: { mode?: 'read'; id?: string }) => Promise<FileSystemDirectoryHandle> }

export const canPickFolder = (): boolean => typeof (window as PickerWindow).showDirectoryPicker === 'function'

const skipDir = (name: string) => name.startsWith('.') || name === 'exports'
/** Our own logs of renames and turns are JSON too, but no table of specimens. */
const OWN_LOG = /^(?:rename|rotation)_manifest\.json$/i
const wanted = (name: string) => !name.startsWith('.') && !OWN_LOG.test(name) && (IMAGE.test(name) || HEIC.test(name) || isRawName(name) || TABLE.test(name))
export const isTableName = (name: string): boolean => TABLE.test(name)

async function walkHandle(dir: FileSystemDirectoryHandle, prefix: string, out: SourceFile[]): Promise<void> {
  const entries = (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()
  for await (const h of entries) {
    if (h.kind === 'directory') {
      if (!skipDir(h.name)) await walkHandle(h as FileSystemDirectoryHandle, `${prefix}${h.name}/`, out)
    } else if (wanted(h.name)) out.push({ file: await (h as FileSystemFileHandle).getFile(), relativePath: prefix + h.name })
  }
}

export async function readFolder(handle: FileSystemDirectoryHandle): Promise<OpenedFolder> {
  const files: SourceFile[] = []
  await walkHandle(handle, '', files)
  return { name: handle.name, handle, files }
}

/** Null when the person closes the picker. */
export async function pickFolder(): Promise<OpenedFolder | null> {
  try {
    return await readFolder(await (window as PickerWindow).showDirectoryPicker!({ mode: 'read', id: 'curate' }))
  } catch (err) {
    if ((err as DOMException)?.name === 'AbortError') return null
    throw err
  }
}

/** Reopens a saved folder. Must run inside a click, because the browser may ask for permission again. */
export async function reopenFolder(handle: FileSystemDirectoryHandle): Promise<OpenedFolder | null> {
  return (await allowed(handle, 'read')) ? readFolder(handle) : null
}

async function allowed(handle: FileSystemDirectoryHandle, mode: AccessMode): Promise<boolean> {
  const h = handle as PermissionHandle
  if (((await h.queryPermission?.({ mode })) ?? 'granted') === 'granted') return true
  return (await h.requestPermission?.({ mode })) === 'granted'
}

/** Folders open for reading only. Asked from the click on Rename or Rotate, never before. False when the person says no. */
export const allowChanges = (handle: FileSystemDirectoryHandle): Promise<boolean> => allowed(handle, 'readwrite').catch(() => false)

/** From `<input webkitdirectory>` or a plain file input. Paths are kept relative to the chosen folder. */
export function filesFromInput(list: Iterable<File>): OpenedFolder {
  let name = ''
  const files: SourceFile[] = []
  for (const file of list) {
    const parts = (file.webkitRelativePath || file.name).split('/')
    if (parts.length > 1) {
      const root = parts.shift()!
      name ||= root
    }
    if (wanted(file.name) && !parts.slice(0, -1).some(skipDir)) files.push({ file, relativePath: parts.join('/') })
  }
  return { name, handle: null, files }
}

async function walkEntry(entry: FileSystemEntry, prefix: string, out: SourceFile[]): Promise<void> {
  if (entry.isFile) {
    if (!wanted(entry.name)) return
    const file = await new Promise<File>((ok, no) => (entry as FileSystemFileEntry).file(ok, no))
    out.push({ file, relativePath: prefix + entry.name })
    return
  }
  if (skipDir(entry.name)) return
  const reader = (entry as FileSystemDirectoryEntry).createReader()
  for (;;) {
    // Browsers hand over at most 100 entries per call.
    const batch = await new Promise<FileSystemEntry[]>((ok, no) => reader.readEntries(ok, no))
    if (!batch.length) return
    for (const e of batch) await walkEntry(e, `${prefix}${entry.name}/`, out)
  }
}

export async function filesFromDrop(data: DataTransfer): Promise<OpenedFolder> {
  // Everything must be taken from the event before the first await, which empties it.
  const items = [...data.items].filter((i) => i.kind === 'file')
  const handles = items.map((i) => (i as DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileSystemHandle | null> }).getAsFileSystemHandle?.())
  const entries = items.map((i) => i.webkitGetAsEntry?.() ?? null)
  const loose = [...data.files]
  if (items.length === 1) {
    const h = await handles[0]?.catch(() => null)
    if (h?.kind === 'directory') return readFolder(h as FileSystemDirectoryHandle)
  }
  if (!entries.some(Boolean)) return filesFromInput(loose)
  const files: SourceFile[] = []
  for (const e of entries) if (e) await walkEntry(e, '', files)
  const root = entries.length === 1 && entries[0]!.isDirectory ? entries[0]!.name : ''
  if (root) for (const f of files) f.relativePath = f.relativePath.slice(root.length + 1)
  return { name: root, handle: null, files }
}

const stem = (path: string) => path.replace(/\.[^./]+$/, '').toLowerCase()

/** One record per shot: a RAW with a JPEG of the same name in the same folder rides along with the JPEG. */
export function buildRecords(files: readonly SourceFile[]): SpecimenRecord[] {
  const photos = files.filter((f) => !isTableName(f.file.name))
  const jpegs = new Set(photos.filter((f) => /\.jpe?g$/i.test(f.file.name)).map((f) => stem(f.relativePath)))
  const companions = new Map<string, string[]>()
  const shown = photos.filter((f) => {
    const key = stem(f.relativePath)
    if (!isRawName(f.file.name) || !jpegs.has(key)) return true
    companions.set(key, [...(companions.get(key) ?? []), f.relativePath])
    return false
  })
  const claimed = new Set<string>()
  return shown
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true }))
    .map((f) => {
      const key = stem(f.relativePath)
      const mine = /\.jpe?g$/i.test(f.file.name) && !claimed.has(key) ? companions.get(key) ?? [] : []
      if (mine.length) claimed.add(key)
      return newRecord(f, isRawName(f.file.name) ? 'raw' : HEIC.test(f.file.name) ? 'heic' : 'image', mine)
    })
}

export interface Reconciled {
  matched: Map<string, File>
  /** Where each connected photo is in the folder now. */
  places: Map<string, string>
  missing: SpecimenRecord[]
  added: SourceFile[]
}
/**
 * Connects saved records to files chosen again: by path, size and date, then by a unique name with the same size and
 * date in another folder, then by path alone, and last by a unique name and size. A file with another size or date may
 * have another content, which the caller checks.
 */
export function reconcile(records: readonly SpecimenRecord[], files: readonly SourceFile[]): Reconciled {
  const [matched, places] = [new Map<string, File>(), new Map<string, string>()]
  const left = new Map(files.filter((f) => !isTableName(f.file.name)).map((f) => [f.relativePath, f]))
  const take = (r: SpecimenRecord, f: SourceFile | null | undefined): boolean => {
    if (!f || !left.delete(f.relativePath)) return false
    matched.set(r.id, f.file)
    places.set(r.id, f.relativePath)
    return true
  }
  const sameFile = (r: SpecimenRecord, f: SourceFile) => f.file.size === r.size && f.file.lastModified === r.lastModified
  let waiting = records.filter((r) => {
    const f = left.get(currentPath(r))
    return !(f && sameFile(r, f) && take(r, f))
  })
  const byName = new Map<string, SourceFile[]>()
  for (const f of left.values()) byName.set(f.file.name, [...(byName.get(f.file.name) ?? []), f])
  const onlyOne = (r: SpecimenRecord, fits: (f: SourceFile) => boolean) => {
    const hits = byName.get(r.fileName)?.filter((f) => left.has(f.relativePath) && fits(f)) ?? []
    return hits.length === 1 ? hits[0] : null
  }
  waiting = waiting.filter((r) => !take(r, onlyOne(r, (f) => sameFile(r, f))))
  waiting = waiting.filter((r) => !take(r, left.get(currentPath(r))))
  const missing = waiting.filter((r) => !take(r, onlyOne(r, (f) => f.file.size === r.size)))
  const taken = new Set(records.flatMap((r) => r.companions))
  return { matched, places, missing, added: [...left.values()].filter((f) => !taken.has(f.relativePath)) }
}
