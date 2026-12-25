// @vitest-environment node
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { readFolder, reconcile } from '../../src/curate/io/folderAccess'
import { turnBox, turnImage } from '../../src/curate/pipeline/image'
import { createCurateScheduler } from '../../src/curate/pipeline/curateScheduler'
import { decideWings, planTurns, type TurnInput, type WingReading } from '../../src/curate/pipeline/wingAttributes'
import { createCurateDb, memoryBackend } from '../../src/curate/store/curateDb'
import { createCurateStore } from '../../src/curate/store/curateStore'
import { curateBusy } from '../../src/lib/appState'
import { createFileMutations, RENAME_MANIFEST, ROTATION_MANIFEST } from '../../src/curate/io/fileMutations'
import { readOrientationSlot, turnOrientation, writeOrientation } from '../../src/curate/io/orientation'
import { buildRenameRows, opsOf, partsOf, planRenames, renderTemplate, safeName, splitPath, type NameParts, type RenameOp } from '../../src/curate/io/renamePlan'
import { blobEntry, buildZip, crc32, planZipParts, zipParts, ZIP_PART_BYTES } from '../../src/curate/io/storeZip'
import { CURATE_FILES, CURATE_PACK_FILES } from '../../src/curate/pipeline/curateCatalog'
import { createCuratePackManager, CURATE_PACK_IDS, DEFAULT_PACK_BASE, normalizeBase } from '../../src/curate/pipeline/curatePacks'
import { decideMuseumSex, encodeTaxon, museumSex, verifiedSpecies, type MuseumSexInput, type MuseumSexTables } from '../../src/curate/pipeline/museumSex'
import { filesForModelPack, ORT_WASM_FILES, PUBLIC_FILES, rolesHeldByOthers } from '../../src/lib/inference/publicModels'
import { newRecord, type CurateSession } from '../../src/curate/types'
import { FakeDisk } from './support/fakeDisk'

const op = (src: string, dst: string, recordId = src): RenameOp => ({ recordId, role: 'photo', src, dst })
async function renameOn(disk: FakeDisk, ops: RenameOp[]) {
  const m = createFileMutations(disk.dirHandle())
  const plan = await m.plan(ops, 'b')
  expect(plan.refused).toEqual([])
  return m.rename(plan.ops)
}

// ---- names ----

const parts = (p: Partial<NameParts>): NameParts => ({ specimen_id: '', side: '', species: '', genus: '', sex: '', locality: '', date: '', original: '', ...p })

