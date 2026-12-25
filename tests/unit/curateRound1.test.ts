/** Curate Workbench: photos that change places or content, specimens seen in several photos, and what still waits for a decision. */
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createApp, h, nextTick, type App, type Component } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import InspectorPanel from '../../src/curate/components/InspectorPanel.vue'
import SpecimenCard from '../../src/curate/components/SpecimenCard.vue'
import { curateEn, curateEs } from '../../src/curate/i18n'
import { matchRows, parseFileName, parseMetadataTable } from '../../src/curate/io/csvImport'
import { createFileMutations, RENAME_MANIFEST } from '../../src/curate/io/fileMutations'
import { buildRecords, filesFromInput, readFolder } from '../../src/curate/io/folderAccess'
import { readOrientationSlot } from '../../src/curate/io/orientation'
import { buildRenameRows, partsOf, type RenameOp } from '../../src/curate/io/renamePlan'
import { blobEntry, partManifest, ZIP_PART_BYTES, zipParts, type PartLists, type ZipPart } from '../../src/curate/io/storeZip'
import { analyzePhoto, type PhotoAnalysis } from '../../src/curate/io/thumbnailStream'
import { labelVerdict } from '../../src/curate/pipeline/curateBatch'
import { CURATE_PACK_IDS } from '../../src/curate/pipeline/curatePacks'
import { findDuplicates, isDuplicate, type MatchInput } from '../../src/curate/pipeline/embeddings'
import { turnImage, type Rgba } from '../../src/curate/pipeline/image'
import { fillPolygon } from '../../src/curate/pipeline/masks'
import { measurePhoto } from '../../src/curate/pipeline/morphometrics'
import type { MuseumSexInput, MuseumSexTables } from '../../src/curate/pipeline/museumSex'
import { maskShape, planTurns, turnWing, type TurnInput } from '../../src/curate/pipeline/wingAttributes'
import { createCurateDb, memoryBackend } from '../../src/curate/store/curateDb'
import { createCurateStore, needsReview, toneOf, type CurateStore } from '../../src/curate/store/curateStore'
import { newRecord, type AiPrediction, type CurateSession, type OcrResult, type Point, type SpecimenRecord, type WingFound } from '../../src/curate/types'
import { currentLocale } from '../../src/i18n'
import { fullOomTripped, packManager, packSnapshot } from '../../src/lib/appState'
import { FakeDisk } from './support/fakeDisk'

vi.mock('../../src/curate/io/thumbnailStream', async (original) => ({ ...(await original<object>()), analyzePhoto: vi.fn() }))

