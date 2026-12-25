/**
 * The only code that changes files in a chosen folder: renaming and lossless rotation.
 * Every batch is written to a manifest in the folder before the first change. After a crash the folder itself
 * decides what happened. The progress kept in the manifest is only a hint.
 */
import { readOrientationSlot, turnOrientation, writeOrientation } from './orientation'
import { fold, planRenames, splitPath, type PlannedOp, type RenameOp, type RenamePlan } from './renamePlan'

export const RENAME_MANIFEST = 'rename_manifest.json'
export const ROTATION_MANIFEST = 'rotation_manifest.json'

export interface RenameItem extends PlannedOp {
  size: number
  lastModified: number
  /** Known once a copy was needed, or when two files of the batch share size and date. From then on it identifies the file. */
  copySha256?: string
}
/** One file followed through all finished renames. */
interface FileLine {
  original: string
  now: string
  role: RenameOp['role']
  size: number
  /** Records it was renamed as, the latest last. */
  recordIds: string[]
}
export type BatchStatus = 'in_progress' | 'completed' | 'rolled_back' | 'abandoned'
export interface RenameBatch {
  batchId: string
  kind: 'rename' | 'undo'
  status: BatchStatus
  createdAt: string
  /** Hint for people reading the file. Recovery looks at the folder. */
  completedOps: number
  items: RenameItem[]
}
interface RenameManifest { schema: 'curate-rename/1'; batches: RenameBatch[] }

export interface RotationEntry {
  recordId: string
  /** Name before any rename, so an undo finds the file under whatever name it has now. */
  originalName: string
  currentName: string
  before: number
  after: number
  status: 'planned' | 'done' | 'undone'
  at: string
}
interface RotationManifest { schema: 'curate-rotation/1'; entries: RotationEntry[] }

/** Second copy of a manifest, kept in the browser. Read only when the one in the folder is missing or damaged. */
export interface Mirror {
  load(name: string): Promise<string | null>
  save(name: string, text: string): Promise<void>
}

type Dir = FileSystemDirectoryHandle
type MovableHandle = FileSystemFileHandle & { move?: (name: string) => Promise<void> }

export async function sha256(blob: Blob): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')
}

async function dirAt(root: Dir, dir: string, create = false): Promise<Dir> {
  let d = root
  for (const part of dir.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, { create })
  return d
}

