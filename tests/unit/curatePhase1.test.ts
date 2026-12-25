// @vitest-environment jsdom
import { execFile } from 'node:child_process'
import { File as NodeFile } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { createApp, h, nextTick, type App } from 'vue'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCurateManifest, curateOwnership, type GraphBundle } from '../../scripts/curate-graph'
import { measureShell } from '../../scripts/shell-budget.mjs'
import { isDataJsonFile } from '../../scripts/verify-compliance.mjs'
import CurateWorkbench from '../../src/curate/CurateWorkbench.vue'
import { curateEn, curateEs, auditStrings } from '../../src/curate/i18n'
import { matchRows, parseDelimited, parseFileName, parseMetadataTable } from '../../src/curate/io/csvImport'
import { sha256Hex } from '../../src/lib/inference/sha256'
import { createCurateOfflineCache } from '../../src/curate/io/curateOfflineCache'
import { DEMO_SPECIMENS, demoPrediction } from '../../src/curate/io/demoDataset'
import { auditReportHtml, EXPORT_COLUMNS, toDelimited } from '../../src/curate/io/exports'
import { buildRecords, reconcile } from '../../src/curate/io/folderAccess'
import { readExifFacts } from '../../src/curate/io/orientation'
import { extractEmbeddedJpeg, isRawName, isViewableJpeg } from '../../src/curate/io/rawPreview'
import { analyzePhoto, createDecodeQueue, createThumbCache, orientationMatrix, type PhotoAnalysis } from '../../src/curate/io/thumbnailStream'
import { createBatchRunner, detectMismatch } from '../../src/curate/pipeline/curateBatch'
import { colorDistance, dHashFromGray, findDuplicates, findDvPairs, hamming, sameModelCosine } from '../../src/curate/pipeline/embeddings'
import { measureQc, qcIssues } from '../../src/curate/pipeline/qcFlags'
import { createCurateDb, memoryBackend } from '../../src/curate/store/curateDb'
import { createCurateStore, type CurateStore } from '../../src/curate/store/curateStore'
import { newRecord, type SpecimenRecord, type TaggedEmbedding } from '../../src/curate/types'
import { setLocale } from '../../src/i18n'
import { curateBusy } from '../../src/lib/appState'
import { createOfflineEngine } from '../../src/lib/inference/offlineEngine'
import { modelPacks, PACKS_CACHE, rolesForModelPack, rolesHeldByOthers } from '../../src/lib/inference/publicModels'
import type { RawInferenceOutput } from '../../src/lib/inference/types'
import measured from './fixtures/curateDemoMeasured.json'

/** jsdom draws nothing, so photos get the numbers the same code measured in Chromium. */
const demoNumbers = measured as Record<string, { sharpness: number; blownFraction: number; brightP95: number; dHash: string; colors: string }>

vi.mock('../../src/curate/io/thumbnailStream', async (original) => {
  const real = await original<typeof import('../../src/curate/io/thumbnailStream')>()
  return { ...real, analyzePhoto: vi.fn() }
})
vi.mock('../../src/curate/io/demoDataset', async (original) => {
  const real = await original<typeof import('../../src/curate/io/demoDataset')>()
  return {
    ...real,
    createDemoFiles: async () => real.DEMO_SPECIMENS.map((d, i) => ({ file: new File(['x'], d.file, { type: 'image/jpeg', lastModified: i }), relativePath: d.file })),
  }
})

const analyzed = vi.mocked(analyzePhoto)
function analysisOf(file: File): PhotoAnalysis {
  const { dHash, colors, ...qc } = demoNumbers[file.name] ?? demoNumbers['DEMO-001_D.jpg']
  return {
    thumb: new Blob(['thumb']), width: 960, height: 720, dHash, colors, forAi: null,
    exif: { gps: null, takenAt: null, make: '', model: '', orientation: 1 }, qc: { ...qc, issues: qcIssues(qc) },
  }
}

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) {
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()
  }
}
const record = (id: string, over: Partial<SpecimenRecord> = {}, recorded: Partial<SpecimenRecord['recorded']> = {}): SpecimenRecord => {
  const r = newRecord({ file: { name: id, size: 1, lastModified: 1 } as File, relativePath: id }, 'image')
  return { ...r, ...over, recorded: { ...r.recorded, ...recorded } }
}
const vec = (modelId: TaggedEmbedding['modelId'], ...v: number[]): TaggedEmbedding => {
  const n = Math.hypot(...v)
  return { modelId, vector: Float32Array.from(v, (x) => x / n) }
}
function memoryCaches() {
  const boxes = new Map<string, Map<string, Response>>()
  const url = (r: RequestInfo | URL) => String(r instanceof Request ? r.url : r)
  return {
    boxes,
    async open(name: string) {
      const box = boxes.get(name) ?? new Map<string, Response>()
      boxes.set(name, box)
      return {
        match: async (r: RequestInfo | URL) => box.get(url(r))?.clone(),
        put: async (r: RequestInfo | URL, res: Response) => void box.set(url(r), res),
        delete: async (r: RequestInfo | URL) => box.delete(url(r)),
        keys: async () => [...box.keys()].map((u) => ({ url: u })),
      }
    },
  }
}