describe('rename plan', () => {
  it('fills templates, drops empty fields and makes names safe', () => {
    const t = '{specimen_id}_{side}_{species}_{sex}'
    expect(renderTemplate(t, parts({ specimen_id: 'SPEC-0001', side: 'dorsal', species: 'Morpho helenor', sex: 'male' }))).toBe('SPEC-0001_dorsal_Morpho-helenor_male')
    expect(renderTemplate(t, parts({ specimen_id: 'SPEC-0001', species: 'Morpho helenor' }))).toBe('SPEC-0001_Morpho-helenor')
    expect(renderTemplate(t, parts({}))).toBe('')
    expect(safeName('a/b\\c:d*?"<>|e. ')).toBe('a-b-c-d-e')
    expect(safeName('CON')).toBe('CON_')
    expect(safeName('../../etc')).toBe('etc')
  })

  it('numbers equal names without colliding with a name that already looks numbered, and keeps RAW files with their photo', () => {
    const rec = (id: string, companions: string[] = []) => newRecord({ file: new File(['x'], splitPath(id).name), relativePath: id }, 'image', companions)
    const names: Record<string, string> = { 'd/1.jpg': 'A', 'd/2.JPG': 'a', 'd/3.jpg': 'A_2', 'e/4.jpg': 'A' }
    const rows = buildRenameRows([rec('d/1.jpg', ['d/1.CR2']), rec('d/2.JPG'), rec('d/3.jpg'), rec('e/4.jpg')], '{original}', (r) => parts({ original: names[r.id] }))
    expect(rows.map((r) => r.to)).toEqual(['d/A.jpg', 'd/a_2.JPG', 'd/A_2_2.jpg', 'e/A.jpg'])
    expect(opsOf(rows)[1]).toEqual({ recordId: 'd/1.jpg', role: 'companion', src: 'd/1.CR2', dst: 'd/A.CR2' })
  })

  it('refuses taken names in any case, double targets and missing files, with everything that depends on them', () => {
    const r = planRenames([op('a.jpg', 'B.JPG'), op('c.jpg', 'x.jpg'), op('d.jpg', 'X.jpg'), op('gone.jpg', 'y.jpg'), op('e.jpg', 'a.jpg'),
      op('f.jpg', 'g.jpg', 'f'), { recordId: 'f', role: 'companion', src: 'f.raf', dst: 'taken.raf' }],
    ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg', 'f.jpg', 'f.raf', 'Taken.RAF'], 'b')
    expect(r.ops).toEqual([])
    expect(Object.fromEntries(r.refused.map((x) => [x.op.src, x.reason]))).toEqual({
      'a.jpg': 'taken', 'c.jpg': 'duplicate', 'd.jpg': 'duplicate', 'gone.jpg': 'missing', 'e.jpg': 'taken', 'f.jpg': 'taken', 'f.raf': 'taken',
    })
  })

  it('uses temporary names only where a name must be freed first', () => {
    const { ops } = planRenames([op('a', 'b'), op('b', 'c'), op('c', 'a'), op('Case.jpg', 'case.jpg'), op('p', 'q')], ['a', 'b', 'c', 'Case.jpg', 'p'], 'B7')
    expect(ops.map((o) => o.tmp)).toEqual(['a.curate-tmp-B7-0', 'b.curate-tmp-B7-1', 'c.curate-tmp-B7-2', 'Case.jpg.curate-tmp-B7-3', null])
  })
})

// ---- renaming on disk ----

const CYCLE = [op('s/a.jpg', 's/b.jpg'), op('s/b.jpg', 's/c.jpg'), op('s/c.jpg', 's/a.jpg'), op('s/d.jpg', 's/e.jpg')]
function cycleDisk(canMove: boolean) {
  const disk = new FakeDisk()
  disk.canMove = canMove
  for (const n of ['a', 'b', 'c', 'd']) disk.put(`s/${n}.jpg`, `photo ${n}`)
  return disk
}
const BEFORE = { 's/a.jpg': 'photo a', 's/b.jpg': 'photo b', 's/c.jpg': 'photo c', 's/d.jpg': 'photo d' }
const AFTER = { 's/a.jpg': 'photo c', 's/b.jpg': 'photo a', 's/c.jpg': 'photo b', 's/e.jpg': 'photo d' }

describe('renaming files', () => {
  it.each([true, false])('renames a cycle and undoes it (browser can move files: %s)', async (canMove) => {
    const disk = cycleDisk(canMove)
    expect(await renameOn(disk, CYCLE)).toEqual({ done: 4, failed: [] })
    expect(disk.photos()).toEqual(AFTER)
    expect(disk.batch().status).toBe('completed')
    const m = createFileMutations(disk.dirHandle())
    expect(await m.renamedCount()).toBe(4)
    expect((await m.undoRenames()).failed).toEqual([])
    expect(disk.photos()).toEqual(BEFORE)
    expect(await m.renamedCount()).toBe(0)
  })

  it('writes the whole plan before the first move', async () => {
    const disk = cycleDisk(true)
    disk.trap = (a, _p, when) => a === 'move' && when === 'before'
    await renameOn(disk, CYCLE).catch(() => {})
    expect(disk.photos()).toEqual(BEFORE)
    expect(disk.batch()).toMatchObject({ status: 'in_progress', items: CYCLE.map(({ src, dst }) => ({ src, dst })) })
  })

  // Every place a move, a copy, a delete or a save can be cut off, then both ways out.
  it.each([true, false])('recovers from a crash at every step (browser can move files: %s)', async (canMove) => {
    const states = new Set<string>()
    let steps = 0
    for (let n = 1; n < 200; n++) {
      let reached = false
      for (const how of ['finish', 'rollback'] as const) {
        const disk = cycleDisk(canMove)
        let seen = 0
        disk.trap = () => ++seen === n
        await renameOn(disk, CYCLE).catch(() => {})
        reached = disk.dead
        disk.reboot()
        if (!disk.files.has(RENAME_MANIFEST) || !disk.text(RENAME_MANIFEST)) { expect(disk.photos()).toEqual(BEFORE); continue }
        const m = createFileMutations(disk.dirHandle())
        const rec = await m.recovery()
        if (!rec) { expect(disk.photos()).toEqual(AFTER); continue }
        for (const c of rec.checks) states.add(c.state)
        expect(rec.conflicts, `step ${n}`).toEqual([])
        expect((await m.recover(how)).failed, `step ${n} ${how}`).toEqual([])
        expect(disk.photos(), `step ${n} ${how}`).toEqual(how === 'finish' ? AFTER : BEFORE)
        expect(await m.recovery()).toBeNull()
      }
      if (!reached) { steps = n; break }
    }
    expect(steps).toBeGreaterThan(canMove ? 15 : 40)
    expect([...states].sort()).toEqual(canMove ? ['completed', 'moved_to_tmp', 'not_started'] : ['completed', 'copied_both_exist', 'moved_to_tmp', 'not_started'])
  })

  it('reports a file changed by someone else and touches nothing', async () => {
    const disk = cycleDisk(true)
    let moves = 0
    disk.trap = (a, _p, when) => a === 'move' && when === 'after' && ++moves === 2
    await renameOn(disk, CYCLE).catch(() => {})
    disk.reboot()
    disk.put('s/d.jpg', 'edited elsewhere')
    const m = createFileMutations(disk.dirHandle())
    const now = disk.photos()
    expect((await m.recovery())!.conflicts).toEqual(['s/d.jpg'])
    expect((await m.recover('finish')).failed).toEqual([{ name: 's/d.jpg', error: 'conflict' }])
    expect(disk.photos()).toEqual(now)
    await m.abandon()
    expect(await m.recovery()).toBeNull()
  })

  it('keeps the original when the copy does not match it', async () => {
    const disk = cycleDisk(false)
    const real = disk.put.bind(disk)
    disk.put = (path, data, date) => real(path, path === 's/e.jpg' && data.length ? 'photo X' : data, date)
    const r = await renameOn(disk, [CYCLE[3]])
    expect(r.failed[0].error).toMatch(/could not be verified/)
    expect(disk.text('s/d.jpg')).toBe('photo d')
  })

  it('tells files of the same size and date apart by content', async () => {
    const disk = new FakeDisk()
    disk.put('1.raf', 'one', 5000)
    disk.put('2.raf', 'two', 5000)
    let moves = 0
    disk.trap = (a, _p, when) => a === 'move' && when === 'after' && ++moves === 3
    await renameOn(disk, [op('1.raf', '2.raf'), op('2.raf', '1.raf')]).catch(() => {})
    disk.reboot()
    const m = createFileMutations(disk.dirHandle())
    expect((await m.recovery())!.conflicts).toEqual([])
    await m.recover('finish')
    expect(disk.photos()).toEqual({ '1.raf': 'two', '2.raf': 'one' })
  })

  it('reads the browser copy of the manifest when the one in the folder is damaged', async () => {
    const disk = cycleDisk(true)
    const kept = new Map<string, string>()
    const mirror = { load: async (n: string) => kept.get(n) ?? null, save: async (n: string, t: string) => { kept.set(n, t) } }
    const m = createFileMutations(disk.dirHandle(), mirror)
    await m.rename((await m.plan(CYCLE, 'b')).ops)
    disk.put(RENAME_MANIFEST, '{"schema":"cur')
    await m.undoRenames()
    expect(disk.photos()).toEqual(BEFORE)
    disk.put(RENAME_MANIFEST, '{"schema":"cur')
    await expect(createFileMutations(disk.dirHandle()).recovery()).rejects.toThrow(/damaged/)
  })
})

// ---- rotation ----

/** IFD0 with a camera name, the orientation and a date, in either byte order. */
function tiff(orientation: number, le = true, ifdAt = 8, total = 200): Uint8Array {
  const b = new Uint8Array(total).fill(7)
  const v = new DataView(b.buffer)
  v.setUint16(0, le ? 0x4949 : 0x4d4d)
  v.setUint16(2, 42, le)
  v.setUint32(4, ifdAt, le)
  v.setUint16(ifdAt, 2, le)
  ;[[0x10f, 2, 4, 0x41414100], [0x112, 3, 1, 0]].forEach(([tag, type, count, value], i) => {
    const e = ifdAt + 2 + 12 * i
    v.setUint16(e, tag, le); v.setUint16(e + 2, type, le); v.setUint32(e + 4, count, le); v.setUint32(e + 8, value, le)
  })
  v.setUint16(ifdAt + 2 + 12 + 8, orientation, le)
  v.setUint32(ifdAt + 26, 0, le)
  return b
}
const join = (...p: (Uint8Array | number[])[]) => Uint8Array.from(p.flatMap((x) => [...x]))
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0))
function jpeg(t: Uint8Array | null): Uint8Array {
  const exif = t ? join([0xff, 0xe1, (t.length + 8) >> 8, (t.length + 8) & 255], ascii('Exif\0\0'), t) : new Uint8Array()
  return join([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2], exif, [0xff, 0xda, 0, 2, 9, 9, 9, 0xff, 0xd9])
}
const box = (type: string, ...body: (Uint8Array | number[])[]) => {
  const b = join(...body)
  const n = b.length + 8
  return join([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255], ascii(type), b)
}
const CANON = [0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48]
const cr3 = (t: Uint8Array) => join(box('ftyp', ascii('crx '), [0, 0, 0, 1]), box('moov', box('uuid', CANON, box('CNCV', [1, 2]), box('CMT1', t))), box('mdat', [5, 5]))