/** Exact names, because asking Windows for "A.jpg" also finds "a.jpg". */
async function namesIn(dir: Dir): Promise<Map<string, FileSystemFileHandle>> {
  const out = new Map<string, FileSystemFileHandle>()
  for await (const h of (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
    if (h.kind === 'file') out.set(h.name, h as FileSystemFileHandle)
  }
  return out
}

export type ItemState = 'not_started' | 'moved_to_tmp' | 'copied_both_exist' | 'completed' | 'ambiguous_conflict'
type Place = 'src' | 'tmp' | 'dst'
export interface ItemCheck {
  item: RenameItem
  state: ItemState
  /** Where the file is now. After an interrupted copy, both places. */
  at: Place[]
  /** An empty file left by a copy that never got its content. */
  leftover: string[]
}

async function checkItems(root: Dir, items: readonly RenameItem[]): Promise<ItemCheck[]> {
  const folders = new Map<string, Map<string, FileSystemFileHandle>>()
  const files = new Map<string, File | null>()
  const hashes = new Map<string, string>()
  const fileAt = async (path: string): Promise<File | null> => {
    if (files.has(path)) return files.get(path)!
    const { dir, name } = splitPath(path)
    if (!folders.has(dir)) folders.set(dir, await dirAt(root, dir).then(namesIn, () => new Map()))
    const h = folders.get(dir)!.get(name)
    const f = h ? await h.getFile() : null
    files.set(path, f)
    return f
  }
  const isItem = async (item: RenameItem, path: string): Promise<boolean> => {
    const f = await fileAt(path)
    if (!f || f.size !== item.size) return false
    if (!item.copySha256) return f.lastModified === item.lastModified
    if (!hashes.has(path)) hashes.set(path, await sha256(f))
    return hashes.get(path) === item.copySha256
  }
  const owners = new Map<string, RenameItem[]>()
  for (const i of items) for (const p of new Set([i.src, i.tmp, i.dst])) if (p) owners.set(p, [...(owners.get(p) ?? []), i])
  /** Files of the batch, other than `item`, that the file at this path could be. */
  const rivals = async (item: RenameItem, path: string): Promise<boolean> => {
    for (const other of owners.get(path) ?? []) if (other !== item && (await isItem(other, path))) return true
    return false
  }

  const out: ItemCheck[] = []
  for (const item of items) {
    const at: Place[] = []
    const leftover: string[] = []
    let unclear = false
    for (const place of ['src', 'tmp', 'dst'] as const) {
      const path = item[place]
      if (!path) continue
      const f = await fileAt(path)
      if (!f) continue
      const shared = await rivals(item, path)
      if (await isItem(item, path)) {
        at.push(place)
        // One file cannot be two photos. Equal copies in a swap look like a finished copy, and deleting one loses a photo.
        unclear ||= shared
      } else if (shared) continue // In a swap this name may hold another file of the same batch.
      else if (item.copySha256 && f.size === 0 && item.size > 0) leftover.push(path)
      else unclear = true
    }
    const state: ItemState = unclear || !at.length || at.length > 2 ? 'ambiguous_conflict'
      : at.length === 2 ? (item.copySha256 ? 'copied_both_exist' : 'ambiguous_conflict')
      : at[0] === 'dst' ? 'completed' : at[0] === 'tmp' ? 'moved_to_tmp' : 'not_started'
    out.push({ item, state, at, leftover })
  }
  return out
}

export interface Recovery {
  batch: RenameBatch
  checks: ItemCheck[]
  /** Names that need a person. While there is one, nothing is touched. */
  conflicts: string[]
}
export interface MutationResult { done: number; failed: { name: string; error: string }[] }
const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function createFileMutations(root: Dir, mirror?: Mirror, now: () => string = () => new Date().toISOString()) {
  let last: Promise<unknown> = Promise.resolve()
  /** One change at a time, across tabs too. */
  function exclusive<T>(job: () => Promise<T>): Promise<T> {
    const locked = () => (typeof navigator !== 'undefined' && navigator.locks
      ? navigator.locks.request('lepidoptera-id-curate-files', job) as Promise<T> : job())
    const run = last.then(locked, locked)
    last = run.catch(() => {})
    return run
  }

  async function readManifest<T extends { schema: string }>(name: string, empty: T): Promise<T> {
    const ok = (text: string | null | undefined): T | null => {
      try {
        const doc = JSON.parse(text ?? '') as T
        return doc?.schema === empty.schema ? doc : null
      } catch { return null }
    }
    const inFolder = (await namesIn(root)).get(name)
    const doc = ok(await inFolder?.getFile().then((f) => f.text()).catch(() => null)) ?? ok(await mirror?.load(name).catch(() => null))
    if (!doc && inFolder && (await inFolder.getFile()).size > 0) throw new Error(`${name} is damaged`)
    return doc ?? empty
  }
  async function writeManifest(name: string, doc: RenameManifest | RotationManifest): Promise<void> {
    const text = JSON.stringify(doc, null, 1)
    await mirror?.save(name, text).catch(() => {})
    const out = await (await root.getFileHandle(name, { create: true })).createWritable()
    await out.write(text)
    await out.close()
  }
  const renames = () => readManifest<RenameManifest>(RENAME_MANIFEST, { schema: 'curate-rename/1', batches: [] })
  const rotations = () => readManifest<RotationManifest>(ROTATION_MANIFEST, { schema: 'curate-rotation/1', entries: [] })

  /** Never overwrites. The copy is checked byte for byte before the source goes away. */
  async function moveFile(item: RenameItem, from: string, to: string, journal: () => Promise<void>): Promise<void> {
    const a = splitPath(from)
    const b = splitPath(to)
    const dir = await dirAt(root, a.dir)
    const names = await namesIn(dir)
    const source = names.get(a.name) as MovableHandle | undefined
    if (!source) throw new Error(`Missing: ${from}`)
    if ([...names.keys()].some((n) => fold(n) === fold(b.name) && n !== a.name)) throw new Error(`Name already taken: ${to}`)
    if (typeof source.move === 'function') {
      try { await source.move(b.name) } catch { /* checked below */ }
      const after = await namesIn(dir)
      if (after.has(b.name) && !after.has(a.name)) return
      if (after.has(b.name) || !after.has(a.name)) throw new Error(`Unclear result: ${from}`)
    }
    const file = await (await dir.getFileHandle(a.name)).getFile()
    const hash = await sha256(file)
    if (item.copySha256 && item.copySha256 !== hash) throw new Error(`Changed since the plan: ${from}`)
    item.copySha256 = hash
    await journal()
    const target = await dir.getFileHandle(b.name, { create: true })
    const out = await target.createWritable()
    await out.write(file)
    await out.close()
    const copy = await target.getFile()
    if (copy.size !== file.size || (await sha256(copy)) !== hash) throw new Error(`Copy could not be verified: ${to}`)
    await dir.removeEntry(a.name)
  }

  /** Takes every file of a checked batch to its new name, or back to its old one. */
  async function settle(doc: RenameManifest, batch: RenameBatch, checks: ItemCheck[], goal: 'dst' | 'src', onStep?: (done: number, total: number) => void): Promise<MutationResult> {
    const journal = () => writeManifest(RENAME_MANIFEST, doc)
    const start = goal === 'dst' ? 'src' : 'dst'
    const place = new Map<RenameItem, Place>()
    for (const { item, at, leftover } of checks) {
      for (const path of leftover) await (await dirAt(root, splitPath(path).dir)).removeEntry(splitPath(path).name)
      // Both copies are proven equal. Keep the one nearer to the goal.
      const keep = at.length === 1 ? at[0] : at.includes(goal) ? goal : 'tmp'
      for (const p of at) if (p !== keep) await (await dirAt(root, splitPath(item[p]!).dir)).removeEntry(splitPath(item[p]!).name)
      place.set(item, keep)
    }
    const failed: MutationResult['failed'] = []
    const lost = new Set<string>()
    let done = 0
    const go = async (item: RenameItem, to: Place) => {
      const from = place.get(item)!
      if (from === to || lost.has(item.recordId)) return
      try {
        await moveFile(item, item[from]!, item[to]!, journal)
        place.set(item, to)
      } catch (err) {
        lost.add(item.recordId)
        failed.push({ name: item[from]!, error: message(err) })
      }
    }
    for (const i of batch.items) if (i.tmp && place.get(i) === start) await go(i, 'tmp')
    // Files without a temporary name first: they free the names the others wait for on the way back.
    for (const i of [...batch.items.filter((x) => !x.tmp), ...batch.items.filter((x) => x.tmp)]) {
      await go(i, goal)
      if (place.get(i) === goal) done++
      batch.completedOps = done
      onStep?.(done, batch.items.length)
      if (done % 50 === 0) await journal()
    }
    if (!failed.length) batch.status = goal === 'dst' ? 'completed' : 'rolled_back'
    await journal()
    return { done, failed }
  }

  async function runBatch(ops: PlannedOp[], kind: RenameBatch['kind'], batchId: string, onStep?: (done: number, total: number) => void): Promise<MutationResult> {
    const doc = await renames()
    if (doc.batches.some((b) => b.status === 'in_progress')) throw new Error('An earlier rename is unfinished')
    const items: RenameItem[] = []
    const twins = new Map<string, RenameItem[]>()
    for (const op of ops) {
      const { dir, name } = splitPath(op.src)
      const f = await (await (await dirAt(root, dir)).getFileHandle(name)).getFile()
      const item: RenameItem = { ...op, size: f.size, lastModified: f.lastModified }
      items.push(item)
      const k = `${f.size}/${f.lastModified}`
      twins.set(k, [...(twins.get(k) ?? []), item])
    }
    // Uncompressed RAW files often share size and time. Only their content tells them apart.
    for (const group of twins.values()) if (group.length > 1) {
      for (const i of group) i.copySha256 = await sha256(await (await (await dirAt(root, splitPath(i.src).dir)).getFileHandle(splitPath(i.src).name)).getFile())
    }
    const batch: RenameBatch = { batchId, kind, status: 'in_progress', createdAt: now(), completedOps: 0, items }
    doc.batches.push(batch)
    await writeManifest(RENAME_MANIFEST, doc)
    return settle(doc, batch, items.map((item) => ({ item, state: 'not_started', at: ['src'], leftover: [] })), 'dst', onStep)
  }

  async function paths(folders: Iterable<string>): Promise<string[]> {
    const out: string[] = []
    for (const dir of new Set(folders)) for (const n of (await dirAt(root, dir).then(namesIn, () => new Map<string, never>())).keys()) out.push(dir + n)
    return out
  }
  const plan = async (ops: readonly RenameOp[], batchId: string): Promise<RenamePlan> =>
    planRenames(ops, await paths(ops.map((o) => splitPath(o.src).dir)), batchId)

  /** Every renamed file over all finished batches. A name given up by one file can belong to a later one, so the list goes by file. */
  function lineage(doc: RenameManifest): FileLine[] {
    const lines: FileLine[] = []
    for (const b of doc.batches) {
      if (b.status !== 'completed') continue
      const here = new Map(lines.map((x) => [x.now, x]))
      const moved = b.items.map((item) => {
        const line = here.get(item.src)
        // The same name with another record and another size is a new file put in the place of the old one.
        return line && (line.recordIds.includes(item.recordId) || line.size === item.size) ? { line, item } : { line: null, item }
      })
      for (const { line, item } of moved) {
        if (!line) { lines.push({ original: item.src, now: item.dst, role: item.role, size: item.size, recordIds: [item.recordId] }); continue }
        line.now = item.dst
        line.size = item.size
        line.recordIds = [...line.recordIds.filter((x) => x !== item.recordId), item.recordId]
      }
    }
    return lines
  }
  const moved = (lines: readonly FileLine[]) => lines.filter((x) => x.original !== x.now)
  /** Where a file that had `path` at a given moment is now. */
  function since(doc: RenameManifest, path: string, at: string): string {
    let now = path
    for (const b of doc.batches) if (b.status === 'completed' && b.createdAt >= at) now = b.items.find((i) => i.src === now)?.dst ?? now
    return now
  }
  const newId = () => now().replace(/\D/g, '').slice(0, 17)

  return {
    plan,
    rename: (ops: PlannedOp[], onStep?: (done: number, total: number) => void) => exclusive(() => runBatch(ops, 'rename', newId(), onStep)),

    /** Null when no batch was interrupted. */
    async recovery(): Promise<Recovery | null> {
      const batch = (await renames()).batches.find((b) => b.status === 'in_progress')
      if (!batch) return null
      const checks = await checkItems(root, batch.items)
      const conflicts = checks.filter((c) => c.state === 'ambiguous_conflict').map((c) => c.item.src)
      return { batch, checks, conflicts }
    },
    recover: (how: 'finish' | 'rollback', onStep?: (done: number, total: number) => void) => exclusive(async (): Promise<MutationResult> => {
      const doc = await renames()
      const batch = doc.batches.find((b) => b.status === 'in_progress')
      if (!batch) return { done: 0, failed: [] }
      const checks = await checkItems(root, batch.items)
      const bad = checks.filter((c) => c.state === 'ambiguous_conflict')
      if (bad.length) return { done: 0, failed: bad.map((c) => ({ name: c.item.src, error: 'conflict' })) }
      return settle(doc, batch, checks, how === 'finish' ? 'dst' : 'src', onStep)
    }),
    /** Closes an interrupted batch and leaves every file as it is. */
    abandon: () => exclusive(async () => {
      const doc = await renames()
      for (const b of doc.batches) if (b.status === 'in_progress') b.status = 'abandoned'
      await writeManifest(RENAME_MANIFEST, doc)
    }),

    /** Gives every renamed file its first name back, as a new batch with the same protection. */
    undoRenames: (onStep?: (done: number, total: number) => void) => exclusive(async (): Promise<MutationResult & { moves: RenameOp[] }> => {
      const doc = await renames()
      const id = newId()
      // Two files that had the same first name at different times cannot both get it back. The plan refuses both and names them.
      const ops = moved(lineage(doc)).map((x): RenameOp => ({ recordId: x.recordIds.at(-1)!, role: x.role, src: x.now, dst: x.original }))
      const { ops: safe, refused } = await plan(ops, id)
      const r = safe.length ? await runBatch(safe, 'undo', id, onStep) : { done: 0, failed: [] }
      return { done: r.done, failed: [...r.failed, ...refused.map((x) => ({ name: x.op.src, error: x.reason }))], moves: safe }
    }),
    renamedCount: async () => moved(lineage(await renames())).length,

    /**
     * Turns photos by changing their Orientation tag, with their RAW files. `untagged` lists files that have no such tag.
     * They are left alone, and their rotation belongs in an export.
     */
    rotate: (jobs: readonly { recordId: string; path: string; companions: string[]; clockwise: number }[], onStep?: (done: number, total: number) => void) =>
      exclusive(async () => {
        const doc = await rotations()
        const first = new Map(lineage(await renames()).map((x) => [x.now, x.original]))
        const handleOf = async (path: string) => (await dirAt(root, splitPath(path).dir)).getFileHandle(splitPath(path).name)
        const rotated: string[] = []
        const untagged: string[] = []
        const failed: MutationResult['failed'] = []
        const planned: { job: (typeof jobs)[number]; handle: FileSystemFileHandle; entry: RotationEntry }[] = []
        for (const job of jobs) {
          for (const path of [job.path, ...job.companions]) {
            try {
              const handle = await handleOf(path)
              const slot = await readOrientationSlot(await handle.getFile())
              if (!slot) {
                if (path === job.path) { untagged.push(job.recordId); break }
                continue
              }
              planned.push({ job, handle, entry: { recordId: job.recordId, originalName: first.get(path) ?? path, currentName: path,
                before: slot.value, after: turnOrientation(slot.value, job.clockwise), status: 'planned', at: now() } })
            } catch (err) { failed.push({ name: path, error: message(err) }) }
          }
        }
        if (planned.length) {
          doc.entries.push(...planned.map((p) => p.entry))
          await writeManifest(ROTATION_MANIFEST, doc)
        }
        for (const [i, { job, handle, entry }] of planned.entries()) {
          try {
            await writeOrientation(handle, entry.after)
            entry.status = 'done'
            if (entry.currentName === job.path) rotated.push(job.recordId)
          } catch (err) { failed.push({ name: entry.currentName, error: message(err) }) }
          onStep?.(i + 1, planned.length)
        }
        if (planned.length) await writeManifest(ROTATION_MANIFEST, doc)
        return { rotated, untagged, failed }
      }),

    /** Restores the first Orientation of every turned file, under whatever name the file has now. */
    undoRotations: () => exclusive(async (): Promise<MutationResult & { recordIds: string[] }> => {
      const doc = await rotations()
      const names = await renames()
      const failed: MutationResult['failed'] = []
      const recordIds = new Set<string>()
      const stuck = new Set<string>()
      let done = 0
      for (const e of [...doc.entries].reverse()) {
        if (e.status === 'undone') continue
        const path = since(names, e.currentName, e.at)
        if (stuck.has(path)) continue
        try {
          const handle = await (await dirAt(root, splitPath(path).dir)).getFileHandle(splitPath(path).name)
          const slot = await readOrientationSlot(await handle.getFile())
          if (slot?.value === e.after) await writeOrientation(handle, e.before)
          else if (slot?.value !== e.before) throw new Error('Orientation changed by another program')
          e.status = 'undone'
          recordIds.add(e.recordId)
          done++
        } catch (err) {
          stuck.add(path)
          failed.push({ name: path, error: message(err) })
        }
      }
      if (done) await writeManifest(ROTATION_MANIFEST, doc)
      return { done, failed, recordIds: [...recordIds] }
    }),
    rotatedCount: async () => {
      const names = await renames()
      return new Set((await rotations()).entries.filter((e) => e.status !== 'undone').map((e) => since(names, e.currentName, e.at))).size
    },

    /** All renames of the folder, oldest first. A new one never starts before the last one was settled. */
    batches: async () => (await renames()).batches,

    /** Derived images only ever go below `exports/`. */
    writeExport: (path: string, blob: Blob) => exclusive(async () => {
      const { dir, name } = splitPath(`exports/${path}`)
      if (dir.split('/').some((p) => p === '..' || p === '.')) throw new Error(`Bad export path: ${path}`)
      const out = await (await (await dirAt(root, dir, true)).getFileHandle(name, { create: true })).createWritable()
      await out.write(blob)
      await out.close()
    }),
  }
}
export type FileMutations = ReturnType<typeof createFileMutations>