const QC = { sharpness: 900, blownFraction: 0, brightP95: 180, issues: [] }
const analysis = (orientation = 1, dHash = '0123456789abcdef'): PhotoAnalysis => ({
  thumb: new Blob(['thumb']), width: 400, height: 300, dHash, colors: '', forAi: new Blob(['for the model']),
  exif: { gps: null, takenAt: null, make: '', model: '', orientation: orientation as 1 }, qc: { ...QC, issues: [] },
})
beforeEach(() => {
  vi.stubGlobal('File', NodeFile)
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('scrollTo', vi.fn())
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    try { return new Response(readFileSync(resolve(__dirname, '../../public', String(input).replace(/^.*?data\//, 'data/')))) } catch { return new Response('', { status: 404 }) }
  })
  URL.createObjectURL = vi.fn(() => `blob:${Math.random()}`)
  URL.revokeObjectURL = vi.fn()
  currentLocale.value = 'en'
  vi.mocked(analyzePhoto).mockReset().mockImplementation(async (f) => analysis((await readOrientationSlot(f).catch(() => null))?.value ?? 1))
})
afterEach(() => { document.body.innerHTML = ''; vi.unstubAllGlobals(); vi.restoreAllMocks() })

const op = (src: string, dst: string, recordId = src): RenameOp => ({ recordId, role: 'photo', src, dst })
const raw = (src: string, dst: string, recordId: string): RenameOp => ({ recordId, role: 'companion', src, dst })
const toolsOf = (disk: FakeDisk) => createFileMutations(disk.dirHandle())
async function rename(disk: FakeDisk, ops: RenameOp[]) {
  const m = toolsOf(disk)
  const { ops: safe, refused } = await m.plan(ops, 'b')
  expect(refused).toEqual([])
  return m.rename(safe)
}
/** Reading photos needs a worker and a canvas. Only the first look at a photo runs here. */
function quiet(store: CurateStore): CurateStore {
  Object.assign(store.modules, { morphometrics: false, colorCalibration: false })
  return store
}
const idle = (store: CurateStore) => vi.waitFor(() => expect(store.batch.state).toBe('idle'))
async function openDisk(disk: FakeDisk) {
  const db = createCurateDb(memoryBackend())
  const store = quiet(createCurateStore(db))
  await store.openFolder(await readFolder(disk.dirHandle()))
  await store.runBatch()
  return { db, store, get: (id: string) => store.byId.value.get(id)! }
}
const answer = (species: string, p = 0.9): AiPrediction =>
  ({ species, genus: species.split(' ')[0], top: [{ name: species, p }], wingBoxes: [], calibrated: true, lifeStage: null }) as unknown as AiPrediction
const make = (id: string, over: Partial<SpecimenRecord> = {}, recorded: Partial<SpecimenRecord['recorded']> = {}): SpecimenRecord => {
  const r = newRecord({ file: { name: id.split('/').at(-1), size: 1, lastModified: 1 } as File, relativePath: id }, 'image')
  return { ...r, width: 400, height: 300, ...over, recorded: { ...r.recorded, ...recorded } }
}
const label = (over: Partial<OcrResult> = {}): OcrResult => ({ pack: 'envelope', lines: [], catalogNumber: null, scientificName: null, locality: null, date: null, sex: null, ...over })
const read = <T extends string>(value: T, confidence = 0.95) => ({ value, confidence, box: null })

// ---- files that change places ----

describe('equal photos in an interrupted rename', () => {
  const TWINS = { 'a.jpg': 'the same shot', 'b.jpg': 'the same shot', 'c.jpg': 'another shot' }
  const twins = (canMove: boolean) => {
    const disk = new FakeDisk()
    disk.canMove = canMove
    for (const [n, text] of Object.entries(TWINS)) disk.put(n, text, 5_000_000)
    return disk
  }
  const copies = (disk: FakeDisk, text: string) => Object.values(disk.photos()).filter((x) => x === text).length

  it.each([
    ['a swap', true, [op('a.jpg', 'b.jpg'), op('b.jpg', 'a.jpg')]],
    ['a swap', false, [op('a.jpg', 'b.jpg'), op('b.jpg', 'a.jpg')]],
    ['a chain', true, [op('a.jpg', 'b.jpg'), op('b.jpg', 'c.jpg'), op('c.jpg', 'd.jpg')]],
    ['a chain', false, [op('a.jpg', 'b.jpg'), op('b.jpg', 'c.jpg'), op('c.jpg', 'd.jpg')]],
  ] as [string, boolean, RenameOp[]][])('never loses one of them in %s, whatever the step (browser can move files: %s)', async (_, canMove, ops) => {
    let conflicts = 0
    let steps = 0
    for (let n = 1; n < 200; n++) {
      let reached = false
      for (const how of ['finish', 'rollback'] as const) {
        const disk = twins(canMove)
        let seen = 0
        disk.trap = () => ++seen === n
        await rename(disk, ops).catch(() => {})
        reached = disk.dead
        disk.reboot()
        if (!disk.files.has(RENAME_MANIFEST) || !disk.text(RENAME_MANIFEST)) { expect(disk.photos()).toEqual(TWINS); continue }
        const m = toolsOf(disk)
        const before = disk.photos()
        const found = await m.recovery()
        const out = await m.recover(how)
        expect(copies(disk, 'the same shot'), `step ${n} ${how}`).toBeGreaterThanOrEqual(2)
        expect(copies(disk, 'another shot'), `step ${n} ${how}`).toBeGreaterThanOrEqual(1)
        if (found?.conflicts.length) {
          conflicts++
          expect(found.checks.some((c) => c.state === 'ambiguous_conflict')).toBe(true)
          expect(out.failed.length, `step ${n} ${how}`).toBeGreaterThan(0)
          expect(disk.photos(), `step ${n} ${how}`).toEqual(before)
          await m.abandon()
          expect(disk.photos()).toEqual(before)
        } else if (found) expect(Object.keys(disk.photos())).toHaveLength(3)
      }
      if (!reached) { steps = n; break }
    }
    expect(steps).toBeGreaterThan(5)
    expect(conflicts).toBeGreaterThan(0)
  })
})

describe('taking renames back', () => {
  it('follows each file, not each name: the first photo returns although its name was used again', async () => {
    const disk = new FakeDisk()
    disk.put('A.jpg', 'the first photo')
    await rename(disk, [op('A.jpg', 'B.jpg')])
    disk.put('A.jpg', 'a new one')
    await rename(disk, [op('A.jpg', 'C.jpg', 'A.jpg#2')])
    const m = toolsOf(disk)
    expect(await m.renamedCount()).toBe(2)
    const out = await m.undoRenames()
    // Both had this name first. Neither may push the other out, so both stay and both are named.
    expect(out.failed.map((x) => x.name).sort()).toEqual(['B.jpg', 'C.jpg'])
    expect(disk.photos()).toEqual({ 'B.jpg': 'the first photo', 'C.jpg': 'a new one' })
    expect(await m.renamedCount()).toBe(2)
  })
  it('gives the name back once only one file claims it, and says when it is taken', async () => {
    const disk = new FakeDisk()
    disk.put('A.jpg', 'the first photo')
    await rename(disk, [op('A.jpg', 'B.jpg')])
    disk.put('A.jpg', 'a new one')
    const taken = await toolsOf(disk).undoRenames()
    expect(taken.failed).toEqual([{ name: 'B.jpg', error: 'taken' }])
    expect(disk.photos()).toEqual({ 'A.jpg': 'a new one', 'B.jpg': 'the first photo' })
    disk.files.delete('A.jpg')
    expect(await toolsOf(disk).undoRenames()).toMatchObject({ done: 1, failed: [] })
    expect(disk.photos()).toEqual({ 'A.jpg': 'the first photo' })
  })
})

describe('a session that missed a finished rename', () => {
  it('follows the list of renames, for photos and RAW files that nothing else tells apart', async () => {
    const disk = new FakeDisk()
    for (const n of ['a.jpg', 'b.jpg']) disk.put(n, `photo ${n[0]}`, 5_000_000)
    for (const n of ['a.cr2', 'b.cr2']) disk.put(n, `raw ${n[0]}`, 5_000_000)
    const { db, store } = await openDisk(disk)
    store.setTaxon('a.jpg', 'Morpho menelaus')
    await store.checkpoint()
    const saved = store.session.value!
    // Another tab swaps the two names, and this session never hears of it.
    await rename(disk, [op('a.jpg', 'b.jpg'), raw('a.cr2', 'b.cr2', 'a.jpg'), op('b.jpg', 'a.jpg'), raw('b.cr2', 'a.cr2', 'b.jpg')])
    const again = quiet(createCurateStore(db))
    await again.resume({ ...saved, handle: disk.dirHandle() })
    expect(await again.reconnectSaved()).toEqual({ missing: [], added: 0 })
    await idle(again)
    const a = again.byId.value.get('a.jpg')!
    expect(a).toMatchObject({ path: 'b.jpg', companions: ['b.cr2'], review: { taxon: 'Morpho menelaus' } })
    expect(await again.fileOf('a.jpg')!.text()).toBe('photo a')
    expect(again.byId.value.get('b.jpg')).toMatchObject({ path: 'a.jpg', companions: ['a.cr2'], review: { taxon: null } })
    expect(again.records.value).toHaveLength(2)
  })
})

describe('a session that reopens a renamed folder', () => {
  /** Every photo and RAW file has the same size and date, so that only the log can tell them apart. */
  const folder = (...stems: string[]) => {
    const disk = new FakeDisk()
    for (const s of stems) { disk.put(`${s}.jpg`, `photo ${s}`, 5_000_000); disk.put(`${s}.cr2`, `raw ${s}`, 5_000_000) }
    return disk
  }
  const shots = (moves: Record<string, string>) => Object.entries(moves).flatMap(([a, b]) => [op(`${a}.jpg`, `${b}.jpg`), raw(`${a}.cr2`, `${b}.cr2`, `${a}.jpg`)])
  const SWAP = { a: 'b', b: 'a' }
  const CHAIN = { a: 'b', b: 'c' }
  /** As after a reload: only what the database holds. */
  async function reopen(db: ReturnType<typeof createCurateDb>, disk: FakeDisk, id: string) {
    const store = quiet(createCurateStore(db))
    const found = (await db.sessions()).find((s) => s.id === id)!
    await store.resume({ ...found, handle: disk.dirHandle() })
    const out = await store.reconnectSaved()
    await idle(store)
    await store.checkpoint()
    return { store, out }
  }
  const NOTHING = { missing: [], added: 0 }
  /** The photo and the RAW files each record really points to, by what is in them. */
  const pairs = async (store: CurateStore, disk: FakeDisk) => Object.fromEntries(await Promise.all(store.records.value.map(async (r) =>
    [r.id, [await store.fileOf(r.id)!.text(), disk.text(r.path ?? r.id), ...r.companions.map(disk.text)]] as const)))
  const own = (...stems: string[]) => Object.fromEntries(stems.map((s) => [`${s}.jpg`, [`photo ${s}`, `photo ${s}`, `raw ${s}`]]))

  it.each([['a swap', SWAP], ['a chain', CHAIN]] as [string, Record<string, string>][])('leaves %s it has saved alone, and renames each RAW with its own JPEG afterwards', async (_, moves) => {
    const disk = folder('a', 'b')
    const { db, store } = await openDisk(disk)
    const id = store.session.value!.id
    expect(await store.applyRename(shots(moves))).toEqual({ done: 4, failed: [] })
    await store.checkpoint()
    let again = store
    for (let visit = 0; visit < 2; visit++) {
      const next = await reopen(db, disk, id)
      again = next.store
      expect(next.out).toEqual(NOTHING)
      expect(again.records.value.map((r) => [r.path ?? r.id, r.companions])).toEqual(['a', 'b'].map((s) => [`${moves[s]}.jpg`, [`${moves[s]}.cr2`]]))
      expect(await pairs(again, disk)).toEqual(own('a', 'b'))
    }
    const ops = again.records.value.flatMap((r) => [op(r.path ?? r.id, `new_${r.id}`, r.id), raw(r.companions[0], `new_${r.id.replace('jpg', 'cr2')}`, r.id)])
    expect(await again.applyRename(ops)).toEqual({ done: 4, failed: [] })
    expect(disk.photos()).toEqual({ 'new_a.jpg': 'photo a', 'new_a.cr2': 'raw a', 'new_b.jpg': 'photo b', 'new_b.cr2': 'raw b' })
    expect(await again.undoRename()).toMatchObject({ done: 4, failed: [] })
    await again.checkpoint()
    const last = await reopen(db, disk, id)
    expect(last.out).toEqual(NOTHING)
    expect(last.store.records.value.map((r) => [r.path, r.companions])).toEqual([[null, ['a.cr2']], [null, ['b.cr2']]])
    expect(await pairs(last.store, disk)).toEqual(own('a', 'b'))
  })
  it.each([['a swap', SWAP], ['a chain', CHAIN]] as [string, Record<string, string>][])('never applies %s from before the session to a new session', async (_, moves) => {
    const disk = folder('a', 'b')
    await rename(disk, shots(moves))
    const { db, store } = await openDisk(disk)
    const before = await pairs(store, disk)
    const [first, second] = store.records.value.map((r) => r.id)
    store.setTaxon(first, 'Morpho menelaus')
    await store.checkpoint()
    for (let visit = 0; visit < 2; visit++) {
      const { store: again, out } = await reopen(db, disk, store.session.value!.id)
      expect(out).toEqual(NOTHING)
      expect(await pairs(again, disk)).toEqual(before)
      expect(again.records.value.map((r) => [r.id, r.path, r.companions, r.review.taxon])).toEqual([[first, null, [first.replace('jpg', 'cr2')], 'Morpho menelaus'], [second, null, [second.replace('jpg', 'cr2')], null]])
    }
  })
  it('does not apply saved or earlier renames to a session from before this mark was kept', async () => {
    const disk = folder('a', 'b')
    await rename(disk, shots(SWAP))
    const { db, store } = await openDisk(disk)
    const id = store.session.value!.id
    const strip = async () => {
      const { lastRenameBatchId: _last, openRename: _open, ...old } = (await db.sessions()).find((s) => s.id === id)!
      await db.saveSession(old)
    }
    const before = await pairs(store, disk)
    await strip()
    expect((await reopen(db, disk, id)).out).toEqual(NOTHING)
    expect(await store.applyRename(shots(CHAIN))).toMatchObject({ failed: [] })
    await store.checkpoint()
    await strip()
    const again = await reopen(db, disk, id)
    expect(again.out).toEqual(NOTHING)
    expect(await pairs(again.store, disk)).toEqual(before)
  })

  it.each([true, false])('keeps every RAW with its JPEG when a chain is cut off at any step and finished or taken back (browser can move files: %s)', async (canMove) => {
    let steps = 0
    for (let n = 1; n < 200; n++) {
      let reached = false
      for (const how of ['finish', 'rollback'] as const) for (const lateSave of [false, true]) {
        const disk = folder('a', 'b')
        disk.canMove = canMove
        const { db, store } = await openDisk(disk)
        const id = store.session.value!.id
        await store.checkpoint()
        let seen = 0
        disk.trap = () => ++seen === n
        await store.applyRename(shots(CHAIN)).catch(() => {})
        await store.checkpoint()
        reached = disk.dead
        disk.reboot()
        if (!disk.files.has(RENAME_MANIFEST) || !disk.text(RENAME_MANIFEST)) continue
        // Opened twice before anyone decides: names taken from the middle of the rename must not move on again.
        await reopen(db, disk, id)
        const { store: again } = await reopen(db, disk, id)
        const step = `step ${n} ${how} ${lateSave}`
        // Either this session settles it, or the tab closed after the log was written and before the names were saved.
        if (again.recovery.value) expect(lateSave ? await toolsOf(disk).recover(how) : await again.recover(how), step).toMatchObject({ failed: [] })
        await idle(again)
        await again.checkpoint()
        const last = await reopen(db, disk, id)
        expect(last.out, step).toEqual(NOTHING)
        expect(await pairs(last.store, disk), step).toEqual(own('a', 'b'))
      }
      if (!reached) { steps = n; break }
    }
    expect(steps).toBeGreaterThan(5)
  }, 60_000)

  it('gives a new photo of the same size no part in the rename that freed its name, however often the folder is opened', async () => {
    const disk = folder('a')
    const { db, store } = await openDisk(disk)
    const id = store.session.value!.id
    expect(await store.applyRename(shots({ a: 'b' }))).toMatchObject({ done: 2 })
    disk.put('a.jpg', 'photo x', 5_000_000)
    expect(await store.reconnectSaved()).toEqual({ missing: [], added: 1 })
    await idle(store)
    expect(await store.reconnectSaved()).toEqual(NOTHING)
    await idle(store)
    await store.checkpoint()
    const again = await reopen(db, disk, id)
    expect(again.out).toEqual(NOTHING)
    expect(again.store.records.value.map((r) => [r.id, r.path, r.companions])).toEqual([['a.jpg', 'b.jpg', ['b.cr2']], ['a.jpg#2', 'a.jpg', []]])
    expect(await pairs(again.store, disk)).toEqual({ 'a.jpg': ['photo a', 'photo a', 'raw a'], 'a.jpg#2': ['photo x', 'photo x'] })
  })

  it('applies only the renames it missed, once each, when the tab closed before the names were saved', async () => {
    const disk = folder('a', 'b')
    const { db, store } = await openDisk(disk)
    const id = store.session.value!.id
    expect(await store.applyRename(shots(SWAP))).toMatchObject({ done: 4 })
    await store.checkpoint()
    const mark = (await db.sessions())[0].lastRenameBatchId
    expect(mark).toBe(disk.batch().batchId)
    // a is at b now and moves on to c, and b takes the place it leaves. The database hears of neither.
    await rename(disk, [op('b.jpg', 'c.jpg', 'a.jpg'), raw('b.cr2', 'c.cr2', 'a.jpg'), op('a.jpg', 'b.jpg', 'b.jpg'), raw('a.cr2', 'b.cr2', 'b.jpg')])
    expect((await db.sessions())[0].lastRenameBatchId).toBe(mark)
    for (let visit = 0; visit < 2; visit++) {
      const { store: again, out } = await reopen(db, disk, id)
      expect(out).toEqual(NOTHING)
      expect(again.records.value.map((r) => [r.path, r.companions])).toEqual([['c.jpg', ['c.cr2']], [null, ['b.cr2']]])
      expect(await pairs(again, disk)).toEqual(own('a', 'b'))
      expect((await db.sessions())[0].lastRenameBatchId).toBe(disk.batch().batchId)
    }
  })
  it('does not rename by a plan from before another tab changed the names', async () => {
    const disk = folder('a', 'b')
    const { store } = await openDisk(disk)
    await rename(disk, shots(SWAP))
    const now = disk.photos()
    expect(await store.applyRename(shots({ a: 'x' }))).toMatchObject({ done: 0, failed: [{ name: 'a.jpg' }, { name: 'a.cr2' }] })
    expect(disk.photos()).toEqual(now)
    expect(store.records.value.map((r) => [r.path, r.companions])).toEqual([['b.jpg', ['b.cr2']], ['a.jpg', ['a.cr2']]])
  })

  it('a fresh session opened mid-copy on an interrupted chain never duplicates half-copies or transfers reviews', async () => {
    let seenCopies = 0
    for (let n = 1; n < 80; n++) {
      let reached = false
      for (const how of ['finish', 'rollback'] as const) {
        const disk = new FakeDisk()
        disk.canMove = false
        disk.put('a.jpg', 'photo a', 5_000_000)
        disk.put('b.jpg', 'photo b', 5_000_000)
        let step = 0
        disk.trap = () => ++step === n
        await rename(disk, [op('a.jpg', 'b.jpg'), op('b.jpg', 'c.jpg')]).catch(() => {})
        reached = disk.dead
        disk.reboot()
        if (!disk.files.has(RENAME_MANIFEST) || !disk.text(RENAME_MANIFEST)) continue
        const { store } = await openDisk(disk)
        if (!store.recovery.value) continue
        if (store.recovery.value.checks.some((c) => c.state === 'copied_both_exist')) seenCopies++
        const contents = await Promise.all(store.records.value.map(async (r) => [r.id, await store.fileOf(r.id)!.text()] as const))
        const aRecords = contents.filter(([, txt]) => txt === 'photo a')
        const bRecords = contents.filter(([, txt]) => txt === 'photo b')
        expect(aRecords.length, `step ${n} ${how} a count`).toBeLessThanOrEqual(1)
        expect(bRecords.length, `step ${n} ${how} b count`).toBeLessThanOrEqual(1)
        if (aRecords.length === 1) store.setTaxon(aRecords[0][0], 'Morpho menelaus')
        expect(await store.recover(how), `step ${n} ${how}`).toMatchObject({ failed: [] })
        await idle(store)
        const after = await Promise.all(store.records.value.map(async (r) => [r.path ?? r.id, await store.fileOf(r.id)!.text(), r.review.taxon] as const))
        expect(after, `step ${n} ${how}`).toHaveLength(2)
        const recA = after.find(([, txt]) => txt === 'photo a')!
        const recB = after.find(([, txt]) => txt === 'photo b')!
        expect(recA[0], `step ${n} ${how} a path`).toBe(how === 'finish' ? 'b.jpg' : 'a.jpg')
        expect(recB[0], `step ${n} ${how} b path`).toBe(how === 'finish' ? 'c.jpg' : 'b.jpg')
        if (aRecords.length === 1) expect(recA[2], `step ${n} ${how} a taxon`).toBe('Morpho menelaus')
        expect(recB[2], `step ${n} ${how} b taxon`).toBeNull()
      }
      if (!reached) break
    }
    expect(seenCopies).toBeGreaterThan(0)
  })

  it('a fresh session opened mid-copy on a single interrupted rename keeps one record for the photo', async () => {
    let caught = false
    for (let n = 1; n < 20; n++) {
      const d = new FakeDisk()
      d.canMove = false
      d.put('a.jpg', 'photo a', 5_000_000)
      let step = 0
      d.trap = () => ++step === n
      await rename(d, [op('a.jpg', 'b.jpg')]).catch(() => {})
      d.reboot()
      if (!d.files.has('a.jpg') || !d.files.has('b.jpg')) continue
      caught = true
      const { store } = await openDisk(d)
      expect(store.records.value).toHaveLength(1)
      store.setTaxon(store.records.value[0].id, 'Ithomia drymo')
      expect(await store.recover('finish')).toMatchObject({ failed: [] })
      await idle(store)
      expect(store.records.value).toHaveLength(1)
      expect(store.records.value[0]).toMatchObject({ path: 'b.jpg', review: { taxon: 'Ithomia drymo' } })
      break
    }
    expect(caught).toBe(true)
  })
})

describe('a photo replaced under its name', () => {
  it.each([
    ['another size', 'a longer photo than before', 5_000_000],
    ['the same size with another content', 'photo x', 9_000_000],
  ])('keeps its record and the decision, and is read again from the start (%s)', async (_, text, date) => {
    const disk = new FakeDisk()
    disk.put('a.jpg', 'photo a', 5_000_000)
    disk.put('b.jpg', 'photo b', 5_000_000)
    const { db, store, get } = await openDisk(disk)
    const id = store.session.value!.id
    for (const n of ['a.jpg', 'b.jpg']) store.setTaxon(n, 'Morpho menelaus')
    const wing: WingFound = { box: [0, 0, 1, 1], position: 'forewing_left', pDorsal: 1, pForewing: 1 }
    for (const n of ['a.jpg', 'b.jpg']) {
      Object.assign(get(n), {
        ai: answer('Morpho menelaus'), ocr: label({ catalogNumber: read('OLD-1') }), attributes: { side: 'dorsal', pDorsal: 1, wings: [wing], turn: 90 },
        museumSex: { tier: 'Estimated', sex: 'male', confidence: 0.9, reason: null, views: [n] }, morphometrics: { ruler: null, transparency: { status: 'ok', pct: 60, hyalineFrac: 1, iou: 1 } },
        colorCard: false, rotation: 90, scaleCaliper: { x1: 0, y1: 0, x2: 1, y2: 0, mm: 10 },
      })
      await db.saveEmbeddings(id, n, [{ modelId: 'bioclip25h', vector: [1, 0] }] as never)
    }
    await store.checkpoint()
    const saved = store.session.value!
    disk.put('a.jpg', text, date)
    vi.mocked(analyzePhoto).mockClear()

    const again = quiet(createCurateStore(db))
    await again.resume({ ...saved, handle: disk.dirHandle() })
    expect(await again.reconnectSaved()).toEqual({ missing: [], added: 0 })
    expect(again.records.value.map((r) => r.id)).toEqual(['a.jpg', 'b.jpg'])
    const [a, b] = again.records.value
    expect(a).toMatchObject({ path: null, size: text.length, lastModified: date, ai: null, ocr: null, attributes: null, museumSex: null, morphometrics: null, colorCard: null, scaleCaliper: null, rotation: 0, review: { taxon: 'Morpho menelaus', status: 'manual' } })
    expect(b).toMatchObject({ ai: { species: 'Morpho menelaus' }, ocr: { pack: 'envelope' }, attributes: { turn: 90 }, museumSex: { sex: 'male' }, rotation: 90 })
    await vi.waitFor(async () => expect(await Promise.all(vi.mocked(analyzePhoto).mock.calls.map(([f]) => (f as Blob).text()))).toEqual([text]))
    await idle(again)
    expect([...(await db.embeddings(id)).keys()]).toEqual(['b.jpg'])
  })
  it.each([['with', true], ['without', false]])('keeps everything read and set by hand when a copied folder only has new dates (%s a saved checksum)', async (_, known) => {
    const disk = new FakeDisk()
    disk.put('a.jpg', 'photo a', 5_000_000)
    const { db, store, get } = await openDisk(disk)
    await idle(store)
    expect(get('a.jpg').contentHash).toMatch(/^[0-9a-f]{64}$/)
    const work = { ocr: label({ catalogNumber: read('KEEP-1') }), scaleCaliper: { x1: 0, y1: 0, x2: 1, y2: 0, mm: 10 }, rotation: 90 as const }
    Object.assign(get('a.jpg'), work, known ? {} : { contentHash: null })
    store.setTaxon('a.jpg', 'Morpho menelaus')
    await store.checkpoint()
    disk.put('a.jpg', 'photo a', 9_000_000)
    vi.mocked(analyzePhoto).mockClear()
    const again = quiet(createCurateStore(db))
    await again.resume({ ...store.session.value!, handle: disk.dirHandle() })
    expect(await again.reconnectSaved()).toEqual({ missing: [], added: 0 })
    await idle(again)
    expect(again.byId.value.get('a.jpg')).toMatchObject({ ...work, lastModified: 9_000_000, dHash: '0123456789abcdef', review: { taxon: 'Morpho menelaus' } })
    expect(analyzePhoto).not.toHaveBeenCalled()
  })
  it('gives a new photo its own record when its name still belongs to a renamed one', async () => {
    const disk = new FakeDisk()
    disk.put('a.jpg', 'photo a')
    const { store } = await openDisk(disk)
    expect(await store.applyRename([op('a.jpg', 'b.jpg')])).toMatchObject({ done: 1 })
    disk.put('a.jpg', 'a new one')
    expect(await store.reconnectSaved()).toEqual({ missing: [], added: 1 })
    await idle(store)
    expect(store.records.value.map((r) => [r.id, r.path])).toEqual([['a.jpg', 'b.jpg'], ['a.jpg#2', 'a.jpg']])
    expect(await Promise.all(store.records.value.map((r) => store.fileOf(r.id)!.text()))).toEqual(['photo a', 'a new one'])
  })
})

// ---- files that come in ----

describe('photos and tables that come in', () => {
  const chosen = (paths: string[]) => paths.map((p) => Object.defineProperty(new File([p], p.split('/').at(-1)!, { lastModified: 7 }), 'webkitRelativePath', { value: p }))

  it('leaves the chosen folder out of every path, in any order of the files', async () => {
    const list = ['photos/a.JPG', 'photos/a.CR2', 'photos/b.JPG', 'photos/b.CR2', 'photos/wet/a.JPG', 'photos/wet/a.CR2']
    const src = filesFromInput(chosen(list))
    expect(src.name).toBe('photos')
    expect(src.files.map((f) => f.relativePath)).toEqual(list.map((p) => p.slice('photos/'.length)))
    expect(buildRecords(src.files).map((r) => [r.id, r.companions])).toEqual([['a.JPG', ['a.CR2']], ['b.JPG', ['b.CR2']], ['wet/a.JPG', ['wet/a.CR2']]])

    const store = quiet(createCurateStore(createCurateDb(memoryBackend())))
    await store.openFolder(src)
    await idle(store)
    expect(await store.reconnect(filesFromInput(chosen([...list].reverse())))).toEqual({ missing: [], added: 0 })
    await idle(store)
    expect(store.records.value.map((r) => r.id)).toEqual(['a.JPG', 'b.JPG', 'wet/a.JPG'])
  })
  it('keeps the species of the file name when the table names none', () => {
    const r = make('SPEC-1_Morpho_helenor_D.jpg')
    r.recorded = parseFileName(r.fileName)
    expect(r.recorded.scientificName).toBe('Morpho helenor')
    const rows = (text: string) => matchRows(parseMetadataTable(text).rows, [r]).matched.get(r.id)!
    expect(rows('filename,locality\nSPEC-1_Morpho_helenor_D.jpg,Tiputini\n')).toMatchObject({ scientificName: 'Morpho helenor', locality: 'Tiputini' })
    expect(rows('filename,scientificName\nSPEC-1_Morpho_helenor_D.jpg,\n').scientificName).toBe('Morpho helenor')
    expect(rows('filename,scientificName\nSPEC-1_Morpho_helenor_D.jpg,Morpho menelaus\n').scientificName).toBe('Morpho menelaus')
  })
})

// ---- ZIP parts ----

describe('ZIP parts that stand on their own', () => {
  const unzip = async (zip: Blob) => {
    const b = new Uint8Array(await zip.arrayBuffer())
    const v = new DataView(b.buffer)
    const out: Record<string, string> = {}
    for (let at = 0; v.getUint32(at, true) === 0x04034b50;) {
      const [size, name] = [v.getUint32(at + 18, true), v.getUint16(at + 26, true)]
      out[new TextDecoder().decode(b.subarray(at + 30, at + 30 + name))] = new TextDecoder().decode(b.subarray(at + 30 + name, at + 30 + name + size))
      at += 30 + name + size
    }
    return out
  }
  const collect = async (parts: AsyncGenerator<ZipPart>) => {
    const out: { part: ZipPart; files: Record<string, string> }[] = []
    for await (const part of parts) out.push({ part, files: await unzip(part.blob) })
    return out
  }
  /** What every part must hold: its own files in its own manifest, and a table with only their photos. */
  function check({ part, files }: { part: ZipPart; files: Record<string, string> }, cap: number) {
    expect(part.blob.size).toBeLessThanOrEqual(cap)
    const manifest = JSON.parse(files[Object.keys(files).find((n) => n.startsWith('manifest'))!]) as { part: number; table: string; files: { path: string; bytes: number }[] }
    const own = Object.keys(files).filter((n) => !/^(manifest|curate_dwc)/.test(n))
    expect(manifest.part).toBe(part.index + 1)
    expect(manifest.files.map((f) => f.path)).toEqual(own)
    expect(manifest.files.map((f) => f.bytes)).toEqual(own.map((n) => files[n].length))
    const [head, ...rows] = files[manifest.table].trim().split(/\r?\n/)
    return { own, names: rows.map((x) => x.split(',')[head.replace('\ufeff', '').split(',').indexOf('originalFileName')]) }
  }

  it('names a 600 MB file that fits in no part of 512 MB instead of going over the limit', async () => {
    const sized = (size: number) => ({ size }) as Blob
    const sizeOf = (c: BlobPart) => (c as Blob).size ?? (c as Uint8Array).byteLength
    const hooks = { crc: async () => 1, assemble: (chunks: BlobPart[]) => sized(chunks.reduce((n, c) => n + sizeOf(c), 0)) }
    const MB = 1024 ** 2
    // The second file is announced as small and turns out large.
    const entries = [{ path: 'big.tif', size: 600 * MB, open: () => sized(600 * MB) }, { path: 'grown.tif', size: MB, open: () => sized(513 * MB) }, ...[1, 2, 3].map((i) => ({ path: `${i}.jpg`, size: 200 * MB, open: () => sized(300 * MB) }))]
    const packed: string[][] = []
    const lists: PartLists = (files, part) => { packed[part.index] = files.map((f) => f.path); return [blobEntry('manifest.json', new Blob([partManifest(files, part, 't.csv')]))] }
    const parts: ZipPart[] = []
    for await (const p of zipParts(entries, lists, undefined, hooks)) parts.push(p)
    expect(parts.every((p) => p.blob.size <= ZIP_PART_BYTES)).toBe(true)
    expect(parts.at(-1)!.leftOut).toEqual([{ path: 'big.tif', bytes: 600 * MB }, { path: 'grown.tif', bytes: 513 * MB }])
    expect(packed).toEqual([['1.jpg'], ['2.jpg'], ['3.jpg']])
  })
  it('gives every part of an export its files, its manifest and the rows of just its photos', async () => {
    const disk = new FakeDisk()
    const names = Array.from({ length: 9 }, (_, i) => `p${i}.jpg`)
    for (const n of names) disk.put(n, 'x'.repeat(2000))
    disk.put('huge.jpg', 'x'.repeat(20_000))
    const store = quiet(createCurateStore(createCurateDb(memoryBackend())))
    await store.openFolder({ ...(await readFolder(disk.dirHandle())), handle: null })
    await idle(store)
    const cap = 12_000
    const parts = await collect(store.zipExport(buildRenameRows(store.records.value, '{original}', (r) => partsOf(r, 'reviewed')), true, cap))
    expect(parts.length).toBeGreaterThan(1)
    const seen = parts.map((p) => check(p, cap))
    expect(seen.flatMap((x) => x.own).sort()).toEqual(names)
    // The file that fits nowhere is reported, and still has its row once.
    expect(parts.at(-1)!.part.leftOut).toEqual([{ path: 'huge.jpg', bytes: 20_000 }])
    expect(seen.flatMap((x) => x.names).sort()).toEqual(['huge.jpg', ...names])
    for (const x of seen) expect(x.names.filter((n) => n !== 'huge.jpg').sort()).toEqual([...x.own].sort())
  })
  it('does the same for calibrated copies and wing masks', async () => {
    const drawn = { width: 0, height: 0, getContext: () => new Proxy({}, { get: (_, k) => (k === 'getImageData' || k === 'createImageData' ? (...a: number[]) => { const [w, hh] = a.slice(-2); return { width: w, height: hh, data: new Uint8ClampedArray(w * hh * 4) } } : () => {}), set: () => true }), toBlob: (done: (b: Blob) => void) => done(new Blob(['m'.repeat(2500)])) }
    vi.stubGlobal('createImageBitmap', async () => ({ width: 40, height: 30, close() {} }))
    const plain = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => (tag === 'canvas' ? { ...drawn } : plain(tag))) as never)
    const disk = new FakeDisk()
    const names = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']
    for (const n of names) disk.put(n, 'photo')
    const store = quiet(createCurateStore(createCurateDb(memoryBackend())))
    await store.openFolder({ ...(await readFolder(disk.dirHandle())), handle: null })
    await idle(store)
    const polygon: Point[] = [[0.1, 0.1], [0.4, 0.1], [0.4, 0.4]]
    for (const r of store.records.value) r.attributes = { side: 'dorsal', pDorsal: 1, turn: 0, wings: [{ box: [0.1, 0.1, 0.4, 0.4], position: 'forewing_left', pDorsal: 1, pForewing: 1, polygon }] }
    const cap = 12_000
    const parts = await collect(store.zipDerived('masks', cap))
    expect(parts.length).toBeGreaterThan(1)
    const seen = parts.map((p) => check(p, cap))
    expect(seen.flatMap((x) => x.own)).toHaveLength(8)
    for (const x of seen) expect(new Set(x.own.map((p) => p.replace(/^wing_masks\/(.)_.*$/, '$1.jpg')))).toEqual(new Set(x.names))
  })
})

// ---- one specimen, several photos ----

describe('the sex estimate of a specimen', () => {
  const SPECIES = 'Aphrissa godartiana'
  const OTHER = 'Morpho helenor'
  const TABLES: MuseumSexTables = {
    model: { aliases: {}, hard_abstain_genera: ['Mechanitis'], genus_vocab: { Aphrissa: 13, Morpho: 2 }, species_vocab: {}, prior: { species: {}, genus: {}, family: {}, global: 0.4 } },
    eligibility: { true_species: { estimated: { [SPECIES]: {}, [OTHER]: {} } } },
    calibration: { true_species: { a: 1, b: 0 }, t_estimated: 0.7 },
  }
  /** The model of these tests reads the chance of a female from the first number of a vector. */
  const vector = (female: number) => { const v = new Float32Array(1024); v[0] = female; v[1] = Math.sqrt(1 - female ** 2); return [...v] }
  async function open(list: SpecimenRecord[], females: Record<string, number>, wait: () => Promise<void> = async () => {}) {
    const ran: number[] = []
    const states = Object.fromEntries(CURATE_PACK_IDS.map((id) => [id, { installed: id === 'curate_museum_sex', missing: 0, total: 0, progress: null, error: null }]))
    const packs = { states, refresh: async () => {}, readJson: async (n: string) => ({ 'model.json': TABLES.model, 'eligibility.json': TABLES.eligibility, 'calibration.json': TABLES.calibration })[n] }
    const scheduler = {
      field: (job: () => Promise<unknown>) => job(), release() {},
      run: async (_: string, { input }: { input: MuseumSexInput }) => {
        ran.push(input.views)
        await wait()
        return Float32Array.from({ length: input.views }, (_x, i) => input.x[(i * input.x.length) / input.views])
      },
    }
    const db = createCurateDb(memoryBackend())
    const session: CurateSession = { id: 's', name: 'S', mode: 'files', handle: null, createdAt: '', updatedAt: '', total: list.length, reviewed: 0 }
    await db.saveSession(session)
    await db.saveRecords('s', list)
    for (const [id, p] of Object.entries(females)) await db.saveEmbeddings('s', id, [{ modelId: 'bioclip25h', vector: vector(p) }] as never)
    const store = createCurateStore(db, { packs: packs as never, scheduler: scheduler as never })
    await store.resume(session)
    return { store, ran, states, sex: (id: string) => store.byId.value.get(id)!.museumSex }
  }
  const pair = (recorded: Partial<SpecimenRecord['recorded']> = {}) => ['a_D.jpg', 'a_V.jpg'].map((n) => make(n, { ai: answer(SPECIES), dHash: '0' }, { catalogNumber: 'SPEC-1', ...recorded }))

  it.each(['the species changes', 'the check is withdrawn'])('is gone at once when %s, with the pack switched off or removed', async (what) => {
    for (const off of ['switched off', 'removed']) {
      const { store, states, sex } = await open(pair({ sex: 'male' }), { 'a_D.jpg': 0.95, 'a_V.jpg': 0.95 })
      store.acceptAi('a_D.jpg')
      store.setVerified('a_D.jpg', true)
      await vi.waitFor(() => expect(sex('a_D.jpg')).toMatchObject({ tier: 'Estimated', sex: 'female' }))
      const r = store.byId.value.get('a_D.jpg')!
      expect(r.sexMismatch).toMatchObject({ recorded: 'male', predicted: 'female' })
      if (off === 'removed') states.curate_museum_sex.installed = false
      else store.modules.museumSex = false
      if (what === 'the species changes') store.setTaxon('a_D.jpg', OTHER)
      else store.setVerified('a_D.jpg', false)
      // No waiting here: this holds in the same step.
      expect([r.museumSex, r.sexMismatch], off).toEqual([null, null])
      store.modules.museumSex = true
    }
  })
  it('is not written when the other photo was decided while the model ran', async () => {
    let release!: () => void
    const gate = new Promise<void>((ok) => { release = ok })
    const { store, ran, sex } = await open(pair(), { 'a_D.jpg': 0.95, 'a_V.jpg': 0.95 }, () => gate)
    store.setTaxon('a_V.jpg', SPECIES)
    store.setTaxon('a_D.jpg', SPECIES)
    await vi.waitFor(() => expect(ran.length).toBeGreaterThan(0))
    store.setTaxon('a_V.jpg', OTHER)
    release()
    // Now two animals under one number, each with only its own photo behind the estimate.
    await vi.waitFor(() => expect([sex('a_D.jpg')?.views, sex('a_V.jpg')?.views]).toEqual([['a_D.jpg'], ['a_V.jpg']]))
  })
  it('pools both sides by the number on the label, and stays silent when they contradict each other', async () => {
    const seen = (value: string) => ({ ai: answer(SPECIES), dHash: '0', ocr: label({ catalogNumber: read(value) }) })
    const { store, ran, sex } = await open([make('x1.jpg', seen('QCAZ-7')), make('x2.jpg', seen('qcaz-7')), make('y.jpg', seen('QCAZ-8'))], { 'x1.jpg': 0.95, 'x2.jpg': 0.05, 'y.jpg': 0.95 })
    // Only one side is verified. The other still has its say.
    store.setTaxon('x1.jpg', SPECIES)
    await vi.waitFor(() => expect(sex('x1.jpg')).toMatchObject({ tier: 'Abstain', sex: null, reason: 'lowConfidence', views: ['x1.jpg', 'x2.jpg'] }))
    expect(sex('x1.jpg')!.confidence).toBeLessThan(0.7)
    store.setTaxon('x2.jpg', SPECIES)
    await vi.waitFor(() => expect(sex('x2.jpg')).toMatchObject({ tier: 'Abstain', sex: null }))
    expect([sex('x1.jpg')!.sex, sex('x2.jpg')!.sex]).toEqual([null, null])
    expect(ran.every((n) => n === 2)).toBe(true)
    // Another number is another animal.
    store.setTaxon('y.jpg', SPECIES)
    await vi.waitFor(() => expect(sex('y.jpg')).toMatchObject({ tier: 'Estimated', sex: 'female', views: ['y.jpg'] }))
    // Verified as another species, that photo cannot be of the same animal.
    store.setTaxon('x2.jpg', OTHER)
    await vi.waitFor(() => expect(sex('x1.jpg')).toMatchObject({ tier: 'Estimated', sex: 'female', views: ['x1.jpg'] }))
  })
  it('asks for the vector of the large model when only the small one has read a verified photo', async () => {
    const [had, oom] = [packSnapshot.value, fullOomTripped.value]
    const run = vi.spyOn(packManager.engine, 'runLocalInference').mockImplementation(async ({ kind }) => ({
      source: 'local', modelKind: kind, modelVersion: 'x', scope: 'whole', fullLeaves: [[SPECIES, 0.9]], leafDistributionComplete: true, wingBox: null, boxes: [], cropStatus: 'whole', ms: 1,
      embeddings: [{ modelId: kind === 'full' ? 'bioclip25h' : 'dinov2s', vector: Float32Array.from(vector(0.95)) }],
    }) as never)
    try {
      packSnapshot.value = { ...had, models: { ...had.models, small: true, full: true } }
      fullOomTripped.value = false
      const list = [...pair(), make('ithomiine.jpg', { ai: answer('Mechanitis polymnia'), dHash: '0' }), make('unchecked.jpg', { ai: answer(SPECIES), dHash: '0' })].map((r) => ({ ...r, colorCard: false as const, morphometrics: { ruler: null, transparency: { status: 'abstain' as const, reason: 'noWings' as const } } }))
      const { store, sex } = await open(list, {})
      await store.reconnect({ name: 'S', handle: null, files: list.map((r) => ({ relativePath: r.id, file: new File(['x'], r.fileName, { lastModified: 1 }) })) })
      await store.runBatch()
      expect(store.pendingIds.value).toEqual([])
      expect(run).not.toHaveBeenCalled()
      store.setTaxon('ithomiine.jpg', 'Mechanitis polymnia')
      store.setTaxon('a_D.jpg', SPECIES)
      expect(store.pendingIds.value).toEqual(['a_D.jpg', 'a_V.jpg'])
      await store.runBatch()
      expect(run.mock.calls.map(([q]) => q.kind)).toEqual(['full', 'full'])
      expect(sex('a_D.jpg')).toMatchObject({ tier: 'Estimated', sex: 'female', views: ['a_D.jpg', 'a_V.jpg'] })
      expect(store.pendingIds.value).toEqual([])
    } finally {
      packSnapshot.value = had
      fullOomTripped.value = oom
    }
  })
})

// ---- turns ----

describe('turned photos', () => {
  it('needs three wings before a camera may turn a photo without asking', () => {
    const p = (id: string, over: Partial<TurnInput> = {}): TurnInput => ({ id, wings: null, label: null, landscape: true, orientation: 1, camera: 'A', ...over })
    const votes = ['a', 'b', 'd'].map((id) => p(id, { wings: 180, wingCount: 4 }))
    const plan = planTurns([...votes, p('three', { wingCount: 3 }), p('two', { wingCount: 2 }), p('none', { wingCount: 0 }), p('unread')])
    expect(['three', 'two', 'none', 'unread'].map((id) => plan.get(id))).toEqual([true, false, false, false].map((sure) => ({ turn: 180, by: 'camera', sure })))
  })
  it('leaves a photo with two wings alone when all turns are accepted, unless its label is sure', async () => {
    const wing: WingFound = { box: [0, 0, 1, 1], position: null, pDorsal: 1, pForewing: 1 }
    const exif = { gps: null, takenAt: null, make: 'Canon', model: 'R5', orientation: 1 as const }
    const turned = (id: string, n: number, turn: 0 | 180 | null, over: Partial<SpecimenRecord> = {}) => make(id, { exif, attributes: { side: 'unsure', pDorsal: null, wings: Array.from({ length: n }, () => wing), turn }, ...over })
    const db = createCurateDb(memoryBackend())
    const session: CurateSession = { id: 's', name: 'S', mode: 'files', handle: null, createdAt: '', updatedAt: '', total: 0, reviewed: 0 }
    await db.saveSession(session)
    await db.saveRecords('s', [turned('1.jpg', 4, 180), turned('2.jpg', 4, 180), turned('3.jpg', 4, 180), turned('three.jpg', 3, null), turned('two.jpg', 2, null), turned('label.jpg', 2, null, { ocr: label({ turn: 180, turnSure: true }) })])
    const store = createCurateStore(db)
    await store.resume(session)
    expect(store.byId.value.get('two.jpg')!.suggestedTurn).toMatchObject({ turn: 180, sure: false })
    store.acceptTurns()
    expect(Object.fromEntries(store.records.value.map((r) => [r.id, r.rotation]))).toEqual({ '1.jpg': 180, '2.jpg': 180, '3.jpg': 180, 'three.jpg': 180, 'two.jpg': 0, 'label.jpg': 180 })
  })

  /** Two mirrored clear wings, one over white and one over black. */
  function clearwing(): { img: Rgba; wings: WingFound[] } {
    const [W, H] = [900, 600]
    const lin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)
    const enc = (l: number) => 255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055)
    const img = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) }
    for (let i = 0; i < W * H; i++) { const v = i % W < 450 ? 235 : 20; img.data.set([v, v, v, 255], i * 4) }
    const left: Point[] = [[430, 280], [240, 120], [150, 160], [170, 300], [420, 330]]
    const wings = ([['forewing_left', left], ['forewing_right', left.map(([x, y]) => [W - x, y])]] as ['forewing_left' | 'forewing_right', Point[]][]).map(([position, pts]) => {
      const mask = fillPolygon(pts, W, H)
      for (let i = 0; i < mask.length; i++) if (mask[i]) { const v = enc(0.05 + 0.49 * lin(img.data[i * 4])); img.data.set([v, v, v], i * 4) }
      return { ...maskShape(mask, W, 0, 0, W, H)!, position, box: [0, 0, 1, 1] as [number, number, number, number], pDorsal: 1, pForewing: 1 }
    })
    return { img, wings }
  }
  it.each([90, 180, 270])('reads the transparency of a photo that needs a turn of %i as if it stood upright', (turn) => {
    const { img, wings } = clearwing()
    const lying = { img: turnImage(img, 360 - turn), wings: wings.map((w) => turnWing(w, 360 - turn)) }
    const t = measurePhoto(lying.img, lying.wings, null, lying.img.width, turn).transparency
    if (t.status !== 'ok') throw new Error(t.reason)
    expect(Math.abs(t.pct - 70)).toBeLessThan(1.5)
    if (turn !== 180) expect(measurePhoto(lying.img, lying.wings, null, lying.img.width).transparency.status).toBe('abstain')
  })

  /** A JPEG with nothing but an Orientation tag. */
  const jpeg = (orientation: number) => {
    const t = new Uint8Array(40)
    const v = new DataView(t.buffer)
    v.setUint16(0, 0x4949); v.setUint16(2, 42, true); v.setUint32(4, 8, true); v.setUint16(8, 1, true)
    v.setUint16(10, 0x112, true); v.setUint16(12, 3, true); v.setUint32(14, 1, true); v.setUint16(18, orientation, true)
    return Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, t.length + 8, ...new TextEncoder().encode('Exif\0\0'), ...t, 0xff, 0xda, 0, 2, 9, 9, 0xff, 0xd9])
  }
  const orientation = async (disk: FakeDisk, name: string) => (await readOrientationSlot(await disk.fileHandle(name).getFile()))!.value
  it('forgets what was measured across the old left and right once the file is turned', async () => {
    const disk = new FakeDisk()
    disk.put('a.jpg', jpeg(1))
    disk.put('b.jpg', jpeg(1))
    const { store, get } = await openDisk(disk)
    for (const id of ['a.jpg', 'b.jpg']) get(id).morphometrics = { ruler: null, transparency: { status: 'ok', pct: 65, hyalineFrac: 1, iou: 0.9 } }
    store.rotate('a.jpg', 90)
    expect(await store.applyRotations()).toMatchObject({ rotated: ['a.jpg'], failed: [] })
    expect(await orientation(disk, 'a.jpg')).toBe(6)
    expect([get('a.jpg').morphometrics, get('b.jpg').morphometrics?.transparency.status]).toEqual([null, 'ok'])
    await idle(store)
  })
  it('takes a turn back only in the photo that was turned, although a new one had its name', async () => {
    const disk = new FakeDisk()
    disk.put('A.jpg', jpeg(1))
    const m = toolsOf(disk)
    await m.rotate([{ recordId: 'A.jpg', path: 'A.jpg', companions: [], clockwise: 90 }])
    await rename(disk, [op('A.jpg', 'B.jpg')])
    disk.put('A.jpg', jpeg(6))
    expect(await toolsOf(disk).undoRotations()).toMatchObject({ done: 1, failed: [], recordIds: ['A.jpg'] })
    expect([await orientation(disk, 'B.jpg'), await orientation(disk, 'A.jpg')]).toEqual([1, 6])
  })
})