describe('lossless rotation', () => {
  it.each([
    ['JPEG', jpeg(tiff(1))], ['JPEG, big endian', jpeg(tiff(1, false))], ['TIFF-based RAW', tiff(1)],
    ['TIFF with its tags after the pixels', tiff(1, true, 300_000, 300_100)], ['CR3', cr3(tiff(1, false))],
  ])('%s: changes two bytes and gives them back', async (_name, bytes) => {
    const disk = new FakeDisk()
    disk.put('p', bytes.slice())
    const h = disk.fileHandle('p')
    expect(await writeOrientation(h, 6)).toBe(1)
    const now = disk.files.get('p')!.data
    expect(now.length).toBe(bytes.length)
    expect([...now].filter((x, i) => x !== bytes[i])).toEqual([6])
    expect((await readOrientationSlot(await h.getFile()))!.value).toBe(6)
    expect(await writeOrientation(h, 1)).toBe(6)
    expect(disk.files.get('p')!.data.every((x, i) => x === bytes[i])).toBe(true)
  })

  it('turns by quarter circles and keeps mirrored photos mirrored', () => {
    expect([90, 180, 270, 360, -90].map((d) => turnOrientation(1, d))).toEqual([6, 3, 8, 1, 8])
    expect([2, 7, 4, 5].map((o) => turnOrientation(o, 90))).toEqual([7, 4, 5, 2])
    expect(turnOrientation(0, 90)).toBe(6)
  })

  it.each([
    ['stripped JPEG', jpeg(null)], ['PNG', join([0x89], ascii('PNG\r\n\x1a\n'), new Uint8Array(40))],
    ['HEIC', join(box('ftyp', ascii('heic'), [0, 0, 0, 0]), box('meta', new Uint8Array(30)))], ['RAF', join(ascii('FUJIFILMCCD-RAW '), new Uint8Array(100))],
  ])('%s has no tag: never written, only listed for export', async (_name, bytes) => {
    const disk = new FakeDisk()
    disk.put('x', bytes)
    disk.trap = (_a, path) => path === 'x'
    const m = createFileMutations(disk.dirHandle())
    expect(await writeOrientation(disk.fileHandle('x'), 6)).toBeNull()
    expect(await m.rotate([{ recordId: 'r', path: 'x', companions: [], clockwise: 90 }])).toEqual({ rotated: [], untagged: ['r'], failed: [] })
    expect(disk.files.get('x')!.data).toBe(bytes)
    expect(disk.files.has(ROTATION_MANIFEST)).toBe(false)
    await m.writeExport('rotated/x.jpg', new Blob(['turned']))
    expect(disk.text('exports/rotated/x.jpg')).toBe('turned')
    await expect(m.writeExport('../x', new Blob(['no']))).rejects.toThrow()
  })

  it('undoes rotation and rename together, in either order, with the RAW file', async () => {
    for (const order of ['rotations first', 'names first']) {
      const disk = new FakeDisk()
      disk.put('a.jpg', jpeg(tiff(1)))
      disk.put('a.cr3', cr3(tiff(8, false)))
      const m = createFileMutations(disk.dirHandle())
      const job = (path: string, raw: string) => [{ recordId: 'a.jpg', path, companions: [raw], clockwise: 90 }]
      expect((await m.rotate(job('a.jpg', 'a.cr3'))).rotated).toEqual(['a.jpg'])
      await m.rename((await m.plan([op('a.jpg', 'b.jpg', 'a.jpg'), { recordId: 'a.jpg', role: 'companion', src: 'a.cr3', dst: 'b.cr3' }], 'x')).ops)
      await m.rotate(job('b.jpg', 'b.cr3'))
      const value = async (p: string) => (await readOrientationSlot(await disk.fileHandle(p).getFile()))!.value
      expect([await value('b.jpg'), await value('b.cr3')]).toEqual([3, 6])
      expect(await m.rotatedCount()).toBe(2)
      if (order === 'names first') await m.undoRenames()
      expect(await m.undoRotations()).toEqual({ done: 4, failed: [], recordIds: ['a.jpg'] })
      if (order !== 'names first') await m.undoRenames()
      expect([await value('a.jpg'), await value('a.cr3')]).toEqual([1, 8])
      expect(Object.keys(disk.photos())).toEqual(['a.cr3', 'a.jpg'])
    }
  })
})

// ---- ZIP ----

describe('stored ZIP parts', () => {
  it('writes valid headers, checksums and names', async () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926)
    const zip = new Uint8Array(await (await buildZip([blobEntry('exports/niño.txt', new Blob(['hello'])), blobEntry('b.bin', new Blob([new Uint8Array(3)]))])).arrayBuffer())
    const v = new DataView(zip.buffer)
    const end = zip.length - 22
    expect(v.getUint32(end, true)).toBe(0x06054b50)
    expect(v.getUint16(end + 10, true)).toBe(2)
    let at = v.getUint32(end + 16, true)
    expect(at + v.getUint32(end + 12, true)).toBe(end)
    const found: Record<string, string> = {}
    for (let i = 0; i < 2; i++) {
      expect(v.getUint32(at, true)).toBe(0x02014b50)
      const [crc, size, nameLen, local] = [v.getUint32(at + 16, true), v.getUint32(at + 24, true), v.getUint16(at + 28, true), v.getUint32(at + 42, true)]
      expect(v.getUint32(local, true)).toBe(0x04034b50)
      expect([v.getUint16(local + 6, true), v.getUint16(local + 8, true), v.getUint32(local + 14, true)]).toEqual([0x800, 0, crc])
      const body = zip.subarray(local + 30 + nameLen, local + 30 + nameLen + size)
      expect(crc32(body)).toBe(crc)
      found[new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLen))] = new TextDecoder().decode(body)
      at += 46 + nameLen
    }
    expect(found).toEqual({ 'exports/niño.txt': 'hello', 'b.bin': '\0\0\0' })
  })

  it('splits an export of more than 4 GiB into parts under the limit, each with its own list', async () => {
    // Only the sizes are real: 900 photos of 6 MB.
    const big = 6_000_000
    const entries = Array.from({ length: 900 }, (_, i) => ({ path: `p${i}.jpg`, size: big, open: () => ({ size: big }) as Blob }))
    expect(entries.length * big).toBeGreaterThan(4 * 1024 ** 3)
    const size = (c: BlobPart) => (c as Blob).size ?? (c as Uint8Array).byteLength
    const hooks = { crc: async () => 1, assemble: (chunks: BlobPart[]) => ({ size: chunks.reduce((n, c) => n + size(c), 0) }) as Blob }
    const names: string[] = []
    const photos = new Map<number, number>()
    for await (const part of zipParts(entries, (list, { index }) => { photos.set(index, list.length); return [{ path: 'table.csv', size: 900, open: () => ({ size: 900 }) as Blob }] }, undefined, hooks)) {
      expect(part.blob.size).toBeLessThanOrEqual(ZIP_PART_BYTES)
      names.push(part.name)
    }
    expect([...photos.values()].reduce((a, b) => a + b)).toBe(900)
    expect(names.length).toBe(planZipParts(entries).length)
    expect(names.slice(0, 2)).toEqual(['curate_export_part01.zip', 'curate_export_part02.zip'])
    expect(() => planZipParts([{ path: 'x', size: 2 * 1024 ** 3, open: () => new Blob() }])).toThrow()
  })
})

// ---- sex of museum specimens ----