beforeEach(() => {
  analyzed.mockReset()
  analyzed.mockImplementation(async (f) => analysisOf(f as File))
  vi.stubGlobal('File', NodeFile)
  vi.stubGlobal('scrollTo', vi.fn())
  URL.createObjectURL = vi.fn(() => `blob:${Math.random()}`)
  URL.revokeObjectURL = vi.fn()
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    try {
      return new Response(readFileSync(resolve(__dirname, '../../public', String(input).replace(/^.*?data\//, 'data/'))))
    } catch {
      return new Response('', { status: 404 })
    }
  })
})
afterEach(() => {
  setLocale('en')
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------- build
describe('Field Mode stays lean', () => {
  const root = resolve(__dirname, '../..')
  /** Release 1d09a91, before Curate existed. */
  const BEFORE = { boot: 166_092, critical: 2_782_879, optional: 837_074 }
  let dist = ''
  beforeAll(async () => {
    dist = mkdtempSync(join(tmpdir(), 'curate-build-'))
    await promisify(execFile)(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'], {
      cwd: root, env: { ...process.env, NODE_ENV: 'production', VITEST: '' },
    })
  }, 90_000)
  afterAll(() => { if (dist.startsWith(join(tmpdir(), 'curate-build-'))) rmSync(dist, { recursive: true }) })

  it('keeps every Curate file out of both offline lists and out of the first load', () => {
    const shell = measureShell(dist)
    const manifest = JSON.parse(readFileSync(join(dist, 'curate/manifest.json'), 'utf8')) as ReturnType<typeof buildCurateManifest>
    const curate = manifest.files.map((f) => f.path)
    expect(curate.some((f) => f.endsWith('.js'))).toBe(true)
    expect(curate.some((f) => f.endsWith('.css'))).toBe(true)
    const listed = [...shell.critical.files, ...shell.optional.files]
    expect(listed.filter((f) => curate.includes(f) || /curate/i.test(f))).toEqual([])
    expect(shell.boot.files.filter((f) => curate.includes(f))).toEqual([])
    // Nothing falls between the two: a file in neither list would break Field Mode or Curate offline.
    const built = readdirSync(join(dist, 'assets')).filter((f) => !f.endsWith('.gz')).map((f) => `assets/${f}`)
    expect(built.filter((f) => !listed.includes(f) && !curate.includes(f))).toEqual([])
    for (const f of manifest.files) {
      const data = readFileSync(join(dist, f.path))
      expect(f).toMatchObject({ bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') })
    }
  })

  it('stays inside the size budget', () => {
    const shell = measureShell(dist)
    expect(shell.boot.gzipBytes - BEFORE.boot).toBeLessThanOrEqual(2_000)
    expect(shell.critical.wireBytes - BEFORE.critical).toBeLessThanOrEqual(3_000)
    expect(shell.optional.files).toHaveLength(91)
    expect(shell.optional.wireBytes).toBe(BEFORE.optional)
  })

  it('ships no specimen photo with the workbench', () => {
    expect(readdirSync(join(root, 'public/curate')).filter((f) => !f.endsWith('.json'))).toEqual([])
  })
})

describe('chunk ownership comes from the module graph', () => {
  const chunk = (fileName: string, over: Partial<GraphBundle[string]> = {}) => ({ type: 'chunk' as const, fileName, code: '', imports: [], dynamicImports: [], ...over })
  const bundle: GraphBundle = {
    'index.js': chunk('index.js', { isEntry: true, imports: ['shared.js'], dynamicImports: ['map.js', 'odd-name.js'], code: 'new Worker("field.worker.js")' }),
    'shared.js': chunk('shared.js'),
    'map.js': chunk('map.js'),
    'odd-name.js': chunk('odd-name.js', {
      facadeModuleId: '/app/src/curate/CurateWorkbench.vue', imports: ['shared.js', 'vendor.js'], code: 'x("lab.worker.js")',
      viteMetadata: { importedCss: new Set(['odd.css']) },
    }),
    'vendor.js': chunk('vendor.js'),
    'odd.css': { type: 'asset', fileName: 'odd.css', source: '' },
    'field.worker.js': { type: 'asset', fileName: 'field.worker.js', source: '' },
    'lab.worker.js': { type: 'asset', fileName: 'lab.worker.js', source: 'import "./deep.js"' },
    'deep.js': { type: 'asset', fileName: 'deep.js', source: '' },
  }
  it('takes vendor chunks, styles and workers only Curate uses, and leaves shared code alone', () => {
    const { curateExclusive, fieldReachable } = curateOwnership(bundle)
    expect([...curateExclusive].sort()).toEqual(['deep.js', 'lab.worker.js', 'odd-name.js', 'odd.css', 'vendor.js'])
    expect([...fieldReachable].sort()).toEqual(['field.worker.js', 'index.js', 'map.js', 'shared.js'])
  })
  it('gives tables an address with their checksum, and changes the set hash when only a table changes', () => {
    const files: Record<string, string> = { 'assets/a.js': 'a', 'curate/names.json': '{"v":1}' }
    const read = (p: string) => Buffer.from(files[p])
    const one = buildCurateManifest([...Object.keys(files), 'curate/manifest.json'], read)
    expect(one.files.map((f) => f.url)).toEqual(['assets/a.js', `curate/names.json?v=${one.files[1].sha256.slice(0, 12)}`])
    files['curate/names.json'] = '{"v":2}'
    const two = buildCurateManifest(Object.keys(files), read)
    expect(two.manifestHash).not.toBe(one.manifestHash)
    expect(two.files[0]).toEqual(one.files[0])
  })
  it('scans Curate tables for private columns too', () => {
    expect(['curate/names.json', 'curate/names.json.gz', 'data/x.json'].every(isDataJsonFile)).toBe(true)
    expect(isDataJsonFile('assets/curate.js')).toBe(false)
  })
})

describe('offline copy of the workbench', () => {
  const base = 'http://localhost/app/'
  function site(files: Record<string, string>) {
    const caches = memoryCaches()
    const requests: string[] = []
    const order: string[] = []
    const state = { files, offline: false }
    const manifest = () => buildCurateManifest(Object.keys(state.files), (p) => Buffer.from(state.files[p]))
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const rel = String(input).slice(base.length)
      requests.push(rel)
      if (state.offline) throw new TypeError('offline')
      if (rel === 'curate/manifest.json') return new Response(JSON.stringify(manifest()), { headers: { 'content-type': 'application/json' } })
      const body = state.files[rel.split('?')[0]]
      return body === undefined ? new Response('', { status: 404 }) : new Response(body)
    }) as typeof fetch
    const open = async (name: string) => {
      const c = await caches.open(name)
      return { ...c, put: async (r: string, res: Response) => { order.push(r.slice(base.length)); return c.put(r, res) } }
    }
    const make = (runningUrl?: string) => createCurateOfflineCache({ baseUrl: base, cacheStorage: { open } as unknown as CacheStorage, fetchImpl, runningUrl })
    const kept = () => [...(caches.boxes.get(PACKS_CACHE)?.keys() ?? [])].map((u) => u.slice(base.length)).sort()
    return { state, requests, order, make, kept, manifest }
  }

  it('stores checked files first and the installed list last, never the manifest address', async () => {
    const s = site({ 'assets/curate-a.js': 'one', 'curate/names.json': '{"v":1}' })
    expect(await s.make().sync()).toBe('updated')
    expect(s.order.at(-1)).toBe('curate/installed-manifest.json')
    expect(s.kept()).not.toContain('curate/manifest.json')
    expect(s.kept()).toContain(s.manifest().files[1].url)
    expect(s.kept()).not.toContain('curate/names.json')
    expect(await s.make().sync()).toBe('ready')
  })

  it('keeps the isolation policy of the server, without which an isolated page refuses the saved worker', async () => {
    const body = new TextEncoder().encode('worker')
    const file = { path: 'assets/curate-w.js', url: 'assets/curate-w.js', bytes: body.length, sha256: await sha256Hex(body.slice().buffer) }
    const kept = new Map<string, Response>()
    const cache = { match: async () => undefined, put: async (u: string, r: Response) => { kept.set(u.slice(base.length), r) } }
    await createCurateOfflineCache({
      baseUrl: base, cacheStorage: { open: async () => cache } as unknown as CacheStorage,
      fetchImpl: (async (u: string) => (u.endsWith('manifest.json')
        ? new Response(JSON.stringify({ schema: '', manifestHash: 'x', files: [file] }), { headers: { 'content-type': 'application/json' } })
        : new Response(body, { headers: { 'cross-origin-embedder-policy': 'credentialless', 'content-encoding': 'gzip' } }))) as unknown as typeof fetch,
    }).sync()
    const { headers } = kept.get(file.url)!
    expect([headers.get('cross-origin-embedder-policy'), headers.get('content-type'), headers.get('content-encoding')]).toEqual(['credentialless', 'text/javascript', null])
  })

  it('swaps a table on its own and reads the new one', async () => {
    const s = site({ 'assets/curate-a.js': 'one', 'curate/names.json': '{"v":1}' })
    await s.make().sync()
    const old = s.manifest().files[1].url
    s.state.files = { ...s.state.files, 'curate/names.json': '{"v":2}' }
    s.requests.length = 0
    expect(await s.make().sync()).toBe('updated')
    expect(s.requests).toEqual(['curate/manifest.json', s.manifest().files[1].url])
    expect(s.kept()).not.toContain(old)
    expect(await s.make().readTable('curate/names.json')).toEqual({ v: 2 })
  })

  it('keeps the working set when a download is damaged or the computer is offline', async () => {
    const s = site({ 'assets/curate-a.js': 'one', 'curate/names.json': '{"v":1}' })
    await s.make().sync()
    const good = s.manifest
    const broken = createCurateOfflineCache({
      baseUrl: base, cacheStorage: { open: async () => ({ match: async () => undefined, put: async () => { throw new Error('stored a damaged file') } }) } as unknown as CacheStorage,
      fetchImpl: (async (u: string) => (u.endsWith('manifest.json') ? new Response(JSON.stringify(good()), { headers: { 'content-type': 'application/json' } }) : new Response('damaged'))) as unknown as typeof fetch,
    })
    await expect(broken.sync()).rejects.toThrow('checksum mismatch')
    s.state.offline = true
    expect(await s.make().sync()).toBe('ready')
    expect(await s.make().readTable('curate/names.json')).toEqual({ v: 1 })
  })

  it('keeps the code of the version still on screen until the next update', async () => {
    const s = site({ 'assets/curate-a.js': 'one' })
    await s.make().sync()
    s.state.files = { 'assets/curate-b.js': 'two' }
    await s.make(`${base}assets/curate-a.js`).sync()
    expect(s.kept()).toEqual(['assets/curate-a.js', 'assets/curate-b.js', 'curate/installed-manifest.json'])
    await s.make(`${base}assets/curate-b.js`).sync()
    expect(s.kept()).toEqual(['assets/curate-b.js', 'curate/installed-manifest.json'])
  })
})

// ---------------------------------------------------------------- packs
describe('model packs share files safely', () => {
  const stored = (...roles: string[]) => Object.fromEntries(roles.map((role) => [`${role}.onnx`, { role } as never]))
  afterEach(() => { modelPacks.delete('lab') })

  it('holds a shared file for any other installed, arriving or recorded pack', () => {
    const small = rolesForModelPack('small')
    const full = rolesForModelPack('full')
    expect(rolesHeldByOthers('small', stored(...small)).size).toBe(0)
    expect(rolesHeldByOthers('small', stored(...small, ...full)).has('detector')).toBe(true)
    expect(rolesHeldByOthers('small', stored(...small), new Set(['full'])).has('detector')).toBe(true)
    expect([...rolesHeldByOthers('small', stored(...small, 'lab_head'), new Set(), { lab: ['detector', 'lab_head'] })].sort()).toEqual(['detector', 'lab_head'])
  })

  it('removes a pack without the files a third pack needs', async () => {
    const caches = memoryCaches()
    const engine = createOfflineEngine({ baseUrl: 'http://localhost/', cacheStorage: caches as unknown as CacheStorage })
    modelPacks.set('lab', ['detector', 'lab_head'])
    const cache = await caches.open(PACKS_CACHE)
    const files = stored(...rolesForModelPack('small'), 'lab_head')
    await cache.put('http://localhost/models/stored.json', new Response(JSON.stringify({ files, at: '' })))
    await engine.removeModel('small')
    const left = Object.values((await engine.readStored())!.files).map((f) => f.role as string).sort()
    expect(left).toEqual(['detector', 'lab_head'])
    await engine.removeModel('lab')
    expect(Object.keys((await engine.readStored())!.files)).toEqual([])
  })

  it('asks the worker for embeddings only when wanted', async () => {
    const sent: Record<string, unknown>[] = []
    const engine = createOfflineEngine({
      baseUrl: 'http://localhost/',
      cacheStorage: memoryCaches() as unknown as CacheStorage,
      decodeRgba: async () => ({ width: 1, height: 1, data: new Uint8ClampedArray(4) }),
      workerFactory: () => {
        const listeners: ((e: unknown) => void)[] = []
        const w = {
          onmessage: null as ((e: unknown) => void) | null, onerror: null, terminate() {},
          addEventListener: (type: string, fn: (e: unknown) => void) => { if (type === 'message') listeners.push(fn) },
          removeEventListener() {},
          postMessage(m: Record<string, unknown>) {
            sent.push(m)
            const e = { data: { id: m.id, ok: true, result: m.returnEmbeddings ? { embeddings: [vec('student_W2', 3, 4)] } : {} } }
            queueMicrotask(() => { w.onmessage?.(e); for (const fn of listeners) fn(e) })
          },
        }
        return w as unknown as Worker
      },
    })
    const blob = new Blob(['x'])
    const plain = await engine.runLocalInference({ blob, kind: 'small' }) as RawInferenceOutput
    const tagged = await engine.runLocalInference({ blob, kind: 'small', returnEmbeddings: true })
    expect('returnEmbeddings' in sent[0]).toBe(false)
    expect(plain.embeddings).toBeUndefined()
    expect(sent[1].returnEmbeddings).toBe(true)
    expect(tagged.embeddings![0].modelId).toBe('student_W2')
  })
})

// ---------------------------------------------------------------- files
/** A JPEG header a browser would accept, padded to `size`. */
function jpeg(size: number, sof = 0xc0, exif?: Uint8Array): Uint8Array {
  const app = exif ? [0xff, 0xe1, (exif.length + 8) >> 8, (exif.length + 8) & 255, 0x45, 0x78, 0x69, 0x66, 0, 0, ...exif] : []
  const out = new Uint8Array(size)
  out.set([0xff, 0xd8, ...app, 0xff, sof, 0, 8, 8, 0, 1, 0, 1, 1, 0xff, 0xda, 0, 2])
  out.set([0xff, 0xd9], size - 2)
  return out
}
type Tag = [tag: number, type: number, values: number[] | string]
/** A TIFF of chained IFDs, each value stored after its table. `at` gives the place of a named blob. */
function tiff(ifds: ((at: (name: string) => number) => Tag[])[], blobs: Record<string, Uint8Array> = {}, little = true, chain = true): Uint8Array {
  const size = 8192 + Object.values(blobs).reduce((n, b) => n + b.length, 0)
  const out = new Uint8Array(size)
  const v = new DataView(out.buffer)
  const places: Record<string, number> = {}
  let end = 8192
  for (const [name, b] of Object.entries(blobs)) { places[name] = end; out.set(b, end); end += b.length }
  const starts = ifds.map((_, i) => 8 + i * 1024)
  const at = (name: string) => (/^ifd\d$/.test(name) ? starts[Number(name.slice(3))] : places[name])
  out.set(little ? [0x49, 0x49] : [0x4d, 0x4d])
  v.setUint16(2, 42, little)
  v.setUint32(4, 8, little)
  ifds.forEach((make, k) => {
    const tags = make(at)
    let extra = starts[k] + 2 + tags.length * 12 + 4
    v.setUint16(starts[k], tags.length, little)
    tags.forEach(([tag, type, raw], i) => {
      const e = starts[k] + 2 + i * 12
      const values = typeof raw === 'string' ? [...raw, '\0'].map((c) => c.charCodeAt(0)) : raw
      const bytes = { 2: 1, 3: 2, 4: 4, 5: 8 }[type]!
      const count = type === 5 ? values.length / 2 : values.length
      v.setUint16(e, tag, little); v.setUint16(e + 2, type, little); v.setUint32(e + 4, count, little)
      let to = e + 8
      if (bytes * count > 4) { v.setUint32(e + 8, extra, little); to = extra; extra += bytes * count }
      values.forEach((x, j) => {
        if (type === 2) out[to + j] = x
        else if (type === 3) v.setUint16(to + j * 2, x, little)
        else v.setUint32(to + j * 4, x, little)
      })
    })
    v.setUint32(starts[k] + 2 + tags.length * 12, chain ? starts[k + 1] ?? 0 : 0, little)
  })
  return out
}
const box = (type: string, ...parts: Uint8Array[]): Uint8Array => {
  const n = 8 + parts.reduce((s, p) => s + p.length, 0)
  const out = new Uint8Array(n)
  new DataView(out.buffer).setUint32(0, n)
  out.set([...type].map((c) => c.charCodeAt(0)), 4)
  let to = 8
  for (const p of parts) { out.set(p, to); to += p.length }
  return out
}
const hex = (s: string) => Uint8Array.from(s.match(/../g)!, (x) => parseInt(x, 16))
const exifTiff = (little = true) => tiff([
  (at) => [[0x10f, 2, 'Canon'], [0x110, 2, 'EOS R5'], [0x112, 3, [6]], [0x8769, 4, [at('ifd1')]], [0x8825, 4, [at('ifd2')]]],
  () => [[0x9003, 2, '2026:03:14 09:30:15']],
  () => [[1, 2, 'S'], [2, 5, [0, 1, 40, 1, 12, 1]], [3, 2, 'W'], [4, 5, [76, 1, 9, 1, 0, 1]]],
], {}, little, false)
const FACTS = { takenAt: '2026-03-14T09:30:15', make: 'Canon', model: 'EOS R5', orientation: 6 }

describe('previews inside camera files', () => {
  it('knows camera files by name', () => {
    expect(['a.CR3', 'b.nef', 'c.raf', 'd.dng'].every(isRawName)).toBe(true)
    expect(isRawName('a.jpg')).toBe(false)
  })
  it('takes the largest viewable JPEG of a TIFF-based file and skips lossless sensor data', () => {
    const preview = jpeg(5000)
    for (const little of [true, false]) {
      const raw = tiff([
        (at) => [[0x103, 3, [6]], [0x111, 4, [at('preview')]], [0x117, 4, [5000]], [0x14a, 4, [at('ifd2')]]],
        (at) => [[0x201, 4, [at('small')]], [0x202, 4, [900]]],
        (at) => [[0x103, 3, [7]], [0x111, 4, [at('sensor')]], [0x117, 4, [9000]]],
      ], { small: jpeg(900), preview, sensor: jpeg(9000, 0xc3) }, little)
      expect(extractEmbeddedJpeg(raw)).toEqual(preview)
    }
  })
  it('reads the Canon CR3 preview and its tags', () => {
    const cr3 = new Uint8Array([
      ...box('ftyp', new TextEncoder().encode('crx     ')),
      ...box('moov', box('uuid', hex('85c0b687820f11e08111f4ce462b6a48'), box('CMT1', exifTiff()))),
      ...box('uuid', hex('eaf42b5e1c984b88b9fbb7dc406e4d16'), new Uint8Array(8), box('PRVW', new Uint8Array(16), jpeg(3000))),
    ])
    expect(extractEmbeddedJpeg(cr3)!.length).toBe(3000)
    expect(readExifFacts(cr3)).toMatchObject({ make: 'Canon', orientation: 6 })
  })
  it('reads the Fuji RAF preview and the tags inside it', () => {
    const inner = jpeg(20_000, 0xc0, exifTiff())
    const raf = new Uint8Array(200 + inner.length)
    raf.set(new TextEncoder().encode('FUJIFILMCCD-RAW 0201'))
    new DataView(raf.buffer).setUint32(84, 200)
    new DataView(raf.buffer).setUint32(88, inner.length)
    raf.set(inner, 200)
    expect(extractEmbeddedJpeg(raf)).toEqual(inner)
    expect(readExifFacts(raf)).toMatchObject(FACTS)
  })
  it('gives up quietly on damaged files', () => {
    expect(isViewableJpeg(jpeg(100, 0xc3))).toBe(false)
    expect(extractEmbeddedJpeg(new Uint8Array(4))).toBeNull()
    const cut = tiff([(at) => [[0x201, 4, [at('p')]], [0x202, 4, [999_999]]]], { p: jpeg(500) })
    expect(extractEmbeddedJpeg(cut)).toBeNull()
    expect(readExifFacts(new Uint8Array([0x49, 0x49, 42, 0, 255, 255, 255, 255]))).toMatchObject({ orientation: 1, gps: null })
  })
})

describe('EXIF facts', () => {
  it('reads orientation, place, camera and local time in both byte orders', () => {
    for (const little of [true, false]) {
      for (const bytes of [exifTiff(little), jpeg(20_000, 0xc0, exifTiff(little))]) {
        const facts = readExifFacts(bytes)
        expect(facts).toMatchObject(FACTS)
        expect(facts.gps!.lat).toBeCloseTo(-0.67, 4)
        expect(facts.gps!.lon).toBeCloseTo(-76.15, 4)
      }
    }
  })
  it('turns every orientation upright', () => {
    // Where the first stored pixel must land in an upright 40 x 30 picture.
    const corner: Record<number, [number, number]> = { 1: [0, 0], 2: [40, 0], 3: [40, 30], 4: [0, 30], 5: [0, 0], 6: [40, 0], 7: [40, 30], 8: [0, 30] }
    for (const [turn, want] of Object.entries(corner)) expect(orientationMatrix(Number(turn), 40, 30).slice(4)).toEqual(want)
  })
})

describe('museum tables and file names', () => {
  it('reads quotes, separators and a byte order mark', () => {
    expect(parseDelimited('\uFEFFa;b\r\n"x;1";"say ""hi"""\n\n')).toEqual([['a', 'b'], ['x;1', 'say "hi"']])
    expect(parseDelimited('a\tb\n1\t2,3')).toEqual([['a', 'b'], ['1', '2,3']])
  })
  it('maps Darwin Core and Spanish columns, and joins genus with epithet', () => {
    const { rows } = parseMetadataTable('Archivo,Número de catálogo,Género,specificEpithet,Sexo,Localidad,Fecha\nSPEC-0001_D.jpg,SPEC-0001,Heliconius,erato,hembra,"Río Napo, Tena",2026-03-14')
    expect(rows[0]).toMatchObject({ filename: 'SPEC-0001_D.jpg', meta: { catalogNumber: 'SPEC-0001', scientificName: 'Heliconius erato', sex: 'female', locality: 'Río Napo, Tena' } })
    expect(parseMetadataTable('[{"filename":"a.jpg","species":"Danaus plexippus"}]').rows[0].meta.scientificName).toBe('Danaus plexippus')
    expect(parseMetadataTable('colour,size\nred,2').rows).toEqual([])
  })
  it('reads names from files without mistaking camera counters or sides', () => {
    expect(parseFileName('SPEC-0001_Heliconius_erato_V_male.jpg')).toMatchObject({ catalogNumber: 'SPEC-0001', scientificName: 'Heliconius erato', side: 'ventral', sex: 'male', source: 'filename' })
    expect(parseFileName('IMG_1234.jpg')).toMatchObject({ catalogNumber: '', source: null })
    expect(parseFileName('Dorsal view_0001.jpg', new Set(['heliconius'])).scientificName).toBe('')
  })
  it('matches rows by file, else by catalog number for both sides', () => {
    const photos = ['SPEC-0001_D.jpg', 'SPEC-0001_V.jpg', 'other.jpg'].map((id) => record(id))
    const { rows } = parseMetadataTable('catalogNumber,species\nspec 0001,Morpho helenor\nSPEC-0009,Danaus plexippus')
    const { matched, unmatchedRows } = matchRows(rows, photos)
    expect([...matched].map(([id, r]) => [id, r.side])).toEqual([['SPEC-0001_D.jpg', 'dorsal'], ['SPEC-0001_V.jpg', 'ventral']])
    expect(unmatchedRows).toBe(1)
  })
})

describe('folders', () => {
  const file = (path: string, size = 5, lastModified = 1) => ({ relativePath: path, file: { name: path.split('/').pop()!, size, lastModified } as File })
  it('keeps a RAW with its JPEG as one photo, and leaves tables out', () => {
    const list = buildRecords([file('a/2.jpg'), file('a/2.CR3'), file('a/10.nef'), file('a/table.csv')])
    expect(list.map((r) => [r.id, r.kind, r.companions])).toEqual([['a/2.jpg', 'image', ['a/2.CR3']], ['a/10.nef', 'raw', []]])
  })
  it('reconnects moved files and names the ones that are gone', () => {
    const list = [file('a/1.jpg', 11), file('a/2.jpg', 22), file('a/3.jpg', 33)].map((f) => newRecord(f, 'image'))
    const { matched, places, missing, added } = reconcile(list, [file('a/1.jpg', 11), file('b/2.jpg', 22, 9), file('c/3.jpg', 99), file('b/new.jpg')])
    expect([...matched.keys()]).toEqual(['a/1.jpg', 'a/2.jpg'])
    expect(places.get('a/2.jpg')).toBe('b/2.jpg')
    expect(missing.map((r) => r.id)).toEqual(['a/3.jpg'])
    expect(added.map((f) => f.relativePath)).toEqual(['c/3.jpg', 'b/new.jpg'])
  })
  it('decodes two at a time, newest first, and drops cancelled work', async () => {
    const q = createDecodeQueue(2)
    const started: string[] = []
    const gates: (() => void)[] = []
    const add = (id: string, cancelled?: () => boolean) => q.add(() => { started.push(id); return new Promise<void>((ok) => gates.push(ok)) }, cancelled)
    const all = [add('a'), add('b'), add('c', () => true).catch((e: Error) => e.name), add('d')]
    expect(started).toEqual(['a', 'b'])
    gates.shift()!()
    await flush(2)
    expect(started).toEqual(['a', 'b', 'd'])
    while (gates.length) gates.shift()!()
    expect((await Promise.all(all))[2]).toBe('AbortError')
  })
  it('frees the preview used longest ago', () => {
    const dropped: string[] = []
    const cache = createThumbCache(2, (id) => dropped.push(id))
    cache.set('a', new Blob()); cache.set('b', new Blob()); cache.get('a'); cache.set('c', new Blob())
    expect(dropped).toEqual(['b'])
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(cache.blob('a')).toBeInstanceOf(Blob)
  })
})

// ---------------------------------------------------------------- checks
describe('photo checks', () => {
  /** A picture of `size` pixels a side from a grey level per pixel. */
  const picture = (size: number, level: (x: number, y: number) => number) => {
    const px = new Uint8ClampedArray(size * size * 4)
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) px.set([level(x, y), level(x, y), level(x, y), 255], (y * size + x) * 4)
    return measureQc(px, size, size)
  }
  const inside = (x: number, y: number) => x >= 40 && x < 88 && y >= 40 && y < 88

  it('finds blur, darkness and burnt-out areas', () => {
    expect(picture(128, (x, y) => (inside(x, y) && (x >> 2) % 2 ? 60 : 200)).issues).toEqual([])
    expect(picture(128, (x) => 100 + x / 2).issues).toEqual(['blurry'])
    expect(picture(128, (x) => ((x >> 2) % 2 ? 10 : 60)).issues).toEqual(['underexposed'])
    expect(picture(128, (x, y) => (inside(x, y) ? (x < 44 || x >= 84 || y < 44 || y >= 84 ? 20 : 255) : 180)).blownFraction).toBeCloseTo(1600 / 16384, 3)
  })
  it('does not call a white backdrop overexposed', () => {
    const q = picture(128, (x, y) => (inside(x, y) ? ((x >> 1) % 2 ? 40 : 120) : 255))
    expect(q.blownFraction).toBe(0)
    expect(q.issues).toEqual([])
  })
  it('asks for a look at zero or three wings, only once the AI has looked', () => {
    const good = { sharpness: 900, blownFraction: 0, brightP95: 200 }
    expect([null, 0, 1, 2, 3, 4].map((w) => qcIssues(good, w).length)).toEqual([0, 1, 0, 0, 1, 0])
  })
  it('flags exactly the three faulty demo photos, from values measured in Chromium', () => {
    const flagged = DEMO_SPECIMENS.map((d) => [d.id, qcIssues(demoNumbers[d.file])] as const).filter(([, i]) => i.length)
    expect(flagged).toEqual([['DEMO-006', ['blurry']], ['DEMO-007', ['overexposed']], ['DEMO-008', ['underexposed']]])
  })
})

describe('repeated photos and pairs', () => {
  const demo = () => DEMO_SPECIMENS.map((d) => record(d.file, demoNumbers[d.file], { catalogNumber: d.id, side: /_V/.test(d.file) ? 'ventral' : 'dorsal' }))

  it('hashes brightness steps and counts the bits that differ', () => {
    const ramp = dHashFromGray(Array.from({ length: 72 }, (_, i) => i % 9))
    expect(ramp).toBe('0000000000000000')
    expect(hamming(ramp, 'ffffffffffffffff')).toBe(64)
    expect(hamming('8000000000000001', ramp)).toBe(2)
  })
  it('groups the three shots of DEMO-005 and nothing else', () => {
    expect(findDuplicates(demo()).map((g) => g.members)).toEqual([['DEMO-005_D.jpg', 'DEMO-005_D_2.jpg', 'DEMO-005_D_3.jpg']])
  })
  it('groups them without catalog numbers too, and tells two species in one pose apart by colour', () => {
    const bare = demo().map((r) => ({ ...r, recorded: { ...r.recorded, catalogNumber: '', side: null } }))
    expect(findDuplicates(bare).map((g) => g.members.length)).toEqual([3])
    const [a, b] = [demoNumbers['DEMO-001_D.jpg'], demoNumbers['DEMO-004_D.jpg']]
    expect(hamming(a.dHash, b.dHash)).toBeLessThanOrEqual(4)
    expect(colorDistance(a.colors, b.colors)).toBeGreaterThan(5)
    expect(colorDistance(a.colors, b.colors, 1)).toBe(Infinity)
  })
  it('compares embeddings only within one encoder', () => {
    const a = [vec('student_W2', 1, 0)]
    expect(sameModelCosine(a, [vec('bioclip25h', 1, 0)])).toBeNull()
    expect(sameModelCosine(a, undefined)).toBeNull()
    expect(sameModelCosine([...a, vec('bioclip25h', 1, 0)], [vec('student_W2', 0, 1), vec('bioclip25h', 1, 0)])).toEqual({ modelId: 'bioclip25h', cosine: 1 })
  })
  it('lets the embeddings overrule look-alike hashes', () => {
    const list = ['a.jpg', 'b.jpg'].map((id) => record(id, { dHash: '00ff00ff00ff00ff' }))
    const look = (second: TaggedEmbedding) => (id: string) => [id === 'a.jpg' ? vec('student_W2', 1, 0) : second]
    expect(findDuplicates(list, look(vec('student_W2', 1, 0.01)))).toHaveLength(1)
    expect(findDuplicates(list, look(vec('student_W2', 1, 1)))).toHaveLength(0)
  })
  it('pairs both sides by catalog number, else by time, species and similarity', () => {
    expect(findDvPairs(demo())).toEqual([
      { dorsal: 'DEMO-001_D.jpg', ventral: 'DEMO-001_V.jpg', basis: 'catalogNumber' },
      { dorsal: 'DEMO-002_D.jpg', ventral: 'DEMO-002_V.jpg', basis: 'catalogNumber' },
    ])
    const shot = (id: string, second: number, name = 'Morpho helenor') => record(id, {
      exif: { gps: null, takenAt: `2026-03-14T09:30:${second}`, make: '', model: '', orientation: 1 },
      ai: { ...demoPrediction('DEMO-001_D.jpg')!, top: [{ name, p: 0.9 }] },
    })
    const look = (id: string) => [id === 'x1.jpg' ? vec('student_W2', 1, 0) : vec('student_W2', 0.8, 0.6)]
    expect(findDvPairs([shot('x1.jpg', 10), shot('x2.jpg', 40)], look)).toEqual([{ dorsal: 'x1.jpg', ventral: 'x2.jpg', basis: 'similarity' }])
    expect(findDvPairs([shot('x1.jpg', 10), shot('x2.jpg', 40, 'Danaus plexippus')], look)).toEqual([])
  })
})

describe('label against AI', () => {
  const ai = (species: string | null, genus = 'Heliconius') => ({ ...demoPrediction('DEMO-003_D.jpg')!, species, genus })
  it('compares species, falls back to genus, and stays quiet when it cannot know', () => {
    expect(detectMismatch('Heliconius melpomene', ai('Heliconius erato'))).toMatchObject({ level: 'species', predicted: 'Heliconius erato' })
    expect(detectMismatch('Heliconius erato favorinus', ai('Heliconius erato'))).toBeNull()
    expect(detectMismatch('Danaus plexippus', ai(null))).toMatchObject({ level: 'genus', predicted: 'Heliconius' })
    expect(detectMismatch('Heliconius melpomene', ai(null))).toBeNull()
    expect(detectMismatch('Heliconius nobody', ai('Heliconius erato'), () => false)).toBeNull()
    expect(detectMismatch('', ai('Heliconius erato'))).toBeNull()
    expect(detectMismatch('Heliconius melpomene', { ...ai('Heliconius erato'), lifeStage: 'larva' })).toBeNull()
  })
})

describe('batch runner', () => {
  it('pauses, resumes, survives a failed photo and cancels', async () => {
    const seen: string[] = []
    const states: string[] = []
    const failed: string[] = []
    const run = createBatchRunner({
      process: async (id) => { seen.push(id); if (id === 'b') throw new Error('bad'); if (id === 'c') run.pause() },
      onState: (s) => states.push(s), onProgress: () => {}, onError: (id) => failed.push(id),
    })
    const job = run.start(['a', 'b', 'c', 'd', 'e'])
    await flush(3)
    expect([seen.join(''), run.state, failed]).toEqual(['abc', 'paused', ['b']])
    run.resume()
    await job
    expect(seen.join('')).toBe('abcde')
    expect(states).toEqual(['running', 'paused', 'running', 'idle'])
    const second = run.start(['c', 'd'])
    await flush(3)
    run.cancel()
    await second
    expect(seen.join('')).toBe('abcdec')
  })
})

describe('exports', () => {
  const rows = () => [
    record('a "1".jpg', { ai: demoPrediction('DEMO-003_D.jpg'), mismatch: { level: 'species', recorded: 'Heliconius melpomene', predicted: 'Heliconius erato', p: 0.93 } },
      { catalogNumber: 'SPEC-0001', scientificName: 'Heliconius melpomene', locality: 'Napo, <b>Tena</b>', recordedBy: '=1+1' }),
    record('b.jpg', { review: { status: 'manual', taxon: 'Danaus plexippus', flagged: true, at: null } }, { locality: 'line\nbreak\tand tab' }),
    record('c.jpg', { ai: demoPrediction('DEMO-001_D.jpg') }),
  ]
  it('writes tables that read back the same, with safe cells', () => {
    for (const sep of [',', '\t'] as const) {
      const [head, ...body] = parseDelimited(toDelimited(rows(), sep))
      expect(head).toEqual(EXPORT_COLUMNS.map((c) => c.key))
      const cell = (i: number, key: string) => body[i][head.indexOf(key)]
      expect(body.every((r) => r.length === head.length)).toBe(true)
      expect(cell(0, 'recordedBy')).toBe("'=1+1")
      expect(cell(0, 'labelMismatch')).toBe('species')
      expect([cell(1, 'scientificName'), cell(1, 'flagged'), cell(1, 'reviewStatus')]).toEqual(['Danaus plexippus', 'yes', 'manual'])
      // An AI name nobody confirmed is never exported as the identification.
      expect([cell(2, 'scientificName'), cell(2, 'aiSpecies1')]).toEqual(['', 'Morpho helenor'])
      if (sep === ',') expect(cell(1, 'locality')).toBe('line\nbreak\tand tab')
    }
  })
  it('prints only mismatches, in one file with nothing to load and no raw markup', () => {
    setLocale('es')
    const list = rows()
    list[0].recorded.catalogNumber = '<script>x</script>'
    const html = auditReportHtml(list, new Map([[list[0].id, 'data:image/jpeg;base64,AA']]), auditStrings(list, 'Cajón 4'), (p) => `${p * 100} %`)
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(doc.documentElement.lang).toBe('es')
    expect(doc.querySelectorAll('article')).toHaveLength(1)
    expect(doc.querySelector('script')).toBeNull()
    expect(doc.querySelector('article')!.textContent).toContain('Heliconius erato')
    expect(doc.querySelector('header')!.textContent).toContain('1 foto · Cajón 4')
    expect(html).not.toMatch(/https?:\/\//)
    expect(html).toContain('@media print')
  })
})

describe('words', () => {
  it('has the same entries and placeholders in English and Spanish', () => {
    const walk = (a: Record<string, unknown>, b: Record<string, unknown>, path = ''): void => {
      expect(Object.keys(b).sort(), path).toEqual(Object.keys(a).sort())
      for (const k of Object.keys(a)) {
        if (typeof a[k] === 'object') walk(a[k] as Record<string, unknown>, b[k] as Record<string, unknown>, `${path}${k}.`)
        else {
          const marks = (s: unknown) => (String(s).match(/\{\w+\}/g) ?? []).sort()
          expect(String(b[k]).trim(), path + k).not.toBe('')
          expect(marks(b[k]), path + k).toEqual(marks(a[k]))
        }
      }
    }
    walk(curateEn, curateEs)
  })
})

// ---------------------------------------------------------------- session
describe('saved sessions', () => {
  const photo = (name: string) => ({ file: new File(['x'], name, { lastModified: 5 }), relativePath: name })
  const idle = async (s: CurateStore) => { for (let i = 0; i < 40 && (s.batch.state !== 'idle' || i < 3); i++) await flush(2) }

  it('decodes a photo once when its card and the batch ask together', async () => {
    const store = createCurateStore(createCurateDb(memoryBackend()))
    let release = () => {}
    const gate = new Promise<void>((ok) => { release = ok })
    analyzed.mockImplementation(async (f) => { await gate; return analysisOf(f as File) })
    await store.openFolder({ name: 'x', handle: null, files: [photo('one.jpg')] })
    store.watchCard('one.jpg', true)
    await flush()
    release()
    await idle(store)
    expect(analyzed).toHaveBeenCalledTimes(1)
    expect(store.thumbUrls.has('one.jpg')).toBe(true)
  })

  it('brings back decisions and previews, then reconnects the files', async () => {
    const db = createCurateDb(memoryBackend())
    const store = createCurateStore(db)
    await store.openFolder({ name: 'Drawer', handle: null, files: [photo('SPEC-0001_Morpho_helenor_D.jpg'), photo('SPEC-0002_D.jpg')] })
    await idle(store)
    expect(store.keepLabel('SPEC-0001_Morpho_helenor_D.jpg')).toBe(true)
    expect(store.keepLabel('SPEC-0002_D.jpg')).toBe(false)
    expect(curateBusy.value).toBe(true)
    await store.closeSession()
    expect(curateBusy.value).toBe(false)

    const later = createCurateStore(db)
    await later.loadSaved()
    expect(later.saved.value[0]).toMatchObject({ name: 'Drawer', total: 2, reviewed: 1 })
    await later.resume(later.saved.value[0])
    expect(later.byId.value.get('SPEC-0001_Morpho_helenor_D.jpg')!.review).toMatchObject({ status: 'kept_label', taxon: 'Morpho helenor' })
    analyzed.mockClear()
    later.watchCard('SPEC-0002_D.jpg', true)
    await flush()
    expect(later.thumbUrls.has('SPEC-0002_D.jpg')).toBe(true)
    expect(analyzed).not.toHaveBeenCalled()
    expect(await later.reconnect({ name: 'Drawer', handle: null, files: [photo('SPEC-0002_D.jpg'), photo('SPEC-0003_D.jpg')] }))
      .toEqual({ missing: ['SPEC-0001_Morpho_helenor_D.jpg'], added: 1 })
  })

  it('never writes a closed session into the next one', async () => {
    const store = createCurateStore(createCurateDb(memoryBackend()))
    let release = () => {}
    const gate = new Promise<void>((ok) => { release = ok })
    analyzed.mockImplementationOnce(async (f) => { await gate; return { ...analysisOf(f as File), width: 1 } })
    await store.openFolder({ name: 'first', handle: null, files: [photo('same.jpg')] })
    await flush()
    await store.openFolder({ name: 'second', handle: null, files: [photo('same.jpg')] })
    release()
    await idle(store)
    expect(store.byId.value.get('same.jpg')!.width).toBe(960)
  })

  it('says so when storage is full, and saves again later', async () => {
    const backend = memoryBackend()
    const db = createCurateDb(backend)
    const store = createCurateStore(db)
    await store.openFolder({ name: 'x', handle: null, files: [photo('SPEC-0001_Morpho_helenor.jpg'), photo('b.jpg')] })
    await idle(store)
    const put = backend.put
    backend.put = async () => { throw new DOMException('full', 'QuotaExceededError') }
    store.keepLabel('SPEC-0001_Morpho_helenor.jpg')
    await store.checkpoint()
    expect(store.saveFailed.value).toBe(true)
    backend.put = put
    store.toggleFlag('b.jpg')
    await store.checkpoint()
    expect(store.saveFailed.value).toBe(false)
    const kept = await db.records(store.session.value!.id)
    expect(kept.find((r) => r.id.startsWith('SPEC'))!.review.status).toBe('kept_label')
  })

  it('drops the oldest previews over the storage limit', async () => {
    const db = createCurateDb(memoryBackend(), 10)
    const four = () => new Blob(['1234'])
    vi.spyOn(Date, 'now').mockReturnValueOnce(1).mockReturnValueOnce(2).mockReturnValueOnce(3)
    for (const id of ['a', 'b', 'c']) await db.saveThumb('s', id, four())
    vi.restoreAllMocks()
    expect(await db.thumbBytes()).toBe(8)
    expect(await db.thumb('s', 'a')).toBeNull()
  })
})

// ---------------------------------------------------------------- screen
describe('CurateWorkbench', () => {
  let app: App | null = null
  let store: CurateStore
  const errors: unknown[] = []
  afterEach(() => { app?.unmount(); app = null })

  async function open(): Promise<void> {
    errors.length = 0
    store = createCurateStore(createCurateDb(memoryBackend()))
    const host = document.createElement('div')
    document.body.append(host)
    app = createApp({ render: () => h(CurateWorkbench, { store }) })
    app.config.errorHandler = (e) => errors.push(e)
    app.mount(host)
    await flush()
  }
  const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!
  const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)]
  const text = (s: string) => $(s)?.textContent?.replace(/\s+/g, ' ').trim()
  async function demo(): Promise<void> {
    $('.start__demo').click()
    for (let i = 0; i < 80 && (all('.spec-card').length < 12 || store.batch.state !== 'idle' || store.records.value.some((r) => !r.ai)); i++) await flush(2)
    await flush()
  }
  const press = async (key: string, target: EventTarget = document.body) => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    await flush(2)
  }
  const chip = (i: number) => all('.curate__chip')[i]
  const card = (id: string) => all('.spec-card').find((e) => e.dataset.id === id)!

  it('starts with the ways to open photos and no control that does nothing yet', async () => {
    await open()
    expect($('.start__drop .btn--primary').textContent).toContain('Choose folder')
    expect($<HTMLInputElement>('.start__drop input').hasAttribute('webkitdirectory')).toBe(true)
    expect(text('.start__demo')).toBe('Load Demo Dataset (12 synthetic specimens)')
    setLocale('es')
    await flush(2)
    expect(text('.start__demo')).toContain('Cargar datos de demostración')
    expect(errors).toEqual([])
  })

  it('loads the demo with live counts, flags and links', async () => {
    await open()
    await demo()
    expect(all('.spec-card')).toHaveLength(12)
    expect(all('.curate__count').map((e) => e.textContent)).toEqual(['12', '5', '2', '7', '3', '0'])
    chip(4).click()
    await flush(2)
    expect(all('.spec-card').map((e) => e.dataset.id)).toEqual(['DEMO-006_D.jpg', 'DEMO-007_D.jpg', 'DEMO-008_D.jpg'])
    chip(0).click()
    $<HTMLInputElement>('.curate__search input').value = 'dryas'
    $('.curate__search input').dispatchEvent(new Event('input'))
    await flush(2)
    expect(all('.spec-card')).toHaveLength(3)
    expect(card('DEMO-005_D.jpg').textContent).toContain('3 alike')
    expect(document.body.textContent).not.toMatch(/undefined|NaN|\{\w+\}/)
    expect(errors).toEqual([])
  })

  it('reviews by keyboard without the list moving under the photo', async () => {
    await open()
    await demo()
    chip(1).click()
    await flush(2)
    card('DEMO-003_D.jpg').querySelector('button')!.click()
    await flush(2)
    expect(text('.insp__verdict-line')).toBe('Label and AI disagree')
    await press('a')
    // The photo left the "Needs Review" list, and stays open.
    expect(store.shown.value.some((r) => r.id === 'DEMO-003_D.jpg')).toBe(false)
    expect(text('.insp__title h2')).toBe('DEMO-003')
    expect(store.byId.value.get('DEMO-003_D.jpg')!.review).toMatchObject({ status: 'accepted_ai', taxon: 'Heliconius erato' })
    await press('ArrowRight')
    expect(text('.insp__title h2')).toBe('DEMO-004')
    await press('K')
    await press('f')
    expect(store.byId.value.get('DEMO-004_D.jpg')!.review).toMatchObject({ status: 'kept_label', taxon: 'Mechanitis polymnia', flagged: true })
    await press('ArrowLeft')
    expect(text('.insp__title h2')).toBe('DEMO-003')
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
    expect(store.byId.value.get('DEMO-003_D.jpg')!.review.status).toBe('accepted_ai')
    $('.insp__undo').click()
    expect(store.byId.value.get('DEMO-003_D.jpg')!.review.status).toBe('pending')
    expect(errors).toEqual([])
  })

  it('leaves the keys alone while a name is typed, then uses the chosen name', async () => {
    await open()
    await demo()
    card('DEMO-004_D.jpg').querySelector('button')!.click()
    await flush(2)
    const input = $<HTMLInputElement>('.picker__input')
    for (const key of ['a', 'k', 'f', 'ArrowRight']) await press(key, input)
    expect(store.byId.value.get('DEMO-004_D.jpg')!.review).toMatchObject({ status: 'pending', flagged: false })
    expect(text('.insp__title h2')).toBe('DEMO-004')
    input.value = 'heliconius sar'
    input.dispatchEvent(new Event('input'))
    await flush(2)
    // The species comes before its subspecies.
    expect(all('.picker__option')[0].textContent!.trim()).toBe('Heliconius sara')
    await press('Enter', input)
    expect(store.byId.value.get('DEMO-004_D.jpg')!.review).toMatchObject({ status: 'manual', taxon: 'Heliconius sara' })
    expect(errors).toEqual([])
  })

  it('jumps to the other side, and offers exports', async () => {
    await open()
    await demo()
    card('DEMO-001_D.jpg').querySelector<HTMLElement>('.spec-card__pair')!.click()
    await flush(2)
    expect($('.insp__title').textContent).toContain('DEMO-001_V.jpg')
    expect(all('.mark-box')).toHaveLength(4)
    all('.stage__tools button')[0].click()
    await flush(1)
    expect(all('.mark-box')).toHaveLength(0)
    await press('Escape')
    expect($('.insp')).toBeNull()
    all('.curate__top .btn').at(-1)!.click()
    await flush(2)
    expect(all('.export__item').map((e) => e.dataset.export ?? 'table')).toEqual(['table', 'table', 'masks'])
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download) })
    const names: string[] = []
    all('.export__item')[0].click()
    all('.export__item')[1].click()
    expect(names.map((n) => n.replace(/\d{4}-\d\d-\d\d/, 'DATE'))).toEqual(['Demo_Dataset_DATE_dwc.csv', 'Demo_Dataset_DATE_dwc.tsv'])
    click.mockRestore()
    expect(errors).toEqual([])
  })
})