// ---- duplicates ----

describe('duplicates among thousands of photos', () => {
  const hex = (bits: number[]) => Array.from({ length: 16 }, (_, i) => parseInt(bits.slice(i * 4, i * 4 + 4).join(''), 2).toString(16)).join('')
  function random(seed: number) {
    let s = seed
    return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648)
  }
  /** Specimens in the same pose on the same backdrop: hashes a few bits apart, and only the cells on the wings differ. */
  function drawer(n: number, rnd: () => number): MatchInput[] {
    const pose = Array.from({ length: 64 }, () => (rnd() < 0.5 ? 0 : 1))
    const shade = Array.from({ length: 216 }, () => 60 + Math.floor(rnd() * 120))
    return Array.from({ length: n }, (_, i) => make(`p${i}.jpg`, {
      dHash: hex(pose.map((b) => (rnd() < 0.05 ? 1 - b : b))),
      colors: shade.map((v, k) => Math.round(v + rnd() * (k % 72 < 16 ? 12 : 1)).toString(16).padStart(2, '0')).join(''),
      exif: { gps: null, takenAt: new Date(1_750_000_000_000 + i * 30_000).toISOString().slice(0, 19), make: '', model: '', orientation: 1 },
    }, { catalogNumber: i % 3 ? '' : `S-${Math.floor(i / 6)}`, side: i % 2 ? 'ventral' : 'dorsal' }))
  }
  const members = (g: { members: string[] }[]) => g.map((x) => [...x.members].sort().join(' ')).sort()

  it('searches 5,000 photos of the same pose in less than a second', () => {
    const list = drawer(4990, random(7))
    // Ten files are copies of a photo far away in the list.
    const copies = Array.from({ length: 10 }, (_, i) => make(`copy${i}.jpg`, { dHash: list[i * 400].dHash, colors: list[i * 400].colors }))
    const all = [...list, ...copies]
    const times: number[] = []
    // The best of three, because the computer may be busy with something else.
    for (let round = 0; round < 3; round++) {
      const start = performance.now()
      const found = members(findDuplicates(all))
      times.push(performance.now() - start)
      for (let i = 0; i < 10; i++) expect(found.some((g) => g.split(' ').includes(`copy${i}.jpg`) && g.split(' ').includes(`p${i * 400}.jpg`))).toBe(true)
    }
    expect(Math.min(...times)).toBeLessThan(1000)
  })
  it('finds exactly the groups that comparing every pair finds', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const list = drawer(160, random(seed))
      const up = list.map((_, i) => i)
      const root = (i: number): number => (up[i] === i ? i : (up[i] = root(up[i])))
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if (isDuplicate(list[i], list[j], () => undefined)) up[root(i)] = root(j)
      const groups = new Map<number, string[]>()
      list.forEach((r, i) => groups.set(root(i), [...(groups.get(root(i)) ?? []), r.id]))
      expect(members(findDuplicates(list)), `round ${seed}`).toEqual(members([...groups.values()].filter((g) => g.length > 1).map((m) => ({ members: m }))))
    }
  })
})