const ITHOMIINI = `Aeria Athesis Athyrtis Brevioleria Callithomia Ceratinia Dircenna Elzunia Episcada Epityches Eutresis Forbestra
  Godyris Greta Haenschia Heterosais Hyalenna Hyalyris Hypoleria Hypomenitis Hyposcada Hypothyris Ithomia Mcclungia
  Mechanitis Megoleria Melinaea Methona Miraleria Napeogenes Oleria Ollantaya Olyras Pachacutia Pagyris Paititia
  Patricia Placidula Pseudoscada Pteronymia Sais Scada Thyridia Tithorea Veladyris Velamysta`.split(/\s+/)
const TABLES: MuseumSexTables = {
  model: {
    aliases: { 'Aphrissa oldname': 'Aphrissa godartiana' },
    hard_abstain_genera: ITHOMIINI,
    genus_vocab: { Aphrissa: 13, Morpho: 2 },
    species_vocab: { 'Morpho helenor': 5 },
    prior: { species: { 'Aphrissa godartiana': 0.3691524315625576, 'Morpho helenor': 1 }, genus: { Morpho: 0.2 }, family: { Pieridae: 0.3 }, global: 0.3945668473872419 },
  },
  eligibility: { true_species: { estimated: { 'Aphrissa godartiana': {}, 'Morpho helenor': {}, 'Mechanitis polymnia': {} } } },
  calibration: { true_species: { a: 0.7448577035450165, b: -0.0981625117220842 }, t_estimated: 0.7 },
}
const sig = (z: number) => 1 / (1 + Math.exp(-z))
const VIEW = new Float32Array(1024).fill(2)

describe('museum sex', () => {
  const never = async () => { throw new Error('must not run') }

  it('needs a species the curator verified: an accepted AI name is not enough', async () => {
    const review = (status: 'pending' | 'accepted_ai' | 'kept_label' | 'manual', verified?: boolean) => ({ review: { status, taxon: 'Aphrissa godartiana', flagged: false, at: null, verified } })
    expect(verifiedSpecies(review('pending'))).toBeNull()
    expect(verifiedSpecies(review('accepted_ai'))).toBeNull()
    expect(verifiedSpecies(review('accepted_ai', true))).toBe('Aphrissa godartiana')
    expect(verifiedSpecies(review('kept_label'))).toBe('Aphrissa godartiana')
    expect(verifiedSpecies(review('manual'))).toBe('Aphrissa godartiana')
    expect(await museumSex(verifiedSpecies(review('accepted_ai')), [VIEW], TABLES, never)).toMatchObject({ tier: 'Abstain', reason: 'unverified' })
  })

  it('never runs for any of the 46 Ithomiini genera, listed as eligible or not', async () => {
    expect(new Set(ITHOMIINI).size).toBe(46)
    for (const g of ITHOMIINI) expect(await museumSex(`${g} polymnia`, [VIEW], TABLES, never)).toMatchObject({ tier: 'Abstain', sex: null, reason: 'ithomiini' })
    expect(await museumSex('Danaus plexippus', [VIEW], TABLES, never)).toMatchObject({ reason: 'ineligible' })
    expect(await museumSex('Morpho helenor', [new Float32Array(384)], TABLES, never)).toMatchObject({ reason: 'noEmbedding' })
  })

  it('gives species outside the vocabulary index 0 and its own prior, through the alias list', async () => {
    let seen: MuseumSexInput | null = null
    const call = await museumSex('Aphrissa oldname', [VIEW, VIEW], TABLES, async (i) => { seen = i; return Float32Array.of(0.99, 0.99) })
    expect([...seen!.species_idx]).toEqual([0n, 0n])
    expect([...seen!.genus_idx]).toEqual([13n, 13n])
    expect(seen!.prior_logit[0]).toBe(Math.fround(Math.log(0.3691524315625576 / (1 - 0.3691524315625576))))
    expect(Math.hypot(...seen!.x.subarray(0, 1024))).toBeCloseTo(1, 5)
    expect(call).toMatchObject({ tier: 'Estimated', sex: 'female', reason: null })
  })

  it('falls back from species to genus, family and global, with clipped priors', () => {
    const p = (name: string, family?: string) => sig(encodeTaxon(name, TABLES.model, family).priorLogit)
    expect(p('Morpho helenor')).toBeCloseTo(0.9999, 6)
    expect(p('Morpho other')).toBeCloseTo(0.2, 6)
    expect(p('Pieris rapae', 'Pieridae')).toBeCloseTo(0.3, 6)
    expect(p('Pieris rapae')).toBeCloseTo(0.394567, 5)
  })

  it('calibrates and clips every view, averages them, and only then applies the threshold', () => {
    const { a, b } = TABLES.calibration.true_species
    const one = decideMuseumSex([sig(3)], 'Morpho helenor', TABLES)
    expect(one.confidence).toBeCloseTo(sig(a * 3 + b), 10)
    // Without the clip, logit 20 would beat -8 and give a confident female.
    const clipped = Math.log(0.9999 / 0.0001)
    const mean = ((a * clipped + b) + (a * -8 + b)) / 2
    const conflict = decideMuseumSex([sig(20), sig(-8)], 'Morpho helenor', TABLES)
    expect(conflict).toMatchObject({ tier: 'Abstain', sex: null, reason: 'lowConfidence' })
    expect(conflict.confidence).toBeCloseTo(Math.max(sig(mean), 1 - sig(mean)), 10)
    expect(decideMuseumSex([sig(-8)], 'Morpho helenor', TABLES)).toMatchObject({ tier: 'Estimated', sex: 'male' })
    expect(decideMuseumSex([sig(0.5)], 'Morpho helenor', TABLES)).toMatchObject({ tier: 'Abstain', reason: 'lowConfidence' })
  })
})

// ---- model packs ----

function fakeCaches(): CacheStorage & { keys: () => Promise<string[]> } {
  const data = new Map<string, { body: ArrayBuffer; headers: Headers }>()
  const url = (k: RequestInfo | URL) => (k instanceof Request ? k.url : String(k))
  const cache = {
    match: async (k: RequestInfo) => { const h = data.get(url(k)); return h && new Response(h.body.slice(0), { headers: h.headers }) },
    put: async (k: RequestInfo, r: Response) => { data.set(url(k), { headers: new Headers(r.headers), body: await r.arrayBuffer() }) },
    delete: async (k: RequestInfo) => data.delete(url(k)),
    keys: async () => [...data.keys()].map((k) => new Request(k)),
  }
  return { open: async () => cache, keys: async () => [...data.keys()] } as never
}

