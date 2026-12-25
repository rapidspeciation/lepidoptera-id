/** A folder on a pretend disk: every write gets a new date, a move keeps it. */
import { RENAME_MANIFEST, type RenameBatch } from '../../../src/curate/io/fileMutations'
import { splitPath } from '../../../src/curate/io/renamePlan'

export class Crash extends Error {}
export class FakeDisk {
  files = new Map<string, { data: Uint8Array; lastModified: number }>()
  clock = 1_000_000
  canMove = true
  /** Throws before or after the nth matching action, as if the tab was closed there. */
  trap: ((action: string, path: string, when: 'before' | 'after') => boolean) | null = null
  dead = false
  put(path: string, data: string | Uint8Array, lastModified = (this.clock += 1000)) {
    this.files.set(path, { data: typeof data === 'string' ? new TextEncoder().encode(data) : data, lastModified })
  }
  text = (path: string) => new TextDecoder().decode(this.files.get(path)?.data)
  photos = () => Object.fromEntries([...this.files.keys()].filter((p) => !p.endsWith('_manifest.json')).sort().map((p) => [p, this.text(p)]))
  private act(action: string, path: string, run: () => void) {
    if (this.dead) throw new Crash()
    if (this.trap?.(action, path, 'before')) { this.dead = true; throw new Crash() }
    run()
    if (this.trap?.(action, path, 'after')) { this.dead = true; throw new Crash() }
  }
  fileHandle(path: string): FileSystemFileHandle {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const disk = this
    const { dir, name } = splitPath(path)
    return {
      kind: 'file', name,
      async getFile() {
        const f = disk.files.get(path)
        if (!f) throw new DOMException(path, 'NotFoundError')
        return new File([f.data as BlobPart], name, { lastModified: f.lastModified })
      },
      async createWritable(o?: { keepExistingData?: boolean }) {
        if (disk.dead) throw new Crash()
        let data = o?.keepExistingData ? disk.files.get(path)!.data.slice() : new Uint8Array()
        return {
          async write(x: unknown) {
            const patch = x as { type?: string; position: number; data: Uint8Array }
            if (patch.type === 'write') data.set(patch.data, patch.position)
            else data = typeof x === 'string' ? new TextEncoder().encode(x) : new Uint8Array(await (x as Blob).arrayBuffer())
          },
          async close() { disk.act('write', path, () => disk.put(path, data)) },
          async abort() {},
        }
      },
      ...(this.canMove ? {
        async move(to: string) {
          disk.act('move', path, () => { disk.files.set(dir + to, disk.files.get(path)!); disk.files.delete(path) })
        },
      } : {}),
    } as unknown as FileSystemFileHandle
  }
  dirHandle(prefix = ''): FileSystemDirectoryHandle {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const disk = this
    return {
      kind: 'directory', name: prefix || 'folder',
      async *values() {
        for (const p of [...disk.files.keys()]) if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) yield disk.fileHandle(p)
      },
      async getDirectoryHandle(name: string) { return disk.dirHandle(`${prefix}${name}/`) },
      async getFileHandle(name: string, o?: { create?: boolean }) {
        if (!disk.files.has(prefix + name)) {
          if (!o?.create) throw new DOMException(name, 'NotFoundError')
          if (disk.dead) throw new Crash()
          disk.put(prefix + name, '')
        }
        return disk.fileHandle(prefix + name)
      },
      async removeEntry(name: string) { disk.act('remove', prefix + name, () => disk.files.delete(prefix + name)) },
    } as unknown as FileSystemDirectoryHandle
  }
  reboot() { this.dead = false; this.trap = null }
  batch = () => (JSON.parse(this.text(RENAME_MANIFEST)) as { batches: RenameBatch[] }).batches.at(-1)!
}