// ---- what the curator sees ----

describe('names and conflicts on screen', () => {
  let app: App | null = null
  let store: CurateStore
  const $ = <T extends Element = HTMLElement>(q: string) => document.querySelector<T>(q)
  const mount = async (view: Component, props: Record<string, unknown>) => {
    app = createApp({ render: () => h(view, props) })
    app.mount(document.body.appendChild(document.createElement('div')))
    await nextTick()
    await nextTick()
  }
  const inspect = async (...list: SpecimenRecord[]) => {
    store.records.value = list
    for (const r of list) store.thumbUrls.set(r.id, 'blob:photo')
    await mount(InspectorPanel, { store, ids: list.map((r) => r.id), start: list[0].id })
  }
  const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent!.includes(text))
  beforeEach(() => { store = quiet(createCurateStore(createCurateDb(memoryBackend()))) })
  afterEach(() => { app?.unmount(); app = null })

  it('keeps with K a species that only the label names', async () => {
    await inspect(make('a.jpg', { ai: answer('Morpho menelaus'), ocr: label({ scientificName: read('Morpho helenor') }) }))
    expect(button(curateEn.keepLabel)!.disabled).toBe(false)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }))
    await nextTick()
    expect(store.records.value[0].review).toMatchObject({ status: 'kept_label', taxon: 'Morpho helenor' })
  })

  it('says that label and AI agree only for the same species', () => {
    const verdict = (recorded: string, ai: AiPrediction, known = true, over: Partial<SpecimenRecord> = {}) => labelVerdict(make('a.jpg', { ai, ...over }, { scientificName: recorded }), () => known)
    expect(verdict('Morpho helenor', answer('Morpho helenor'))).toBe('agree')
    expect(verdict('Morpho helenor peleides', answer('Morpho helenor'))).toBe('agree')
    expect(verdict('Morpho incognita', answer('Morpho helenor'), false)).toBe('outside')
    expect(verdict('Morpho', answer('Morpho helenor'))).toBe('genus')
    expect(verdict('Morpho helenor', { ...answer('Morpho'), species: null } as AiPrediction)).toBe('genus')
    expect(verdict('', answer('Morpho helenor'))).toBeNull()
    expect(verdict('Morpho helenor', answer('Morpho menelaus'), true, { mismatch: { level: 'species', recorded: 'Morpho helenor', predicted: 'Morpho menelaus', p: 0.9 } })).toBe('disagree')
  })
  it('marks a name that cannot be compared in neutral, in both languages', async () => {
    // The names of the model come from the opened session.
    await store.openFolder({ name: 'x', handle: null, files: [{ relativePath: 'x.jpg', file: new File(['x'], 'x.jpg') }] })
    await idle(store)
    expect(store.known('Morpho incognita')).toBe(false)
    await inspect(make('a.jpg', { ai: answer('Morpho helenor') }, { scientificName: 'Morpho incognita' }))
    const line = () => $('.insp__verdict-line')!
    const colours = () => $('.insp__verdict')!.className
    expect(line().textContent).toContain('Recorded name outside model list')
    expect([line().classList.contains('is-neutral'), /card--(ok|danger)/.test(colours())]).toEqual([true, false])
    currentLocale.value = 'es'
    await nextTick()
    expect(line().textContent).toContain('Nombre fuera del modelo')
    currentLocale.value = 'en'
    store.records.value[0].recorded.scientificName = 'Morpho helenor'
    await nextTick()
    expect([line().textContent!.trim(), line().classList.contains('is-neutral'), colours().includes('card--ok')]).toEqual([curateEn.agree, false, true])
  })

  it('shows the other side and the label with the photo, not at the end of the panel', async () => {
    // The sizes themselves are measured in a browser, in tests/e2e/curate-layout.mjs.
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: !q.includes('max-width'), media: q, addEventListener() {}, removeEventListener() {} }))
    await inspect(make('a_D.jpg', { ai: answer('Morpho helenor'), dvPartner: 'a_V.jpg', ocr: label({ catalogNumber: read('X-1'), locality: read('Yasuni') }) }, { side: 'dorsal' }), make('a_V.jpg', { dvPartner: 'a_D.jpg' }, { side: 'ventral' }))
    expect($('.insp__related .insp__thumb')).not.toBeNull()
    expect($('.insp__panel .insp__thumb')).toBeNull()
    expect($('.insp__below .label__fields')?.textContent).toContain('Yasuni')
    expect($('.insp__panel .label__fields')).toBeNull()
  })

  const LABEL = { level: 'species' as const, recorded: 'Morpho helenor', predicted: 'Morpho menelaus', p: 0.9 }
  it.each([
    ['sex', { sexMismatch: { recorded: 'male' as const, predicted: 'female' as const, source: 'ai' as const } }],
    ['label', { ocrMismatch: LABEL }],
    ['species', { mismatch: LABEL }],
  ] as ['sex' | 'label' | 'species', Partial<SpecimenRecord>][])('keeps a photo with an open conflict (%s) in Needs Review and says why on its card', async (kind, over) => {
    const r = make('a.jpg', { ai: answer('Morpho menelaus'), ...over }, { scientificName: kind === 'label' ? '' : 'Morpho helenor' })
    expect([toneOf(r), needsReview(r)]).toEqual(['danger', true])
    await mount(SpecimenCard, { record: r, alike: 1 })
    expect($('.fact-box .spec-card__why')!.textContent!.trim()).toBe({ sex: 'Sex mismatch', label: 'Label vs AI', species: 'Species mismatch' }[kind])
  })
  it('closes a sex conflict only when the curator dismisses it, not with a decision on the name', async () => {
    const r = () => store.records.value[0]
    await inspect(make('a.jpg', { ai: answer('Morpho helenor'), ocr: label({ sex: read('female') }) }, { scientificName: 'Morpho helenor', sex: 'male' }))
    store.acceptAi('a.jpg')
    await nextTick()
    expect(r().sexMismatch).toMatchObject({ recorded: 'male', predicted: 'female', source: 'ocr' })
    expect([toneOf(r()), needsReview(r())]).toEqual(['danger', true])
    const dismiss = $<HTMLButtonElement>(`button[aria-label="${curateEn.dismissMismatch}"]`)!
    dismiss.click()
    await nextTick()
    expect([toneOf(r()), needsReview(r())]).toEqual(['ok', false])
    // Another reading is another conflict.
    r().sexMismatch = { recorded: 'female', predicted: 'male', source: 'ai' }
    expect(needsReview(r())).toBe(true)
  })
  it('closes a conflict with the label once the name is decided, and opens it again when that is undone', () => {
    store.records.value = [make('a.jpg', { ai: answer('Morpho menelaus'), ocr: label({ scientificName: read('Morpho helenor') }), ocrMismatch: LABEL })]
    const r = store.records.value[0]
    store.keepLabel('a.jpg')
    expect([r.ocrMismatch !== null, toneOf(r), needsReview(r)]).toEqual([true, 'ok', false])
    store.undoDecision('a.jpg')
    expect([toneOf(r), needsReview(r)]).toEqual(['danger', true])
  })
})