describe('Curate model packs', () => {
  it('lists every pack with its exact download size', () => {
    const bytes = (id: keyof typeof CURATE_PACK_FILES) => CURATE_PACK_FILES[id].reduce((n, f) => n + CURATE_FILES[f].bytes, 0)
    expect(CURATE_PACK_IDS).toEqual(['curate_attributes', 'curate_museum_sex', 'curate_ocr_envelope', 'curate_ocr_pinlabel'])
    expect(CURATE_PACK_IDS.map((id) => (bytes(id) / 1e6).toFixed(2))).toEqual(['6.15', '0.44', '22.98', '39.21'])
    expect(CURATE_PACK_FILES.curate_ocr_pinlabel).toContain('slip_sex_v4.onnx')
    expect(Object.keys(CURATE_FILES).join()).not.toMatch(/field_sex/)
    expect(filesForModelPack('curate_attributes').map((f) => f.name)).toContain('wing_seg_s2.onnx')
  })

  it('keeps a shared file while another installed pack needs it', () => {
    const stored = Object.fromEntries(['curate_ocr_envelope', 'curate_ocr_pinlabel'].flatMap((id) => filesForModelPack(id)).map((f) => [f.name, { role: f.role }]))
    const held = rolesHeldByOthers('curate_ocr_envelope', stored)
    expect([held.has('curate:line_det.onnx'), held.has('curate:envelope_reader_rec_chars.json'), held.has('curate:envelope_det.onnx')]).toEqual([true, true, false])
  })

  it('says when the source has no models, and accepts only web addresses as another source', async () => {
    const asked: string[] = []
    const kept = new Map<string, string>()
    const m = createCuratePackManager({
      baseUrl: 'http://localhost/app/', cacheStorage: fakeCaches(), locks: null,
      storage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v) }, removeItem: (k) => { kept.delete(k) } },
      fetchImpl: (async (u: string) => { asked.push(String(u)); return new Response('', { status: 404 }) }) as typeof fetch,
    })
    await m.refresh()
    expect(m.states.curate_ocr_pinlabel.missing - ORT_WASM_FILES.reduce((n, f) => n + f.bytes, 0)).toBe(39_211_722)
    expect(await m.install('curate_museum_sex')).toBe(false)
    expect(m.states.curate_museum_sex).toMatchObject({ installed: false, progress: null, error: 'sourceMissing' })
    expect(asked).toEqual([`${DEFAULT_PACK_BASE}curate_museum_sex/museum_sex_adapt_w2.onnx`])
    expect(m.setMirror('javascript:alert(1)')).toBe(false)
    expect(normalizeBase('ftp://x')).toBeNull()
    expect(m.setMirror('https://models.example/curate')).toBe(true)
    expect(m.states.curate_museum_sex.error).toBeNull()
    expect(m.base()).toBe('https://models.example/curate/')
    expect(filesForModelPack('curate_museum_sex')[0].url).toBe('https://models.example/curate/curate_museum_sex/museum_sex_adapt_w2.onnx')
    m.setMirror('')
    expect(kept.size).toBe(0)
  })
})

describe('installing a Curate pack', () => {
  const PACK = 'curate_museum_sex'
  const names = CURATE_PACK_FILES[PACK] as readonly string[]
  const originals = new Map(PUBLIC_FILES.filter((f) => names.includes(f.name)).map((f) => [f.name, { ...f }]))
  afterEach(() => { for (const f of PUBLIC_FILES) if (originals.has(f.name)) Object.assign(f, originals.get(f.name)) })

  /** Small stand-ins with their own real SHA-256, so the whole download and check runs as with the real files. */
  function source(o: { ranges: boolean; damage?: string }) {
    const bodies = new Map(names.map((name, i) => [name, new TextEncoder().encode(name.endsWith('.json') ? JSON.stringify({ name }) : name.repeat(500 + i))]))
    for (const f of PUBLIC_FILES) {
      const body = bodies.get(f.name)
      if (!body) continue
      const sha256 = createHash('sha256').update(body).digest('hex')
      Object.assign(f, { bytes: body.length, sha256, parts: [sha256] })
    }
    const asked: string[] = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const path = new URL(String(url)).pathname
      asked.push(path)
      const ort = ORT_WASM_FILES.find((f) => path.endsWith(f.path))
      if (ort) return new Response(new Uint8Array(ort.bytes))
      const name = path.split('/').at(-1)!
      const body = bodies.get(name)!.slice()
      if (name === o.damage) body[0] ^= 1
      const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range') ?? '')
      if (!o.ranges || !range) return new Response(body)
      const [from, to] = [Number(range[1]), Number(range[2])]
      return new Response(body.slice(from, to + 1), { status: 206, headers: { 'content-range': `bytes ${from}-${to}/${body.length}` } })
    }) as typeof fetch
    const caches = fakeCaches()
    const packs = createCuratePackManager({ baseUrl: 'http://localhost/app/', cacheStorage: caches, locks: null, storage: { getItem: () => null, setItem() {}, removeItem() {} }, fetchImpl })
    return { packs, caches, bodies, asked }
  }

  it.each([true, false])('checks every SHA-256, stores the files and reads them back (server with ranges: %s)', async (ranges) => {
    const { packs, bodies } = source({ ranges })
    expect(await packs.install(PACK)).toBe(true)
    expect(packs.states[PACK]).toMatchObject({ installed: true, missing: 0, progress: null, error: null })
    for (const [name, body] of bodies) expect(new Uint8Array((await packs.readFile(name as 'model.json'))!)).toEqual(body)
    expect(await packs.readJson('model.json')).toEqual({ name: 'model.json' })
    await packs.remove(PACK)
    expect(packs.states[PACK].installed).toBe(false)
    expect(await packs.readFile('model.json')).toBeNull()
  })
  it('refuses a file whose content does not match, however often it is sent', async () => {
    const { packs, asked } = source({ ranges: true, damage: 'model.json' })
    expect(await packs.install(PACK)).toBe(false)
    expect(packs.states[PACK]).toMatchObject({ installed: false, progress: null, error: 'corrupt' })
    expect(await packs.readFile('museum_sex_adapt_w2.onnx')).toBeNull()
    expect(asked.filter((p) => p.endsWith('/model.json')).length).toBe(3)
  })
})

describe('preview server', () => {
  it('serves staged models in ranges and nothing outside their folder', async () => {
    const root = mkdtempSync(joinPath(tmpdir(), 'curate-staging-'))
    const { mkdirSync } = await import('node:fs')
    mkdirSync(joinPath(root, 'models'))
    writeFileSync(joinPath(root, 'secret.txt'), 'secret')
    writeFileSync(joinPath(root, 'models', 'a.onnx'), '0123456789')
    const port = 20_000 + (process.pid % 20_000)
    const child = spawn(process.execPath, ['scripts/preview-server.mjs'], { env: { ...process.env, PORT: String(port), STAGING_MODELS_DIR: joinPath(root, 'models') } })
    try {
      await new Promise((ok, no) => { child.stdout.once('data', ok); child.once('exit', no) })
      const get = (path: string, range?: string) => fetch(`http://127.0.0.1:${port}${path}`, range ? { headers: { range } } : {})
      expect(await (await get('/staging-models/a.onnx')).text()).toBe('0123456789')
      const part = await get('/staging-models/a.onnx', 'bytes=4-7')
      expect([part.status, part.headers.get('content-range'), await part.text()]).toEqual([206, 'bytes 4-7/10', '4567'])
      expect(await (await get('/staging-models/a.onnx', 'bytes=8-')).text()).toBe('89')
      expect((await get('/staging-models/a.onnx', 'bytes=10-')).status).toBe(416)
      for (const bad of ['/staging-models/..%2fsecret.txt', '/staging-models/%2e%2e/secret.txt', '/staging-models/nope', '/staging-models/']) {
        const r = await get(bad)
        expect(await r.text(), bad).not.toContain('secret')
        expect(r.status, bad).toBe(404)
      }
    } finally { child.kill() }
  })
})

// ---- wings and turns ----

/** Logits of one wing: dorsal, forewing, wing, then the four turns. */
const wing = (x: number, y: number, fore: boolean, k = 0, dorsal = 4): WingReading => ({
  box: [x - 0.1, y - 0.1, x + 0.1, y + 0.1], center: [x, y],
  logits: [dorsal, fore ? 5 : -5, 5, ...[0, 1, 2, 3].map((i) => (i === k ? 6 : 0))],
})
const four = [wing(0.3, 0.3, true), wing(0.7, 0.3, true), wing(0.35, 0.7, false), wing(0.65, 0.7, false)]

describe('wing attributes', () => {
  it('names the four wings, and the side of the specimen', () => {
    const a = decideWings(four)
    expect(a.wings.map((w) => w.position)).toEqual(['forewing_left', 'forewing_right', 'hindwing_left', 'hindwing_right'])
    expect([a.side, a.turn]).toEqual(['dorsal', 0])
    // One logit of 4 times the measured factor of 1.70.
    expect(a.pDorsal).toBeCloseTo(1 / (1 + Math.exp(-4 * 1.7)), 6)
    expect(decideWings(four.map((w) => ({ ...w, logits: [-4, ...w.logits.slice(1)] }))).side).toBe('ventral')
    expect(decideWings([wing(0.3, 0.3, true), wing(0.7, 0.3, true), wing(0.35, 0.7, false, 0, -4), wing(0.65, 0.7, false, 0, -4)]).side).toBe('mixed')
  })
  it('gives no turn with fewer than three usable wings, however sure they are', () => {
    expect(decideWings([wing(0.3, 0.3, true, 2), wing(0.7, 0.3, true, 2)]).turn).toBeNull()
    const notWing = { ...wing(0.5, 0.5, true, 2), logits: [4, 5, -5, 0, 0, 9, 0] }
    expect(decideWings([wing(0.3, 0.3, true, 2), wing(0.7, 0.3, true, 2), notWing]).turn).toBeNull()
    expect(decideWings([]).turn).toBeNull()
    expect(decideWings([wing(0.3, 0.3, true, 2), wing(0.7, 0.3, true, 2), wing(0.4, 0.7, false, 2)]).turn).toBe(180)
  })
  it('places wings as they are once the photo stands upright', () => {
    // Shown upside down, so what lies on the right of the photo is the left side.
    const a = decideWings(four.map((w) => ({ ...w, center: [1 - w.center[0], 1 - w.center[1]] as [number, number], box: turnBox(w.box, 180), logits: [...w.logits.slice(0, 3), 0, 0, 6, 0] })))
    expect(a.turn).toBe(180)
    expect(a.wings[0].position).toBe('forewing_left')
  })
  it('turns pixels and boxes the same way', () => {
    const img = { width: 3, height: 2, data: new Uint8ClampedArray(24) }
    img.data[0] = 9 // top left
    const t = turnImage(img, 90)
    expect([t.width, t.height, t.data[(1) * 4]]).toEqual([2, 3, 9])
    expect(turnBox([0, 0, 0.5, 0.25], 90)).toEqual([0.75, 0, 1, 0.5])
    expect(turnBox(turnBox([0.1, 0.2, 0.5, 0.25], 90), 270).map((v) => +v.toFixed(6))).toEqual([0.1, 0.2, 0.5, 0.25])
  })
  it('gives a silent photo the usual turn of its camera, in the camera frame', () => {
    const p = (id: string, over: Partial<TurnInput>): TurnInput => ({ id, wings: null, label: null, landscape: true, orientation: 1, camera: 'A', ...over })
    const plan = planTurns([
      p('a', { wings: 180 }), p('b', { wings: 180 }), p('d', { wings: 180 }),
      // The camera did not move, its tag says otherwise: 180 in its own frame too.
      p('c', { wings: 0, orientation: 3 }),
      p('quiet', { wingCount: 4 }), p('flipped', { orientation: 3, wingCount: 3 }), p('label', { label: 0 }), p('other camera', { camera: 'B' }),
    ])
    expect(plan.get('quiet')).toEqual({ turn: 180, by: 'camera', sure: true })
    expect(plan.get('flipped')).toEqual({ turn: 0, by: 'camera', sure: true })
    expect(plan.get('label')).toEqual({ turn: 0, by: 'label', sure: false })
    expect(plan.get('other camera')).toBeUndefined()
    const few = planTurns([p('a', { wings: 180 }), p('b', { wings: 180 }), p('quiet', {})])
    expect(few.get('quiet')).toBeUndefined()
  })
})

describe('Curate scheduler', () => {
  const image = { width: 1, height: 1, data: new Uint8ClampedArray(4) }
  function setup() {
    const route = ref<string | null>(null)
    const log: string[] = []
    const workers: { id: number; onmessage: ((e: never) => void) | null; dead: boolean }[] = []
    const s = createCurateScheduler({
      fieldRoute: route, baseUrl: 'http://localhost/', releaseField: () => log.push('field off'), idleMs: 20,
      createWorker: () => {
        const w = { id: 0, dead: false, onmessage: null, onerror: null, postMessage(m: { id: number }) { w.id = m.id; log.push('curate run') }, terminate() { w.dead = true; log.push('curate off') } }
        workers.push(w)
        return w as never
      },
    })
    const reply = () => { const w = workers.at(-1)!; w.onmessage!({ data: { id: w.id, ok: true, result: 'done' } } as never) }
    return { s, route, log, workers, reply }
  }
  const tick = () => new Promise((ok) => setTimeout(ok))

  it('never holds Field Mode and Curate models together, and runs one job at a time', async () => {
    const { s, log, reply } = setup()
    const a = s.run('curate_attributes', { type: 'wings', image })
    const b = s.field(async () => { log.push('field run') })
    await tick()
    expect(log).toEqual(['field off', 'curate run'])
    reply()
    await a
    await b
    expect(log).toEqual(['field off', 'curate run', 'curate off', 'field run'])
  })
  it('gives way to Identify and starts the photo again afterwards', async () => {
    const { s, route, log, reply } = setup()
    const a = s.run('curate_attributes', { type: 'wings', image })
    await tick()
    route.value = 'local'
    expect(log.at(-1)).toBe('curate off')
    await tick()
    expect(log.filter((x) => x === 'curate run')).toHaveLength(1)
    route.value = null
    await tick()
    reply()
    expect(await a).toBe('done')
  })
  it('lets the models go when nothing runs for a while', async () => {
    const { s, reply } = setup()
    const a = s.run('curate_attributes', { type: 'wings', image })
    await tick()
    reply()
    await a
    expect(s.active).toBe(true)
    await new Promise((ok) => setTimeout(ok, 40))
    expect(s.active).toBe(false)
  })
})

describe('session after changes to files', () => {
  async function open(disk: FakeDisk) {
    const db = createCurateDb(memoryBackend())
    const store = createCurateStore(db)
    const handle = disk.dirHandle()
    await store.openFolder(await readFolder(handle))
    store.cancelBatch()
    return { db, store, handle }
  }
  const disk3 = () => {
    const disk = new FakeDisk()
    for (const n of ['a.jpg', 'b.jpg']) disk.put(n, `photo ${n}`)
    disk.put('a.cr2', 'raw a')
    return disk
  }
  const swap: RenameOp[] = [op('a.jpg', 'b.jpg'), { recordId: 'a.jpg', role: 'companion', src: 'a.cr2', dst: 'b.cr2' }, op('b.jpg', 'a.jpg')]

  it('follows its photos and RAW files, and finds them again on reopening', async () => {
    const disk = disk3()
    const { db, store } = await open(disk)
    store.setTaxon('a.jpg', 'Morpho menelaus')
    expect(await store.applyRename(swap)).toEqual({ done: 3, failed: [] })
    expect(disk.photos()).toEqual({ 'a.jpg': 'photo b.jpg', 'b.cr2': 'raw a', 'b.jpg': 'photo a.jpg' })
    expect(store.byId.value.get('a.jpg')).toMatchObject({ path: 'b.jpg', fileName: 'b.jpg', companions: ['b.cr2'] })
    expect(await store.fileOf('a.jpg')!.text()).toBe('photo a.jpg')
    await store.checkpoint()

    const { matched, missing, added } = reconcile(await db.records(store.session.value!.id), (await readFolder(disk.dirHandle())).files)
    expect([missing, added]).toEqual([[], []])
    expect(await matched.get('a.jpg')!.text()).toBe('photo a.jpg')

    expect(await store.undoRename()).toMatchObject({ done: 3 })
    expect(store.byId.value.get('a.jpg')).toMatchObject({ path: null, companions: ['a.cr2'], review: { taxon: 'Morpho menelaus' } })
  })
  it('offers an interrupted rename when the folder opens, and holds updates back while files change', async () => {
    for (const how of ['finish', 'rollback'] as const) {
      const disk = disk3()
      const { store } = await open(disk)
      let busy = false
      disk.trap = (a, p, when) => { busy ||= curateBusy.value; return a === 'move' && p.includes('.curate-tmp-') && when === 'after' }
      await store.applyRename(swap).catch(() => {})
      expect(busy).toBe(true)
      disk.reboot()
      const again = await open(disk)
      expect(again.store.recovery.value?.conflicts).toEqual([])
      expect(await again.store.recover(how)).toMatchObject({ failed: [] })
      expect(again.store.recovery.value).toBeNull()
      expect(disk.photos()['a.jpg']).toBe(how === 'finish' ? 'photo b.jpg' : 'photo a.jpg')
      expect(again.store.records.value.map((r) => r.path ?? r.id).sort()).toEqual(['a.jpg', 'b.jpg'])
    }
  })
  it('knows its photos again after a rename cut off by a closed tab, without listing one twice', async () => {
    for (const how of ['finish', 'rollback'] as const) {
      const disk = disk3()
      const { db, store } = await open(disk)
      store.setTaxon('a.jpg', 'Morpho menelaus')
      await store.checkpoint()
      const [saved, kept] = [store.session.value!, await db.records(store.session.value!.id)]
      disk.trap = (a, p, when) => a === 'move' && p === 'a.cr2' && when === 'after'
      await store.applyRename([op('a.jpg', 'new.jpg'), { recordId: 'a.jpg', role: 'companion', src: 'a.cr2', dst: 'new.cr2' }, op('b.jpg', 'other.jpg')]).catch(() => {})
      disk.reboot()
      // The closed tab saved nothing about the rename.
      await db.saveRecords(saved.id, kept)
      const again = createCurateStore(db)
      await again.resume({ ...saved, handle: disk.dirHandle() })
      expect(await again.reconnectSaved()).toEqual({ missing: [], added: 0 })
      again.cancelBatch()
      expect(await again.recover(how)).toMatchObject({ failed: [] })
      expect(again.records.value.map((r) => r.path ?? r.id)).toEqual(how === 'finish' ? ['new.jpg', 'other.jpg'] : ['a.jpg', 'b.jpg'])
      expect(again.byId.value.get('a.jpg')).toMatchObject({ review: { taxon: 'Morpho menelaus' }, companions: [how === 'finish' ? 'new.cr2' : 'a.cr2'] })
    }
  })
  it('asks for write access only for a change, and does nothing without it', async () => {
    const disk = disk3()
    const asked: string[] = []
    const handle = Object.assign(disk.dirHandle(), {
      queryPermission: async ({ mode }: { mode: string }) => (mode === 'read' ? 'granted' : 'prompt'),
      requestPermission: async ({ mode }: { mode: string }) => { asked.push(mode); return 'denied' },
    })
    const store = createCurateStore(createCurateDb(memoryBackend()))
    await store.openFolder(await readFolder(handle as never))
    expect(asked).toEqual([])
    expect(await store.applyRename(swap)).toBe('denied')
    expect(asked).toEqual(['readwrite'])
    expect(Object.keys(disk.photos())).toEqual(['a.cr2', 'a.jpg', 'b.jpg'])
  })
})

describe('museum sex in a session', () => {
  async function open(species: string) {
    const ran: MuseumSexInput[] = []
    const states = Object.fromEntries(CURATE_PACK_IDS.map((id) => [id, { installed: id === 'curate_museum_sex', missing: 0, total: 0, progress: null, error: null }]))
    const packs = {
      states, refresh: async () => {},
      readJson: async (name: string) => ({ 'model.json': TABLES.model, 'eligibility.json': TABLES.eligibility, 'calibration.json': TABLES.calibration })[name],
    }
    const scheduler = { run: async (_: string, task: { input: MuseumSexInput }) => { ran.push(task.input); return new Float32Array(task.input.views).fill(0.99) }, release() {} }
    const db = createCurateDb(memoryBackend())
    const session: CurateSession = { id: 's', name: 'S', mode: 'files', handle: null, createdAt: '', updatedAt: '', total: 2, reviewed: 0 }
    const list = ['a_D.jpg', 'a_V.jpg'].map((n) => {
      const r = newRecord({ file: new File(['x'], n), relativePath: n }, 'image')
      r.recorded.catalogNumber = 'SPEC-1'
      r.ai = { species, genus: species.split(' ')[0], top: [{ name: species, p: 0.9 }], wingBoxes: [] } as never
      return r
    })
    await db.saveSession(session)
    await db.saveRecords('s', list)
    for (const r of list) await db.saveEmbeddings('s', r.id, [{ modelId: 'bioclip25h', vector: [...VIEW] }] as never)
    const store = createCurateStore(db, { packs: packs as never, scheduler: scheduler as never })
    await store.resume(session)
    return { store, ran, at: (id: string) => store.byId.value.get(id)!.museumSex }
  }

  it('waits for the curator to verify the species, then gives an estimate', async () => {
    const { store, ran, at } = await open('Aphrissa godartiana')
    store.acceptAi('a_D.jpg')
    await vi.waitFor(() => expect(at('a_D.jpg')).toMatchObject({ tier: 'Abstain', reason: 'unverified' }))
    expect(ran).toEqual([])
    store.setVerified('a_D.jpg', true)
    await vi.waitFor(() => expect(at('a_D.jpg')).toMatchObject({ tier: 'Estimated', sex: 'female' }))
    // Both photos of the specimen speak together, but only the one with a verified species gets the estimate.
    expect(ran[0].views).toBe(2)
    expect(at('a_V.jpg')).toBeNull()
    store.setTaxon('a_V.jpg', 'Aphrissa godartiana')
    await vi.waitFor(() => expect(at('a_V.jpg')?.tier).toBe('Estimated'))
    expect(ran[1].views).toBe(2)
    store.undoDecision('a_D.jpg')
    await vi.waitFor(() => expect(at('a_D.jpg')).toMatchObject({ tier: 'Abstain', reason: 'unverified' }))
  })
  it('never runs the model for Ithomiini, even when the species is verified', async () => {
    const { store, ran, at } = await open('Mechanitis polymnia')
    store.setTaxon('a_D.jpg', 'Mechanitis polymnia')
    await vi.waitFor(() => expect(at('a_D.jpg')).toMatchObject({ tier: 'Abstain', sex: null, reason: 'ithomiini' }))
    expect(ran).toEqual([])
  })
  it('catches up on species verified before the pack or the photo was ready', async () => {
    const { store, at } = await open('Aphrissa godartiana')
    store.modules.museumSex = false
    store.setTaxon('a_D.jpg', 'Aphrissa godartiana')
    expect(at('a_D.jpg')).toBeNull()
    store.modules.museumSex = true
    await store.runBatch()
    expect(at('a_D.jpg')).toMatchObject({ tier: 'Estimated' })
  })
})

describe('turned copies and ZIP exports', () => {
  /** The drawing itself is checked in a real browser. Here only the size and the written paths count. */
  function fakeCanvas() {
    vi.stubGlobal('createImageBitmap', async () => ({ width: 40, height: 30, close() {} }))
    vi.stubGlobal('document', { createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({ translate() {}, rotate() {}, drawImage() {}, transform() {}, setTransform() {}, fillRect() {}, getImageData: (_x: number, _y: number, w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }) }),
      toBlob(this: { width: number; height: number }, done: (b: Blob) => void) { done(new Blob([`turned ${this.width}x${this.height}`])) },
    }) })
  }
  afterEach(() => vi.unstubAllGlobals())
  async function open(disk: FakeDisk, writable: boolean) {
    const store = createCurateStore(createCurateDb(memoryBackend()))
    const src = await readFolder(disk.dirHandle())
    await store.openFolder(writable ? src : { ...src, handle: null })
    store.cancelBatch()
    return store
  }
  const folder = () => {
    const disk = new FakeDisk()
    disk.put('a.jpg', 'photo a')
    disk.put('a.cr2', 'raw a')
    disk.put('b.png', 'photo b')
    return disk
  }

  it('writes only below exports/rotated and leaves the originals as they were', async () => {
    fakeCanvas()
    const disk = folder()
    const store = await open(disk, true)
    store.rotate('a.jpg', 90)
    store.rotate('b.png', 180)
    // Neither file has an Orientation tag, so nothing is written into them.
    expect(await store.applyRotations()).toMatchObject({ rotated: [], failed: [] })
    expect(store.bakeable.value.map((r) => r.id)).toEqual(['a.jpg', 'b.png'])
    expect(await store.exportRotated()).toBe(2)
    expect(await store.exportRotated()).toBe(2)
    expect(disk.photos()).toEqual({
      'a.cr2': 'raw a', 'a.jpg': 'photo a', 'b.png': 'photo b',
      'exports/rotated/a.jpg': 'turned 30x40', 'exports/rotated/b_png.jpg': 'turned 40x30',
    })
  })

  const entries = async (zip: Blob) => {
    const b = new Uint8Array(await zip.arrayBuffer())
    const v = new DataView(b.buffer)
    const out: Record<string, string> = {}
    for (let at = 0; v.getUint32(at, true) === 0x04034b50;) {
      const [size, name] = [v.getUint32(at + 18, true), v.getUint16(at + 26, true)]
      const text = new TextDecoder()
      out[text.decode(b.subarray(at + 30, at + 30 + name))] = text.decode(b.subarray(at + 30 + name, at + 30 + name + size))
      at += 30 + name + size
    }
    return out
  }
  it('puts turned copies and the table in a ZIP, and originals with their RAW files only when asked', async () => {
    fakeCanvas()
    const store = await open(folder(), false)
    store.rotate('a.jpg', 90)
    const rows = buildRenameRows(store.records.value, 'X-{original}', (r) => partsOf(r, 'reviewed'))
    const collect = async (withOriginals: boolean) => {
      const parts: { name: string; files: Record<string, string> }[] = []
      for await (const z of store.zipExport(rows, withOriginals)) parts.push({ name: z.name, files: await entries(z.blob) })
      return parts
    }
    const [lean, ...rest] = await collect(false)
    expect([lean.name, rest.length]).toEqual(['curate_export_part01.zip', 0])
    expect(Object.keys(lean.files)).toEqual(['rotated/X-a.jpg', 'curate_dwc.csv', 'manifest.json'])
    // The photo without a file in the ZIP keeps its row.
    expect(lean.files['curate_dwc.csv']).toMatch(/,b\.png,X-b\.png,/)
    expect(lean.files['curate_dwc.csv']).toMatch(/,a\.jpg,X-a\.jpg,a\.cr2,/)
    const [all] = await collect(true)
    expect(all.files).toMatchObject({ 'rotated/X-a.jpg': 'turned 30x40', 'X-a.jpg': 'photo a', 'X-a.cr2': 'raw a', 'X-b.png': 'photo b' })
  })
})

describe('what a record offers to a file name', () => {
  it('takes the species from the chosen source, and never an unsure reading or the sex estimate', () => {
    const r = newRecord({ file: new File(['x'], 'IMG_1.jpg'), relativePath: 'd/IMG_1.jpg' }, 'image')
    r.recorded.scientificName = 'Morpho helenor'
    r.ai = { species: null, genus: 'Danaus' } as never
    r.museumSex = { tier: 'Estimated', sex: 'male', confidence: 0.9, reason: null }
    r.attributes = { side: 'ventral', pDorsal: 0.01, wings: [], turn: null }
    r.ocr = {
      pack: 'envelope', lines: [], locality: null, date: null, sex: null,
      catalogNumber: { value: 'SPEC-7', confidence: 0.5, box: null }, scientificName: { value: 'Greta oto', confidence: 0.9, box: null },
    }
    expect(partsOf(r, 'reviewed')).toMatchObject({ species: 'Morpho helenor', genus: 'Morpho', specimen_id: '', sex: '', side: 'ventral', original: 'IMG_1' })
    expect(partsOf(r, 'ocr').species).toBe('Greta oto')
    expect(partsOf(r, 'ai')).toMatchObject({ species: 'Danaus', genus: 'Danaus' })
    r.review = { status: 'manual', taxon: 'Morpho menelaus', flagged: false, at: null }
    r.ocr.catalogNumber!.confidence = 0.8
    expect(partsOf(r, 'reviewed')).toMatchObject({ species: 'Morpho menelaus', specimen_id: 'SPEC-7' })
  })
})
