import { Blob as NodeBlob } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  armFullOomSentinel,
  consumeFullOomSentinel,
  createOfflineEngine,
  isFullOomSentinelSet,
} from '../../src/lib/inference/offlineEngine'
import { rankInferenceResult } from '../../src/lib/inference/calibration'
import { partKey, pieceKey } from '../../src/lib/inference/offlineId'
import {
  calculateMissingModelBytes,
  DINOV3_LICENSE_PATH,
  filesForModelPack,
  ORT_WASM_FILES,
  ORT_WEBGPU_FILES,
  PACKS_CACHE,
  PART_BYTES,
  PUBLIC_FILES,
} from '../../src/lib/inference/publicModels'
import { chooseInferenceRoute, executeRoutedInference } from '../../src/lib/inference/router'
import {
  createServerClient,
  PRIMARY_COOLDOWN_MS,
  resetServerProbeState,
  validateFullLeaves,
} from '../../src/lib/inference/serverClient'
import { sha256Hex } from '../../src/lib/inference/sha256'
import { guidePanels, panelUrl, type NativeGuideDoc } from '../../src/lib/confirmar/nativeGuides'
import { createPackManager, PACKS_CHANGED_KEY, readQueuedPacks } from '../../src/lib/packs/packManager'
import { createRefPhotoClient } from '../../src/lib/media/refPhotos'
import { DownloadError, isQuotaError, transferErrorCode } from '../../src/lib/packs/resumable'
import { completeImageType, createThumbnailPackManager, fetchAndCacheNonOpaque } from '../../src/lib/packs/thumbnailPack'
import { summarizeHistoryResult } from '../../src/lib/storage/historyStore'
import type { IdentifyResult, RawInferenceOutput } from '../../src/lib/inference/types'

function mockRaw(modelKind: 'small' | 'full' | 'server'): RawInferenceOutput {
  return {
    source: modelKind === 'server' ? 'server' : 'local',
    modelKind,
    modelVersion: 'test',
    scope: 'union',
    fullLeaves: [['Mechanitis messenoides', 1]],
    leafDistributionComplete: true,
    wingBox: null,
    boxes: [],
    cropStatus: 'success',
    ms: 10,
  }
}

describe('Dual-mode router, server probe cooldown, OOM sentinel, dynamic pack sizes, and opaque rejection', () => {
  afterEach(() => {
    resetServerProbeState()
    localStorage.clear()
  })

  it('routes Auto, On-Device, and Server according to spec', () => {
    // Auto: Full local -> Server if online -> Fast local -> needs_download
    expect(
      chooseInferenceRoute({
        mode: 'auto',
        online: true,
        installed: { small: true, full: true },
        activeLocalModel: 'small',
      }),
    ).toEqual({ kind: 'local', model: 'full' })

    expect(
      chooseInferenceRoute({
        mode: 'auto',
        online: true,
        installed: { small: true, full: false },
        activeLocalModel: 'small',
      }),
    ).toEqual({ kind: 'server' })

    expect(
      chooseInferenceRoute({
        mode: 'auto',
        online: false,
        installed: { small: true, full: false },
        activeLocalModel: 'small',
      }),
    ).toEqual({ kind: 'local', model: 'small' })

    expect(
      chooseInferenceRoute({
        mode: 'auto',
        online: false,
        installed: { small: false, full: false },
        activeLocalModel: 'small',
      }),
    ).toEqual({ kind: 'needs_download', recommended: 'small', reason: 'offline_no_model' })

    // On-Device: honors activeLocalModel selector and NEVER sends to server
    expect(
      chooseInferenceRoute({
        mode: 'local',
        online: true,
        installed: { small: true, full: true },
        activeLocalModel: 'small',
      }),
    ).toEqual({ kind: 'local', model: 'small' })

    expect(
      chooseInferenceRoute({
        mode: 'local',
        online: true,
        installed: { small: false, full: false },
        activeLocalModel: 'small',
      }),
    ).toEqual({ kind: 'needs_download', recommended: 'small', reason: 'local_no_model' })

    // Server offline
    expect(
      chooseInferenceRoute({
        mode: 'server',
        online: false,
        installed: { small: true, full: false },
        activeLocalModel: 'small',
      }),
    ).toEqual({ kind: 'offline_server_only', canSwitchLocal: 'small' })
  })

  it('probes primary /health once without photo upload, enters 45s cooldown on CORS error, and validates full_leaves', async () => {
    const calls: string[] = []
    let nowMs = 1_000_000
    const fullLeaves = Array.from({ length: 1005 }, (_, i) => [`Taxon sp${i}`, i === 0 ? 0.5 : 0.5 / 1004])

    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method || 'GET'} ${url}`)
      if (url.startsWith('https://primary.test')) {
        throw new TypeError('Failed to fetch (CORS)')
      }
      return new Response(
        JSON.stringify({
          model_version: 'slot1-v3',
          results: [
            {
              filename: 'p.jpg',
              leaf_distribution_complete: true,
              full_leaves: fullLeaves,
              boxes: [[0.1, 0.2, 0.8, 0.9]],
              wing_box: [0.1, 0.2, 0.8, 0.9],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const client = createServerClient({
      endpoints: { primary: 'https://primary.test', fallback: 'https://fallback.test' },
      fetchImpl: fakeFetch as unknown as typeof fetch,
      now: () => nowMs,
      sleep: async () => {},
    })

    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const res1 = await client.predict({ blob, scope: 'whole' })
    expect(res1.endpointHost).toBe('fallback.test')
    expect(res1.leafDistributionComplete).toBe(true)
    expect(res1.fullLeaves.length).toBe(1005)
    // Primary was ONLY probed with GET /health — zero wasted photo POST to primary!
    expect(calls[0]).toBe('GET https://primary.test/health')
    expect(calls.some((c) => c.startsWith('POST https://primary.test'))).toBe(false)

    // Second request within 45s cooldown goes straight to fallback with zero primary calls
    nowMs += 10_000
    await client.predict({ blob, scope: 0, boxCoords: [0.1, 0.2, 0.5, 0.6] })
    const primaryCalls = calls.filter((c) => c.includes('primary.test'))
    expect(primaryCalls.length).toBe(1)

    // Strict full_leaves validation
    expect(validateFullLeaves({ leaf_distribution_complete: true, full_leaves: [['A b', 1]] }).complete).toBe(false)
    expect(
      validateFullLeaves({
        leaf_distribution_complete: true,
        full_leaves: Array.from({ length: 1000 }, (_, i) => [`A sp${i}`, 0.002]), // sum = 2.0 != 1
      }).complete,
    ).toBe(false)
    expect(validateFullLeaves({ leaf_distribution_complete: true, full_leaves: fullLeaves }).complete).toBe(true)
  })

  it('guards against Full-model OOM crash loops via localStorage sentinel and falls back cleanly', async () => {
    expect(isFullOomSentinelSet()).toBe(false)
    armFullOomSentinel()
    expect(isFullOomSentinelSet()).toBe(true)
    expect(consumeFullOomSentinel()).toBe(true)
    expect(isFullOomSentinelSet()).toBe(false)

    // Auto skips Full when fullOomTripped=true
    expect(
      chooseInferenceRoute({
        mode: 'auto',
        online: false,
        installed: { small: true, full: true },
        activeLocalModel: 'full',
        fullOomTripped: true,
      }),
    ).toEqual({ kind: 'local', model: 'small' })

    // Runtime OOM during Full falls back cleanly to Fast while keeping the photo
    const onOomFallback = vi.fn()
    const { route } = await executeRoutedInference(
      {
        runLocal: async ({ kind }) => {
          if (kind === 'full') throw new Error('WASM OOM')
          return mockRaw('small')
        },
        runServer: async () => mockRaw('server'),
      },
      {
        blob: new Blob([new Uint8Array([1])]),
        routeInput: {
          mode: 'auto',
          online: false,
          installed: { small: true, full: true },
          activeLocalModel: 'full',
        },
        onOomFallback,
      },
    )
    expect(route).toEqual({ kind: 'local', model: 'small' })
    expect(onOomFallback).toHaveBeenCalledWith('local:small')
  })

  it('calculates dynamic missing-file model pack bytes including shared detector & WebGPU trio', () => {
    const wasmBytes = ORT_WASM_FILES.reduce((s, f) => s + f.bytes, 0)
    const gpuBytes = ORT_WEBGPU_FILES.reduce((s, f) => s + f.bytes, 0)
    const detectorBytes = PUBLIC_FILES.find((f) => f.role === 'detector')!.bytes

    const freshNoGpuSmall = calculateMissingModelBytes('small', null, new Set(), { hasWebGpu: false })
    const freshGpuSmall = calculateMissingModelBytes('small', null, new Set(), { hasWebGpu: true })
    expect(freshGpuSmall.missingBytes - freshNoGpuSmall.missingBytes).toBe(gpuBytes)
    expect(freshNoGpuSmall.missingBytes).toBeGreaterThan(83_000_000)
    expect(freshNoGpuSmall.missingBytes).toBeLessThan(85_000_000)

    const freshNoGpuFull = calculateMissingModelBytes('full', null, new Set(), {
      hasWebGpu: false,
      hasDinoLicense: false,
    })
    expect(freshNoGpuFull.missingBytes).toBeGreaterThan(790_000_000)
    expect(freshNoGpuFull.missingBytes).toBeLessThan(792_000_000)

    // When Fast is already installed, Full download excludes shared detector + cached ORT WASM trio!
    const storedAfterSmall = Object.fromEntries(
      PUBLIC_FILES.filter((f) => ['detector', 'student', 'head-meta', 'head'].includes(f.role)).map((f) => [
        f.name,
        { etag: `"sha256-${f.sha256}"`, bytes: f.bytes, role: f.role, sha256: f.sha256 },
      ]),
    )
    const cachedWasm = new Set(ORT_WASM_FILES.map((f) => f.path))
    const deltaFull = calculateMissingModelBytes('full', storedAfterSmall, cachedWasm, {
      hasWebGpu: false,
      hasDinoLicense: false,
    })
    expect(freshNoGpuFull.missingBytes - deltaFull.missingBytes).toBe(detectorBytes + wasmBytes)
  })

  it('rejects opaque cross-origin responses before cache.put()', async () => {
    const put = vi.fn()
    const fakeCache = { put } as unknown as Cache

    const opaqueFetch = vi.fn(async () => ({ type: 'opaque', ok: false, status: 0 }) as unknown as Response)
    await expect(
      fetchAndCacheNonOpaque(fakeCache, 'https://inaturalist-open-data.s3.amazonaws.com/photos/1/small.jpg', {
        fetchImpl: opaqueFetch as unknown as typeof fetch,
        externalCors: true,
      }),
    ).rejects.toBeInstanceOf(DownloadError)
    expect(put).not.toHaveBeenCalled()

    // Valid CORS 200 response succeeds and writes a fresh 200 Response
    const okFetch = vi.fn(
      async () => new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } }),
    )
    const bytes = await fetchAndCacheNonOpaque(
      fakeCache,
      'https://inaturalist-open-data.s3.amazonaws.com/photos/1/small.jpg',
      { fetchImpl: okFetch as unknown as typeof fetch, externalCors: true },
    )
    expect(bytes).toBe(JPEG.length)
    expect(put).toHaveBeenCalledTimes(1)
  })

  it('NEVER silently uploads to server when Auto resolves local Full and Full fails with Fast absent (Astra F1)', async () => {
    const runServer = vi.fn(async () => mockRaw('server'))
    const runLocal = vi.fn(async () => {
      throw new Error('WASM OOM')
    })

    await expect(
      executeRoutedInference(
        { runLocal, runServer },
        {
          blob: new Blob([new Uint8Array([1])]),
          routeInput: {
            mode: 'auto',
            online: true,
            installed: { small: false, full: true },
            activeLocalModel: 'full',
          },
        },
      ),
    ).rejects.toMatchObject({
      code: 'LOCAL_FAILED',
      failedModel: 'full',
      canSendToServer: true,
    })

    expect(runLocal).toHaveBeenCalledTimes(1)
    expect(runServer).not.toHaveBeenCalled()
  })

  it('binds local-only promise across a 2-photo Auto batch and crops after Full fails on photo 1, with 0 server POSTs (Astra R2 F1)', async () => {
    let fullOomTripped = false
    const runServer = vi.fn(async () => mockRaw('server'))
    const runLocal = vi.fn(async ({ kind }: { blob: Blob; kind: 'small' | 'full'; scope: unknown }) => {
      if (kind === 'full') throw new Error('WASM OOM')
      return mockRaw('small')
    })

    // Intake synchronously sees Auto + Full & Fast installed -> local-only promise bound to BOTH photos
    const initialRoute = chooseInferenceRoute({
      mode: 'auto',
      online: true,
      installed: { small: true, full: true },
      activeLocalModel: 'small',
      fullOomTripped,
    })
    expect(initialRoute).toEqual({ kind: 'local', model: 'full' })
    const batchPromisedLocalOnly = initialRoute.kind === 'local'

    // Photo 1: Full fails -> trips fullOomTripped -> Fast handles photo 1 locally
    const res1 = await executeRoutedInference(
      { runLocal, runServer },
      {
        blob: new Blob([new Uint8Array([1])]),
        routeInput: {
          mode: 'auto',
          online: true,
          installed: { small: true, full: true },
          activeLocalModel: 'small',
          fullOomTripped,
          forceLocalOnly: batchPromisedLocalOnly,
        },
        onOomFallback: () => {
          fullOomTripped = true
        },
      },
    )
    expect(fullOomTripped).toBe(true)
    expect(res1.route).toEqual({ kind: 'local', model: 'small' })

    // Photo 2 from same batch even if global mode switches to 'server' mid-batch!
    // MUST stay local on Fast (NEVER flip to Server while forceLocalOnly is true!)
    const res2 = await executeRoutedInference(
      { runLocal, runServer },
      {
        blob: new Blob([new Uint8Array([2])]),
        routeInput: {
          mode: 'server',
          online: true,
          installed: { small: true, full: true },
          activeLocalModel: 'small',
          fullOomTripped,
          forceLocalOnly: batchPromisedLocalOnly,
        },
      },
    )
    expect(res2.route).toEqual({ kind: 'local', model: 'small' })

    // Later single-wing crop re-run on photo 1 with global mode='server': ALSO stays local on Fast!
    const resCrop = await executeRoutedInference(
      { runLocal, runServer },
      {
        blob: new Blob([new Uint8Array([1])]),
        scope: 0,
        routeInput: {
          mode: 'server',
          online: true,
          installed: { small: true, full: true },
          activeLocalModel: 'small',
          fullOomTripped,
          forceLocalOnly: batchPromisedLocalOnly,
        },
      },
    )
    expect(resCrop.route).toEqual({ kind: 'local', model: 'small' })
    expect(runServer).not.toHaveBeenCalled()
    expect(runLocal).toHaveBeenCalledTimes(4) // photo1 full (fail) + photo1 small + photo2 small + crop small

    // Explicit per-photo "Send to server" clears forceLocalOnly -> server runs cleanly!
    const resExplicitServer = await executeRoutedInference(
      { runLocal, runServer },
      {
        blob: new Blob([new Uint8Array([2])]),
        routeInput: {
          mode: 'server',
          online: true,
          installed: { small: true, full: true },
          activeLocalModel: 'small',
          fullOomTripped,
          forceLocalOnly: false,
        },
      },
    )
    expect(resExplicitServer.route).toEqual({ kind: 'server' })
    expect(runServer).toHaveBeenCalledTimes(1)
  })

  it('keeps active SW shell cache index.html immutable on live navigation so a failed B update still boots A offline (Astra R2 F3 + Opus R2 F2)', async () => {
    const swRaw = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8')
    const swBuildA = swRaw
      .replace(/__BUILD_HASH__/g, 'buildA')
      .replace(
        '/*__CRITICAL_SHELL_ASSETS__*/[]',
        JSON.stringify(['./', './assets/entry-A.js']),
      )

    const buckets = new Map<string, Map<string, Response>>()
    const norm = (req: RequestInfo | URL) => {
      const s = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url
      return new URL(s, 'http://localhost/').href
    }
    const mockCaches = {
      async open(name: string) {
        if (!buckets.has(name)) buckets.set(name, new Map())
        const store = buckets.get(name)!
        return {
          async match(req: RequestInfo | URL) {
            const hit = store.get(norm(req))
            return hit ? hit.clone() : undefined
          },
          async put(req: RequestInfo | URL, res: Response) {
            store.set(norm(req), res.clone())
          },
          async delete(req: RequestInfo | URL) {
            return store.delete(norm(req))
          },
          async keys() {
            return [...store.keys()].map((u) => new Request(u))
          },
        }
      },
      async keys() {
        return [...buckets.keys()]
      },
      async delete(name: string) {
        return buckets.delete(name)
      },
    }

    let phase: 'installA' | 'brokenB' | 'offline' = 'installA'
    const htmlA = '<!doctype html><script src="./assets/entry-A.js"></script>'
    const jsA = 'window.__BUILD = "A";'
    const htmlB = '<!doctype html><script src="./assets/entry-B.js"></script>'

    const mockFetch = async (req: RequestInfo | URL) => {
      const u = norm(req)
      if (phase === 'installA') {
        // Cloudflare Pages redirects /index.html to /, so the install must never ask for it.
        if (u.endsWith('/index.html')) return new Response(null, { status: 308 })
        if (u === 'http://localhost/') {
          return new Response(htmlA, { status: 200, headers: { 'content-type': 'text/html' } })
        }
        if (u.endsWith('/assets/entry-A.js')) {
          return new Response(jsA, { status: 200, headers: { 'content-type': 'application/javascript' } })
        }
      } else if (phase === 'brokenB') {
        if (u === 'http://localhost/' || u.endsWith('/index.html')) {
          return new Response(htmlB, { status: 200, headers: { 'content-type': 'text/html' } })
        }
        if (u.endsWith('/assets/entry-B.js')) {
          return new Response('Service Unavailable', { status: 503 })
        }
      }
      throw new TypeError('Network offline')
    }

    const listeners = new Map<string, Array<(ev: unknown) => void>>()
    const mockSelf = {
      location: { origin: 'http://localhost', href: 'http://localhost/sw.js' },
      clients: { claim: async () => {} },
      skipWaiting: () => {},
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const arr = listeners.get(type) ?? []
        arr.push(fn)
        listeners.set(type, arr)
      },
    }

    // Evaluate SW build A in isolated function scope (with Request shim resolving relative SW URLs)
    const MockRequest = class extends globalThis.Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(typeof input === 'string' ? norm(input) : input, init)
      }
    }
    const runner = new Function('self', 'caches', 'fetch', 'Request', swBuildA)
    runner(mockSelf, mockCaches, mockFetch, MockRequest)

    // 1. Install build A
    let waitPromise: Promise<unknown> = Promise.resolve()
    for (const fn of listeners.get('install') ?? []) {
      fn({
        waitUntil(p: Promise<unknown>) {
          waitPromise = p
        },
      })
    }
    await waitPromise

    // 2. Navigate while server serves broken build B (HTML 200, entry-B.js 503)
    const dispatchFetch = async (req: {
      url: string
      method: string
      mode: string
      headers: Headers
    }): Promise<Response> => {
      let respPromise: Promise<Response> | null = null
      for (const fn of listeners.get('fetch') ?? []) {
        fn({
          request: req,
          respondWith(p: Promise<Response>) {
            respPromise = p
          },
        })
      }
      const out = respPromise as Promise<Response> | null
      if (!out) throw new Error('SW did not intercept request')
      return await out
    }
    phase = 'brokenB'

    const navBRes = await dispatchFetch({
      url: 'http://localhost/',
      method: 'GET',
      mode: 'navigate',
      headers: new Headers(),
    })
    expect(navBRes.status).toBe(200)
    // Build A keeps controlling the page until B's whole shell activates: no B HTML over A's cached data.
    expect(await navBRes.text()).toBe(htmlA)

    const jsBRes = await dispatchFetch({
      url: 'http://localhost/assets/entry-B.js',
      method: 'GET',
      mode: 'cors',
      headers: new Headers(),
    })
    expect(jsBRes.status).toBe(503)

    // Active shell cache's index.html MUST STILL BE BUILD A (immutable)!
    const shellCache = await mockCaches.open('lepidoptera-id-shell-buildA')
    const cachedHtml = await (await shellCache.match('./index.html'))!.text()
    expect(cachedHtml).toBe(htmlA)

    // A repeated install cannot overwrite A, even when the network serves a different HTML file.
    for (const fn of listeners.get('install') ?? []) {
      fn({ waitUntil(p: Promise<unknown>) { waitPromise = p } })
    }
    await waitPromise
    expect(await (await shellCache.match('./index.html'))!.text()).toBe(htmlA)

    const protectedCache = await mockCaches.open(PACKS_CACHE)
    await protectedCache.put('./pack', new Response('verified'))
    listeners.set('install', [])
    const installB = new Function('self', 'caches', 'fetch', 'Request',
      swBuildA.replaceAll('buildA', 'buildB').replaceAll('entry-A.js', 'entry-B.js'))
    installB({ ...mockSelf, addEventListener(type: string, fn: (ev: unknown) => void) {
      if (type === 'install') listeners.set(type, [fn])
    } }, mockCaches, mockFetch, MockRequest)
    for (const fn of listeners.get('install') ?? []) {
      fn({ waitUntil(p: Promise<unknown>) { waitPromise = p } })
    }
    await expect(waitPromise).rejects.toThrow(/503/)
    expect(await mockCaches.keys()).toContain('lepidoptera-id-shell-buildA')
    expect(await mockCaches.keys()).not.toContain('lepidoptera-id-shell-buildB')
    expect(await (await protectedCache.match('./pack'))!.text()).toBe('verified')

    // 3. Cold offline startup: MUST boot cleanly into build A with its cached entry-A.js!
    phase = 'offline'
    const offlineNav = await dispatchFetch({
      url: 'http://localhost/',
      method: 'GET',
      mode: 'navigate',
      headers: new Headers(),
    })
    expect(offlineNav.status).toBe(200)
    expect(await offlineNav.text()).toBe(htmlA)

    const offlineJsA = await dispatchFetch({
      url: 'http://localhost/assets/entry-A.js',
      method: 'GET',
      mode: 'cors',
      headers: new Headers(),
    })
    expect(offlineJsA.status).toBe(200)
    expect(await offlineJsA.text()).toBe(jsA)
  })

  it('recovers primary endpoint after 45s cooldown expires and keeps activeHost synchronized (Astra F9 + Opus F2/F3)', async () => {
    let nowMs = 2_000_000
    let primaryUp = false
    const calls: string[] = []
    const fullLeaves = Array.from({ length: 1005 }, (_, i) => [`Taxon sp${i}`, i === 0 ? 0.5 : 0.5 / 1004])
    const onStateChange = vi.fn()

    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method || 'GET'} ${url}`)
      if (url.startsWith('https://primary.test')) {
        if (!primaryUp) throw new TypeError('Failed to fetch')
        if (url.endsWith('/health')) return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          model_version: 'slot1-v3',
          results: [{ leaf_distribution_complete: true, full_leaves: fullLeaves, boxes: [], wing_box: null }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const client = createServerClient({
      endpoints: { primary: 'https://primary.test', fallback: 'https://fallback.test' },
      fetchImpl: fakeFetch as unknown as typeof fetch,
      now: () => nowMs,
      sleep: async () => {},
      onStateChange,
    })

    const blob = new Blob([new Uint8Array([1, 2])], { type: 'image/jpeg' })
    const r1 = await client.predict({ blob })
    expect(r1.endpointHost).toBe('fallback.test')
    expect(client.activeHost()).toBe('fallback.test')
    expect(onStateChange).toHaveBeenCalled()

    // Still inside 45s cooldown -> stays on fallback without re-probing primary
    nowMs += PRIMARY_COOLDOWN_MS - 5_000
    expect(client.activeHost()).toBe('fallback.test')
    const r2 = await client.predict({ blob })
    expect(r2.endpointHost).toBe('fallback.test')
    expect(calls.filter((c) => c === 'GET https://primary.test/health').length).toBe(1)

    // Advance past 45s cooldown with primary healthy again -> re-probes & recovers primary!
    primaryUp = true
    nowMs += 6_000
    expect(client.activeHost()).toBe('primary.test')
    const r3 = await client.predict({ blob })
    expect(r3.endpointHost).toBe('primary.test')
    expect(calls.filter((c) => c === 'GET https://primary.test/health').length).toBe(2)
  })

  it('serializes local worker inference queue and rejects all pending promises on termination (Astra F7)', async () => {
    let activeWorkers = 0
    let maxConcurrent = 0
    let inFlight = 0
    let workerSeq = 0
    const createdWorkers: Array<{
      id: number
      terminated: boolean
      onmessage: ((ev: MessageEvent) => void) | null
      onerror: ((ev: ErrorEvent) => void) | null
      postMessage: (msg: { id: number; kind: string }) => void
      terminate: () => void
    }> = []

    const engine = createOfflineEngine({
      baseUrl: 'http://localhost/',
      decodeRgba: async () => ({ width: 2, height: 2, data: new Uint8ClampedArray(16) }),
      workerFactory: () => {
        const wId = ++workerSeq
        activeWorkers++
        const w = {
          id: wId,
          terminated: false,
          onmessage: null as ((ev: MessageEvent) => void) | null,
          onerror: null as ((ev: ErrorEvent) => void) | null,
          postMessage(msg: { id: number; kind: string }) {
            inFlight++
            maxConcurrent = Math.max(maxConcurrent, inFlight)
            setTimeout(() => {
              inFlight--
              if (w.terminated) return
              if (msg.id === 1) {
                w.onmessage?.({ data: { id: msg.id, ok: false, error: 'WASM OOM on job 1' } } as MessageEvent)
              } else {
                w.onmessage?.({ data: { id: msg.id, ok: true, result: mockRaw('small') } } as MessageEvent)
              }
            }, 15)
          },
          terminate() {
            if (!w.terminated) {
              w.terminated = true
              activeWorkers--
            }
          },
        }
        createdWorkers.push(w)
        return w as unknown as Worker
      },
    })

    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/jpeg' })
    const p1 = engine.runLocalInference({ blob, kind: 'full' })
    const p2 = engine.runLocalInference({ blob, kind: 'small' })

    const [r1, r2] = await Promise.allSettled([p1, p2])
    expect(r1.status).toBe('rejected')
    if (r1.status === 'rejected') expect(String(r1.reason)).toMatch(/WASM OOM on job 1/)
    expect(r2.status).toBe('fulfilled')
    // Strictly serialized: never > 1 concurrent worker message!
    expect(maxConcurrent).toBe(1)
    // First Full failure terminated worker #1, then job #2 spawned a fresh worker #2
    expect(createdWorkers.length).toBe(2)
    expect(createdWorkers[0].terminated).toBe(true)

    // Now test explicit worker disposal rejects any active pending promise cleanly
    const terminate = vi.fn()
    const hangingEngine = createOfflineEngine({
      baseUrl: 'http://localhost/',
      decodeRgba: async () => ({ width: 2, height: 2, data: new Uint8ClampedArray(16) }),
      workerFactory: () =>
        ({
          onmessage: null,
          onerror: null,
          postMessage() {
            /* intentionally never replies */
          },
          terminate,
        }) as unknown as Worker,
    })
    const hangingPromise = hangingEngine.runLocalInference({ blob, kind: 'small' })
    await new Promise((r) => setTimeout(r, 15))
    hangingEngine.disposeWorker()
    await expect(hangingPromise).rejects.toThrow(/disposed|terminated/i)
    expect(terminate).toHaveBeenCalledTimes(1)
    engine.disposeWorker()
    expect(activeWorkers).toBe(0)
  })

  it('verifies every model part key in Cache Storage, shell readiness, and Pause vs Cancel cleanup (Astra F3 + F10)', async () => {
    // Minimal in-memory CacheStorage mock supporting keys/match/put/delete
    const buckets = new Map<string, Map<string, Response>>()
    const normUrl = (req: RequestInfo | URL) => {
      const s = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url
      return new URL(s, 'http://localhost/').href
    }
    const makeCache = (name: string): Cache => {
      if (!buckets.has(name)) buckets.set(name, new Map())
      const store = buckets.get(name)!
      return {
        async match(req: RequestInfo | URL) {
          const hit = store.get(normUrl(req))
          return hit ? hit.clone() : undefined
        },
        async put(req: RequestInfo | URL, res: Response) {
          store.set(normUrl(req), res.clone())
        },
        async delete(req: RequestInfo | URL) {
          return store.delete(normUrl(req))
        },
        async keys() {
          return [...store.keys()].map((u) => new Request(u))
        },
      } as unknown as Cache
    }
    const mockCaches = {
      async open(name: string) {
        return makeCache(name)
      },
      async keys() {
        return [...buckets.keys()]
      },
      async delete(name: string) {
        return buckets.delete(name)
      },
    } as unknown as CacheStorage

    const pm = createPackManager({ baseUrl: 'http://localhost/', cacheStorage: mockCaches, hasWebGpu: false })

    // 1. Shell readiness rejects partial shell missing JS/worker or missing critical asset
    const shellCache = await mockCaches.open('lepidoptera-id-shell-abc123')
    await shellCache.put('./index.html', new Response('<html></html>', { status: 200 }))
    expect(await pm.isShellReady()).toBe(false)

    await shellCache.put(
      './__shell_meta.json',
      new Response(
        JSON.stringify({
          buildHash: 'abc123',
          criticalAssets: ['./index.html', './assets/index.js', './assets/inference.worker.js'],
        }),
        { status: 200 },
      ),
    )
    await shellCache.put('./assets/index.js', new Response('console.log(1)', { status: 200 }))
    // Still missing worker chunk!
    expect(await pm.isShellReady()).toBe(false)
    await shellCache.put('./assets/inference.worker.js', new Response('self.onmessage=null', { status: 200 }))
    expect(await pm.isShellReady()).toBe(true)

    // 2. Model part integrity check: populate complete Fast pack -> ready; drop 1 part -> NOT ready!
    const packCache = await mockCaches.open(PACKS_CACHE)
    for (const rf of ORT_WASM_FILES) {
      await packCache.put(new URL(rf.path, 'http://localhost/').href, new Response('ort', { status: 200 }))
    }
    const smallFiles = filesForModelPack('small')
    const storedFiles: Record<string, unknown> = {}
    for (const f of smallFiles) {
      storedFiles[f.name] = { etag: `"sha256-${f.sha256}"`, bytes: f.bytes, role: f.role, sha256: f.sha256 }
      for (let i = 0; i * PART_BYTES < f.bytes; i++) {
        const len = Math.min(f.bytes, (i + 1) * PART_BYTES) - i * PART_BYTES
        await packCache.put(
          new URL(partKey(f.name, i), 'http://localhost/').href,
          new Response(new Uint8Array(1), {
            status: 200,
            headers: { 'x-etag': `"sha256-${f.sha256}"`, 'x-bytes': String(len) },
          }),
        )
      }
    }
    await packCache.put(
      new URL('models/stored.json', 'http://localhost/').href,
      new Response(JSON.stringify({ files: storedFiles, at: new Date().toISOString() }), { status: 200 }),
    )
    expect(await pm.engine.isModelReady('small')).toBe(true)

    // Delete ONE part of student_W2_int8.onnx -> model MUST become NOT ready and missingBytes > 0!
    const studentKey = new URL(partKey('student_W2_int8.onnx', 0), 'http://localhost/').href
    const studentEntry = await packCache.match(studentKey)
    await packCache.delete(studentKey)
    expect(await pm.engine.isModelReady('small')).toBe(false)
    const missing = await pm.engine.getMissingBytes('small')
    expect(missing.missingModelFiles.some((f) => f.name === 'student_W2_int8.onnx')).toBe(true)
    // Restore student part so small is installed again
    await packCache.put(studentKey, studentEntry!)
    expect(await pm.engine.isModelReady('small')).toBe(true)

    // 3. Pause vs Cancel on uncommitted Full model checkpoints (while small remains installed!)
    const fullPartKey = new URL(partKey('bioclip25h_visual_int8.onnx', 0), 'http://localhost/').href
    const fullPieceKey = new URL(pieceKey('bioclip25h_visual_int8.onnx', 1, undefined, 0), 'http://localhost/').href
    const begunKey = new URL('models/begun.json', 'http://localhost/').href
    const dinoKey = new URL(DINOV3_LICENSE_PATH, 'http://localhost/').href

    await packCache.put(fullPartKey, new Response('part0', { status: 200 }))
    await packCache.put(fullPieceKey, new Response('piece0', { status: 200 }))
    await packCache.put(begunKey, new Response('{}', { status: 200 }))
    await packCache.put(dinoKey, new Response('license', { status: 200 }))

    // Pause keeps checkpoints & parts for Resume!
    pm.pausePack('model_full')
    expect(await packCache.match(fullPartKey)).toBeDefined()
    expect(await packCache.match(fullPieceKey)).toBeDefined()

    // Cancel removes uncommitted Full parts/checkpoints/license/begun while preserving installed Small & shared detector/ORT!
    await pm.cancelPack('model_full')
    expect(await packCache.match(fullPartKey)).toBeUndefined()
    expect(await packCache.match(fullPieceKey)).toBeUndefined()
    expect(await packCache.match(begunKey)).toBeUndefined()
    expect(await packCache.match(dinoKey)).toBeUndefined()
    expect(await pm.engine.isModelReady('small')).toBe(true)
    expect(await packCache.match(new URL(partKey('wing_seg_s2.onnx', 0), 'http://localhost/').href)).toBeDefined()
    expect(await packCache.match(new URL(ORT_WASM_FILES[0].path, 'http://localhost/').href)).toBeDefined()
  })

  it('serializes model downloads in packManager and protects shared detector/ORT files during active sibling cleanup (Astra R2 New F1)', async () => {
    const buckets = new Map<string, Map<string, Response>>()
    const normUrl = (req: RequestInfo | URL) => {
      const s = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url
      return new URL(s, 'http://localhost/').href
    }
    const mockCaches = {
      async open(name: string) {
        if (!buckets.has(name)) buckets.set(name, new Map())
        const store = buckets.get(name)!
        return {
          async match(req: RequestInfo | URL) {
            const hit = store.get(normUrl(req))
            return hit ? hit.clone() : undefined
          },
          async put(req: RequestInfo | URL, res: Response) {
            store.set(normUrl(req), res.clone())
          },
          async delete(req: RequestInfo | URL) {
            return store.delete(normUrl(req))
          },
          async keys() {
            return [...store.keys()].map((u) => new Request(u))
          },
        } as unknown as Cache
      },
      async keys() {
        return [...buckets.keys()]
      },
      async delete(name: string) {
        return buckets.delete(name)
      },
    } as unknown as CacheStorage

    let releaseSecondFile!: () => void
    const secondFileGate = new Promise<void>((r) => {
      releaseSecondFile = r
    })
    let hitStudentFetch!: () => void
    const reachedStudentFetch = new Promise<void>((r) => {
      hitStudentFetch = r
    })

    // Seed ORT files + pause on detector fetch after writing detector part to Cache Storage
    // (simulating shared ORT + detector cached mid-download BEFORE stored.json is published!)
    const packCache = await mockCaches.open(PACKS_CACHE)
    const smallFiles = filesForModelPack('small')
    const detectorFile = smallFiles.find((f) => f.role === 'detector')!
    const ortFirstUrl = new URL(ORT_WASM_FILES[0].path, 'http://localhost/').href
    const detectorPartUrl = new URL(partKey(detectorFile.name, 0), 'http://localhost/').href

    for (const rf of ORT_WASM_FILES) {
      await packCache.put(new URL(rf.path, 'http://localhost/').href, new Response('ort', { status: 200 }))
    }

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input)
      if (u === detectorFile.url) {
        await packCache.put(
          detectorPartUrl,
          new Response(new Uint8Array(1), {
            status: 200,
            headers: { 'x-etag': `"sha256-${detectorFile.sha256}"`, 'x-bytes': String(detectorFile.bytes) },
          }),
        )
        hitStudentFetch()
        await Promise.race([
          secondFileGate,
          new Promise<void>((_, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), {
              once: true,
            })
          }),
        ])
      }
      return new Response('stop', { status: 404 })
    })

    const pm = createPackManager({
      baseUrl: 'http://localhost/',
      cacheStorage: mockCaches,
      fetchImpl: mockFetch as unknown as typeof fetch,
      hasWebGpu: false,
    })

    // Start Fast download (paused on student fetch after shared ORT + detector are in Cache Storage)
    const smallTransfer = pm.startModelDownload('small', () => {}).catch(() => {})
    await reachedStudentFetch

    // 1. PackManager strictly serializes model downloads: attempting concurrent Full MUST reject cleanly!
    await expect(pm.startModelDownload('full', () => {})).rejects.toBeInstanceOf(DownloadError)

    // 2. Engine-level shared-file protection: if Full uncommitted cleanup runs while Fast is active
    //    (before stored.json is published!), shared detector & ORT files MUST survive intact!
    const fullOnlyKey = new URL(partKey('bioclip25h_visual_int8.onnx', 0), 'http://localhost/').href
    await packCache.put(fullOnlyKey, new Response('partial-full', { status: 200 }))
    await pm.engine.cleanupUncommittedModel('full')

    expect(await packCache.match(fullOnlyKey)).toBeUndefined()
    expect(await packCache.match(detectorPartUrl)).toBeDefined()
    expect(await packCache.match(ortFirstUrl)).toBeDefined()

    // Release Fast transfer, commit complete Fast manifest (keeping surviving shared detector + ORT),
    // and assert Fast passes isModelReady offline!
    releaseSecondFile()
    await smallTransfer

    const storedFiles: Record<string, unknown> = {}
    for (const f of smallFiles) {
      storedFiles[f.name] = { etag: `"sha256-${f.sha256}"`, bytes: f.bytes, role: f.role, sha256: f.sha256 }
      if (f.name !== detectorFile.name) {
        for (let i = 0; i * PART_BYTES < f.bytes; i++) {
          const len = Math.min(f.bytes, (i + 1) * PART_BYTES) - i * PART_BYTES
          await packCache.put(
            new URL(partKey(f.name, i), 'http://localhost/').href,
            new Response(new Uint8Array(1), {
              status: 200,
              headers: { 'x-etag': `"sha256-${f.sha256}"`, 'x-bytes': String(len) },
            }),
          )
        }
      }
    }
    await packCache.put(
      new URL('models/stored.json', 'http://localhost/').href,
      new Response(JSON.stringify({ files: storedFiles, at: new Date().toISOString() }), { status: 200 }),
    )
    expect(await pm.engine.isModelReady('small')).toBe(true)
  })

  it('derives History headline, stage badge, and matching confidence for immature, egg, genus, and tie results (Astra F8)', () => {
    const baseResult: IdentifyResult = {
      source: 'server',
      modelKind: 'server',
      modelVersion: 'slot1',
      scope: 'union',
      calibrated: true,
      modelBadge: null,
      displayConfidence: {
        species: 0.93,
        genus: 0.96,
        genusName: 'Heliconius',
        genera: { Heliconius: 0.96 },
        method: 'v3_11_beta_slot1',
      },
      headline: { kind: 'species', name: 'Heliconius numata' },
      twoGeneraTie: null,
      rungs: [],
      subspeciesHint: null,
      genus: [['Heliconius', 0.85, 0], ['Melinaea', 0.13, 0]],
      genusAll: [['Heliconius', 0.85, 0], ['Melinaea', 0.13, 0]],
      species: [['Heliconius numata', 0.83, 0, []]],
      speciesAll: [['Heliconius numata', 0.83, 0]],
      subspecies: [],
      subspeciesAll: [],
      wingBox: null,
      boxes: [],
      cropStatus: 'success',
      attnRecrop: false,
      immatureId: null,
      lifeStage: null,
      priorMode: '',
      oorLabel: '',
      oorTitle: '',
      ms: 100,
    }

    // Adult species -> calibrated 0.93
    expect(summarizeHistoryResult(baseResult)).toMatchObject({
      title: 'Heliconius numata',
      italic: true,
      stageBadge: null,
      prob: 0.93,
    })

    // Adult genus -> uses top-1 genus calibrated confidence (0.96), NOT species (0.93)
    expect(
      summarizeHistoryResult({ ...baseResult, headline: { kind: 'genus', genus: 'Heliconius' } }),
    ).toMatchObject({
      title: 'Heliconius sp.',
      italic: true,
      prob: 0.96,
      calibrated: true,
    })

    // Two-genera tie -> MUST use honest uninflated raw shares (never top-1 Beta calibrated >100%)
    expect(
      summarizeHistoryResult({
        ...baseResult,
        headline: { kind: 'tribe', name: 'Ithomiini', p: 1 },
        twoGeneraTie: [
          { genus: 'Heliconius', p: 0.48, species: null },
          { genus: 'Melinaea', p: 0.38, species: null },
        ],
      }),
    ).toMatchObject({
      title: 'Heliconius / Melinaea',
      italic: true,
      prob: null,
      tieProbs: [0.48, 0.38],
      calibrated: false,
    })

    // Unsupported egg -> egg stage badge, NO percentage!
    expect(
      summarizeHistoryResult({
        ...baseResult,
        immatureId: {
          triggered: false,
          stage: 'egg',
          decision_rank: 'unsupported_stage',
          model_version: 'immlep_v1',
          abstain_reason: 'unsupported_stage',
        },
      }),
    ).toMatchObject({
      titleKey: 'immature.egg',
      stageBadge: 'egg',
      prob: null,
    })

    // Larva genus match -> larva badge, genus name & immature genus prob (NOT adult Heliconius!)
    expect(
      summarizeHistoryResult({
        ...baseResult,
        immatureId: {
          triggered: true,
          stage: 'larva',
          route_score: 0.94,
          decision_rank: 'genus',
          family: { name: 'Nymphalidae', prob: 0.98, raw_prob: 0.95 },
          genus: { name: 'Mechanitis', prob: 0.88, raw_prob: 0.82 },
          species: { name: 'Mechanitis polymnia', prob: 0.55, raw_prob: 0.5 },
          top3_genera: [],
          cutoffs: { species: 0.8, genus: 0.7, family: 0.6 },
          model_version: 'immlep_v1',
          abstain_reason: null,
        },
      }),
    ).toMatchObject({
      title: 'Mechanitis sp.',
      italic: true,
      stageBadge: 'larva',
      prob: 0.88,
    })
  })
})

/** The smallest file that passes as a complete JPEG. */
const JPEG = new Uint8Array(64)
JPEG.set([0xff, 0xd8, 0xff], 0)
JPEG.set([0xff, 0xd9], 62)

function memoryCaches() {
  const buckets = new Map<string, Map<string, Response>>()
  const norm = (req: RequestInfo | URL) =>
    new URL(typeof req === 'string' ? req : req instanceof URL ? req.href : req.url, 'http://localhost/').href
  return {
    norm,
    async open(name: string) {
      if (!buckets.has(name)) buckets.set(name, new Map())
      const store = buckets.get(name)!
      return {
        match: async (req: RequestInfo | URL, opts?: CacheQueryOptions) => {
          const url = norm(req)
          const bare = (u: string) => u.split('?')[0]
          const key = opts?.ignoreSearch ? [...store.keys()].find((k) => bare(k) === bare(url)) : url
          return key === undefined ? undefined : store.get(key)?.clone()
        },
        put: async (req: RequestInfo | URL, res: Response) => void store.set(norm(req), res.clone()),
        delete: async (req: RequestInfo | URL) => store.delete(norm(req)),
        keys: async () => [...store.keys()].map((u) => new Request(u)),
      }
    },
    keys: async () => [...buckets.keys()],
    delete: async (name: string) => buckets.delete(name),
  }
}

/** What one origin's `navigator.locks` does for exclusive requests: first come, first served across tabs. */
function sharedLocks() {
  const names: string[] = []
  let tail: Promise<unknown> = Promise.resolve()
  const request = (name: string, options: LockOptions, cb: (lock: Lock | null) => unknown) => {
    names.push(`${name}:${options.mode}`)
    const run = tail.then(() => cb(null))
    tail = run.catch(() => {})
    return run
  }
  return { names, locks: { request } as unknown as Pick<LockManager, 'request'> }
}

/** Run the real public/sw.js as build `hash` and return its install and fetch entry points. */
function loadServiceWorker(
  hash: string,
  critical: string[],
  caches: ReturnType<typeof memoryCaches>,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  optional: string[] = [],
) {
  const code = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8')
    .replace(/__BUILD_HASH__/g, hash)
    .replace('/*__CRITICAL_SHELL_ASSETS__*/[]', JSON.stringify(critical))
    .replace('/*__OPTIONAL_SHELL_ASSETS__*/[]', JSON.stringify(optional))
    .replace('/*__ASSET_INTEGRITY__*/{}', JSON.stringify(Object.fromEntries(critical.map((u) => [u, 'sha256-' + u]))))
  const handlers = new Map<string, (ev: unknown) => void>()
  class SwRequest {
    url: string
    constructor(input: string, public init: RequestInit) {
      this.url = caches.norm(input)
    }
  }
  new Function('self', 'caches', 'fetch', 'Request', code)(
    {
      location: { origin: 'http://localhost', href: 'http://localhost/sw.js' },
      addEventListener: (type: string, fn: (ev: unknown) => void) => handlers.set(type, fn),
    },
    caches,
    (input: string | SwRequest, init?: RequestInit) =>
      typeof input === 'string' ? fetchImpl(caches.norm(input), init) : fetchImpl(input.url, input.init),
    SwRequest,
  )
  return {
    async install() {
      let done: Promise<unknown> = Promise.resolve()
      handlers.get('install')!({ waitUntil: (p: Promise<unknown>) => (done = p) })
      await done
    },
    async get(url: string, mode = 'cors') {
      let res: Promise<Response> | null = null
      handlers.get('fetch')!({
        request: { url: caches.norm(url), method: 'GET', mode, headers: new Headers() },
        respondWith: (p: Promise<Response>) => (res = p),
      })
      return (await res) as unknown as Response
    },
  }
}

describe('Round 1 field-ready regressions', () => {
  afterEach(() => {
    resetServerProbeState()
    vi.unstubAllGlobals()
  })

  const endpoints = { primary: 'https://a.test', fallback: 'https://b.test' }
  const prediction = (extra: object) =>
    new Response(JSON.stringify({ results: [{ full_leaves: [['Mechanitis messenoides', 1]], ...extra }] }))

  it('never uploads the original file name, on the primary or the fallback', async () => {
    const sent: File[] = []
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/predict_raw')) return new Response('{}')
      sent.push(...((init!.body as FormData).getAll('images') as File[]))
      return url.startsWith('https://a.test') ? new Response('', { status: 503 }) : prediction({})
    })
    const photo = new File(['x'], ['CAM', '040123_Napo_Collector.jpg'].join(''), { type: 'image/jpeg' })
    await createServerClient({ endpoints, fetchImpl: fetchImpl as unknown as typeof fetch }).predict({ blob: photo })
    expect(sent.map((f) => f.name)).toEqual(['photo.jpg', 'photo.jpg'])
  })

  it('asks for /metadata once per endpoint and revision, remembers failures, and never borrows another calibration', async () => {
    let revision = 'mystery-rev-1'
    let metadata: () => Promise<Response> = async () => { throw new TypeError('Failed to fetch') }
    let metadataCalls = 0
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/metadata')) { metadataCalls++; return metadata() }
      return url.endsWith('/predict_raw') ? prediction({ pipeline_revision: revision }) : new Response('{}')
    })
    const client = createServerClient({ endpoints, fetchImpl: fetchImpl as unknown as typeof fetch })
    const blob = new Blob(['x'])

    expect((await client.predict({ blob })).betaCal).toBeNull()
    expect((await client.predict({ blob })).betaCal).toBeNull()
    expect(metadataCalls).toBe(1)

    // A new revision is looked up again; coefficients labelled with a different revision are refused.
    const cal = { species: { a: 2, b: 2, c: 0 }, genus: { a: 1, b: 1, c: 0 } }
    revision = 'mystery-rev-2'
    metadata = async () => new Response(JSON.stringify({ pipeline_revision: 'mystery-rev-9', beta_calibration: cal }))
    expect((await client.predict({ blob })).betaCal).toBeNull()
    revision = 'mystery-rev-3'
    metadata = async () => new Response(JSON.stringify({ pipeline_revision: 'mystery-rev-3', beta_calibration: cal }))
    expect((await client.predict({ blob })).betaCal).toMatchObject(cal)
    expect(metadataCalls).toBe(3)
  })

  it('repairs an interrupted install by fetching only what is missing, leaving the previous shell alone', async () => {
    const caches = memoryCaches()
    const critical = ['./', './assets/a.js', './assets/b.js']
    const previous = await caches.open('lepidoptera-id-shell-old')
    await previous.put('./index.html', new Response('old'))
    // The browser killed the worker after two of the files and before the metadata record.
    const partial = await caches.open('lepidoptera-id-shell-new')
    await partial.put('./assets/a.js', new Response('a'))
    await partial.put('./assets/b.js', new Response('broken', { status: 500 }))

    let online = false
    const fetched: [string, unknown][] = []
    const sw = loadServiceWorker('new', critical, caches, async (url, init) => {
      if (!online && url.endsWith('b.js')) throw new TypeError('offline')
      fetched.push([url, init?.integrity])
      return new Response(url.endsWith('.js') ? 'b' : '<html>new', {
        headers: { 'content-type': url.endsWith('.js') ? 'text/javascript' : 'text/html' },
      })
    })
    await expect(sw.install()).rejects.toThrow('offline')
    expect(await partial.match('./assets/a.js')).toBeDefined()
    expect(await partial.match('./__shell_meta.json')).toBeUndefined()

    online = true
    await sw.install()
    expect(fetched).toEqual([
      ['http://localhost/', 'sha256-./'],
      ['http://localhost/assets/b.js', 'sha256-./assets/b.js'],
    ])
    expect(await (await partial.match('./index.html'))!.text()).toBe('<html>new')
    expect(await (await partial.match('./__shell_meta.json'))!.json()).toMatchObject({ criticalAssets: critical })
    expect(await (await previous.match('./index.html'))!.text()).toBe('old')

    await sw.install()
    expect(fetched).toHaveLength(2)
  })

  it('serves previews from the guides pack first, never substitutes a one-sided panel, and boots only entry pages from cache', async () => {
    const caches = memoryCaches()
    const thumb = './confirmar/thumbs/p02.webp'
    let online = true
    const sw = loadServiceWorker('x', ['./'], caches, async (url) => {
      if (!online) throw new TypeError('offline')
      if (url.includes('/thumbs/')) return new Response('from-network')
      return new Response(url.endsWith('.txt') ? 'license' : '<html>x', { headers: { 'content-type': 'text/html' } })
    }, [thumb])
    await sw.install()
    expect(await (await sw.get('./licenses/THIRD-PARTY.txt', 'navigate')).text()).toBe('license')
    online = false
    const packs = await caches.open(PACKS_CACHE)
    await packs.put('./confirmar/panels/p02_s1_a.webp?v=c96450d5ec', new Response('panel-a'))
    await expect(sw.get(`${thumb}?v=1`)).rejects.toThrow('offline')

    // Viewed online once, a preview lasts as long as this build's shell.
    online = true
    expect(await (await sw.get(`${thumb}?v=1`)).text()).toBe('from-network')
    online = false
    expect(await (await sw.get(`${thumb}?v=1`)).text()).toBe('from-network')
    // The pack's copy wins, and survives the shell of any build.
    await packs.put(`${thumb}?v=1`, new Response('from-pack'))
    expect(await (await sw.get(`${thumb}?v=1`)).text()).toBe('from-pack')
    await caches.delete('lepidoptera-id-shell-x')
    expect(await (await sw.get(`${thumb}?v=1`)).text()).toBe('from-pack')
  })

  it('boots only entry pages from cache, and reads an older version\'s plates without ever writing them', async () => {
    const caches = memoryCaches()
    let online = true
    const sw = loadServiceWorker('x', ['./'], caches, async () => {
      if (!online) throw new TypeError('offline')
      return new Response('<html>x', { headers: { 'content-type': 'text/html' } })
    })
    await sw.install()
    online = false
    expect(await (await sw.get('./?utm=1', 'navigate')).text()).toBe('<html>x')
    const packs = await caches.open(PACKS_CACHE)
    await packs.put('./confirmar/cards/es/p02.webp?v=0123456789', new Response('old-plate'))
    expect(await (await sw.get('./confirmar/cards/es/p02.webp')).text()).toBe('old-plate')
    await expect(sw.get('./confirmar/cards/en/p02.webp')).rejects.toThrow('offline')
    // An outdated panel is never shown under the new labels.
    await packs.put('./confirmar/panels/p02_s1_a.webp?v=old', new Response('outdated'))
    await expect(sw.get('./confirmar/panels/p02_s1_a.webp?v=new')).rejects.toThrow('offline')
    expect(await packs.keys()).toHaveLength(2)
  })

  it('holds a model deletion until the sibling download is done with the shared files', async () => {
    const pm = createPackManager({ baseUrl: 'http://localhost/', cacheStorage: memoryCaches() as unknown as CacheStorage })
    const log: string[] = []
    let finish!: () => void
    let started!: () => void
    const downloading = new Promise<void>((r) => (started = r))
    pm.engine.downloadModel = async () => {
      log.push('full:start')
      started()
      await new Promise<void>((r) => (finish = r))
      log.push('full:published')
    }
    pm.engine.cleanupUncommittedModel = async (kind) => void log.push(`${kind}:cleanup`)
    pm.engine.removeModel = async (kind) => void log.push(`${kind}:removed`)

    const full = pm.startModelDownload('full', () => {})
    await downloading
    const removal = pm.removePack('model_small')
    await new Promise((r) => setTimeout(r, 10))
    expect(log).toEqual(['full:start'])
    finish()
    await Promise.all([full, removal])
    expect(log).toEqual(['full:start', 'full:published', 'small:cleanup', 'small:removed'])
  })

  it('saves the field pack without photos the source removed, but still reports other failures', async () => {
    const assets = Object.fromEntries(['ok', 'gone', 'also'].map((id) => [id, { smallUrl: `https://p.test/${id}.jpg`, estimatedBytes: 1 }]))
    const run = (status: number) => {
      const progress: (number | undefined)[] = []
      const pack = createThumbnailPackManager({
        baseUrl: 'http://localhost/',
        cacheStorage: memoryCaches() as unknown as CacheStorage,
        fetchImpl: (async (url: string) =>
          url.endsWith('.json')
            ? new Response(JSON.stringify({ assets, counts: { estimatedTotalBytes: 3 } }))
            : url.includes('gone')
              ? new Response('', { status })
              : new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } })) as unknown as typeof fetch,
      })
      return pack.downloadFieldPack((p) => progress.push(p.skippedCount)).then((r) => ({ ...r, last: progress.at(-1) }))
    }
    for (const status of [403, 404, 410]) {
      expect(await run(status)).toEqual({ downloaded: 2, failed: 0, skippedCount: 1, last: 1 })
    }
    expect(await run(400)).toMatchObject({ downloaded: 2, failed: 1, skippedCount: 0 })
  })

  it('maps every download failure to a UI code instead of an internal message', () => {
    expect([
      new DownloadError('refused', 'Storage quota exceeded'),
      new DownloadError('network', 'stalled'),
      new DownloadError('corrupt'),
      new DownloadError('refused', 'another-model-download-active'),
      new DownloadError('refused', 'Incomplete field pack'),
      new DownloadError('refused', 'HTTP 404'),
      new Error('x is undefined'),
    ].map(transferErrorCode)).toEqual(['quota', 'network', 'corrupt', 'busy', 'incomplete', 'server', 'failed'])
  })

  it('skips unlicensed iNaturalist photos and uses the next licensed one', async () => {
    const photo = (id: number, license_code: string | null, attribution = `(c) Observer ${id}`) =>
      ({ id, url: `https://p.test/${id}/square.jpg`, attribution, license_code })
    const fetchImpl = async (url: string) =>
      url.includes('api.inaturalist.org')
        ? new Response(JSON.stringify({ results: [
            { id: 1, uri: 'https://www.inaturalist.org/observations/1', photos: [photo(10, null), photo(11, 'cc-by')] },
            { id: 2, uri: 'https://www.inaturalist.org/observations/2', photos: [photo(20, null), photo(21, 'cc-by', ' ')] },
          ] }))
        : new Response('', { status: 404 })
    const client = createRefPhotoClient({ baseUrl: 'http://localhost/', fetchImpl: fetchImpl as unknown as typeof fetch })
    const { photos } = await client.fieldReferences('Mechanitis messenoides', { online: true, showAllPlaces: true })
    expect(photos).toHaveLength(1)
    expect(photos[0]).toMatchObject({ license: 'CC-BY', credit: '(c) Observer 11', url: 'https://p.test/11/large.jpg' })
  })
})

describe('Round 2 field-ready regressions', () => {
  const realFiles = PUBLIC_FILES.map((f) => ({ ...f }))

  /** Shrink every model file to a few bytes so the real download, hash and publish path runs. */
  async function useTinyModelFiles() {
    const bodies = new Map<string, Uint8Array<ArrayBuffer>>()
    for (const f of PUBLIC_FILES) {
      const body = new TextEncoder().encode(f.name)
      const sha256 = await sha256Hex(body.buffer)
      Object.assign(f, { bytes: body.length, sha256, parts: [sha256] })
      bodies.set(f.url, body)
    }
    return bodies
  }

  /** Two tabs: independent managers over one Cache Storage, with a hook to hold tab A at a chosen point. */
  async function twoTabs(locks: Pick<LockManager, 'request'> | null) {
    vi.stubGlobal('Blob', NodeBlob) // jsdom's Blob has no arrayBuffer()
    const bodies = await useTinyModelFiles()
    const caches = memoryCaches()
    let release!: () => void
    let reached!: () => void
    const released = new Promise<void>((r) => (release = r))
    const barrier = {
      at: '',
      matchAt: '',
      onMatch: null as ((url: string) => void) | null,
      onPut: null as ((url: string) => void) | null,
      reached: new Promise<void>((r) => (reached = r)),
      release,
    }
    const hold = async (url: string) => {
      barrier.onPut?.(url)
      if (!barrier.at || !url.endsWith(barrier.at)) return
      barrier.at = ''
      reached()
      await released
    }
    const holdMatch = async (url: string) => {
      barrier.onMatch?.(url)
      if (!barrier.matchAt || !url.endsWith(barrier.matchAt)) return
      barrier.matchAt = ''
      reached()
      await released
    }
    const cacheStorage = {
      ...caches,
      open: async (name: string) => {
        const cache = await caches.open(name)
        return {
          ...cache,
          match: async (req: RequestInfo | URL) => {
            await holdMatch(String(req))
            return cache.match(req)
          },
          put: async (req: RequestInfo | URL, res: Response) => {
            await hold(String(req))
            return cache.put(req, res)
          },
        }
      },
    } as unknown as CacheStorage
    const fetchImpl = (async (url: string) => {
      await hold(url)
      return new Response(bodies.get(url) ?? 'static')
    }) as unknown as typeof fetch
    const open = () => createPackManager({ baseUrl: 'http://localhost/', cacheStorage, fetchImpl, hasWebGpu: false, locks })
    const cache = await caches.open(PACKS_CACHE)
    const has = async (path: string) => Boolean(await cache.match(new URL(path, 'http://localhost/')))
    const stored = async () =>
      Object.keys((await (await cache.match('http://localhost/models/stored.json'))!.json()).files).sort()
    return { a: open(), b: open(), barrier, has, stored }
  }
  const namesFor = (kind: 'small' | 'full') => filesForModelPack(kind).map((f) => f.name).sort()
  const detector = PUBLIC_FILES.find((f) => f.role === 'detector')!.name

  afterEach(() => {
    PUBLIC_FILES.forEach((f, i) => Object.assign(f, realFiles[i]))
    vi.unstubAllGlobals()
    resetServerProbeState()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('makes a deletion in one tab wait until the download in another tab is published', async () => {
    const { names, locks } = sharedLocks()
    const { a, b, barrier, has, stored } = await twoTabs(locks)
    await a.startModelDownload('small', () => {})
    expect(await b.engine.readyMap()).toEqual({ small: true, full: false })

    // Hold tab A on the very write that publishes Full, after its last check of the shared files.
    barrier.at = 'models/stored.json'
    const full = a.startModelDownload('full', () => {})
    await barrier.reached
    let removed = false
    const removal = b.removePack('model_small').then(() => (removed = true))
    await new Promise((r) => setTimeout(r, 20))
    expect(removed).toBe(false)
    expect(await stored()).toEqual(namesFor('small'))

    barrier.release()
    await Promise.all([full, removal])
    expect(await stored()).toEqual(namesFor('full'))
    for (const f of ORT_WASM_FILES) expect(await has(f.path)).toBe(true)
    expect(await has(partKey(detector, 0))).toBe(true)
    expect(await a.engine.readyMap()).toEqual({ small: false, full: true })
    expect(new Set(names)).toEqual(new Set(['lepidoptera-id-models:exclusive']))
  })

  it('without Web Locks, refuses to publish a model whose shared files another tab deleted', async () => {
    const { a, b, barrier, has, stored } = await twoTabs(null)
    await a.startModelDownload('small', () => {})

    // Tab A has already accepted the shared runtime and detector when tab B deletes them.
    barrier.at = 'bioclip25h_visual_int8.onnx'
    const full = a.startModelDownload('full', () => {})
    const outcome = expect(full).rejects.toMatchObject({ kind: 'changed' })
    await barrier.reached
    await b.removePack('model_small')
    expect(await has(ORT_WASM_FILES[0].path)).toBe(false)
    barrier.release()
    await outcome
    expect(await stored()).toEqual([])
    expect(await a.engine.readyMap()).toEqual({ small: false, full: false })

    // Trying again fetches what is missing and finishes.
    await a.startModelDownload('full', () => {})
    expect(await a.engine.readyMap()).toEqual({ small: false, full: true })
  })

  it('cancelling during final intact-pack verification never publishes the cancelled model', async () => {
    const { locks } = sharedLocks()
    const { a, barrier, stored } = await twoTabs(locks)
    await a.startModelDownload('small', () => {})
    expect(await a.engine.readyMap()).toEqual({ small: true, full: false })

    // After the last Full part is written, match #1 is verifyWholeFileSha256 and match #2 is isPackIntact.
    const fullFiles = filesForModelPack('full')
    const lastFullPart = partKey(fullFiles[fullFiles.length - 1].name, 0)
    let wroteLastPart = false
    let readsAfterPut = 0
    barrier.onPut = (url) => {
      if (url.endsWith(lastFullPart)) wroteLastPart = true
    }
    barrier.onMatch = (url) => {
      if (wroteLastPart && url.endsWith(lastFullPart)) {
        readsAfterPut++
        if (readsAfterPut === 2) {
          barrier.onMatch = null
          barrier.matchAt = lastFullPart
        }
      }
    }
    const full = a.startModelDownload('full', () => {})
    const outcome = expect(full).rejects.toMatchObject({ kind: 'cancelled' })
    await barrier.reached
    const cancel = a.cancelPack('model_full')
    barrier.release()
    await outcome
    await cancel

    expect(await stored()).toEqual(namesFor('small'))
    expect(await a.engine.readyMap()).toEqual({ small: true, full: false })
  })

  it('applies /metadata coefficients to a named model only when the metadata names that model', async () => {
    const cal = { species: { a: 2, b: 2, c: 0 }, genus: { a: 1, b: 1, c: 0 } }
    const run = async (result: object, metadata: object) => {
      resetServerProbeState()
      const fetchImpl = (async (url: string) =>
        new Response(JSON.stringify(
          url.endsWith('/metadata')
            ? metadata
            : { results: [{ full_leaves: [['Heliconius numata', 0.7], ['Melinaea mothone', 0.3]], leaves: [['Heliconius numata', 0.7], ['Melinaea mothone', 0.3]], ...result }] },
        ))) as unknown as typeof fetch
      const client = createServerClient({ endpoints: { primary: 'https://a.test', fallback: '' }, fetchImpl })
      const ranked = rankInferenceResult(await client.predict({ blob: new Blob(['x']) }))
      return { method: ranked.displayConfidence?.method ?? null, history: summarizeHistoryResult(ranked) }
    }
    const raw = { method: null, history: { prob: 0.7, calibrated: false } }
    const published = { beta_calibration: { ...cal, method: 'published' } }

    for (const rev of ['3m-fp32-s17010', 'experimental-slot1-retrained']) {
      expect(await run({ pipeline_revision: rev }, published)).toMatchObject(raw)
      expect(await run({ pipeline_revision: rev }, { ...published, pipeline_revision: 'other' })).toMatchObject(raw)
      expect(await run({ pipeline_revision: rev }, { ...published, pipeline_revision: rev })).toMatchObject({
        method: 'published', history: { calibrated: true },
      })
      // Coefficients sent with the prediction itself need no second identity check.
      expect((await run({ pipeline_revision: rev, ...published }, {})).method).toBe('published')
    }
    // Conflicting pipeline_revision must be rejected even if metadata.head matches the prediction revision.
    expect(await run({ pipeline_revision: 'rev-A' }, { ...published, pipeline_revision: 'rev-B', head: 'rev-A' })).toMatchObject(raw)
    // Unnamed prediction must NOT inherit named metadata (whether named by revision or head).
    expect(await run({}, { ...published, head: 'head-7' })).toMatchObject(raw)
    expect(await run({}, { ...published, pipeline_revision: 'rev-A' })).toMatchObject(raw)
    // Literal revision 'server' must not collide with the unnamed-prediction fallback.
    expect(await run({ pipeline_revision: 'server' }, published)).toMatchObject(raw)
    expect((await run({ pipeline_revision: 'server' }, { ...published, pipeline_revision: 'server' })).method).toBe('published')
    // Head-only predictions match metadata.head; truly unnamed predictions accept truly unnamed metadata.
    expect((await run({ head: 'head-7' }, { ...published, head: 'head-7' })).method).toBe('published')
    expect((await run({}, published)).method).toBe('published')
  })

  it('reports removed photos only for a finished field pack, and forgets them on cancel and delete', async () => {
    const state = await import('../../src/lib/appState')
    const { packManager: manager, packTransfers } = state
    const tr = packTransfers.field_thumbs
    vi.spyOn(manager, 'snapshot').mockImplementation(async () => ({ ...state.packSnapshot.value, queuedPacks: [] }))
    vi.spyOn(manager, 'cancelPack').mockResolvedValue()
    vi.spyOn(manager, 'removePack').mockResolvedValue()
    const progress = { doneCount: 1, totalCount: 3, doneBytes: 1, totalBytes: 3, skippedCount: 1 }
    let settle!: (err?: Error) => void
    vi.spyOn(manager, 'startMediaDownload').mockImplementation((_id, report) => {
      report(progress)
      return new Promise<void>((resolve, reject) => { settle = (err) => (err ? reject(err) : resolve()) })
    })

    // skip -> pause -> cancel
    let run = state.startPackTransfer('field_thumbs')
    expect(tr.doneCount).toBe(1)
    expect(tr.skippedCount).toBe(0)
    state.pausePackTransfer('field_thumbs')
    settle(new DownloadError('cancelled'))
    await run
    expect(tr).toMatchObject({ phase: 'paused', skippedCount: 0 })
    await state.cancelPackTransfer('field_thumbs')
    expect(tr.skippedCount).toBe(0)

    // skip -> error
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    run = state.startPackTransfer('field_thumbs')
    settle(new DownloadError('network'))
    await run
    expect(tr).toMatchObject({ phase: 'error', skippedCount: 0 })

    // partial success -> restart -> partial success -> delete
    run = state.startPackTransfer('field_thumbs')
    settle()
    await run
    expect(tr).toMatchObject({ active: false, skippedCount: 1 })
    run = state.startPackTransfer('field_thumbs')
    expect(tr.skippedCount).toBe(0)
    settle()
    await run
    expect(tr.skippedCount).toBe(1)
    const deletion = state.deletePackById('field_thumbs')
    expect(tr.skippedCount).toBe(0)
    await deletion
    expect(tr.skippedCount).toBe(0)
  })
})

describe('Field transfer safety', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('keeps boot independent of media metadata and retries a rejected index', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(new Response('{"count":1}'))
    const pm = createPackManager({ fetchImpl })
    vi.spyOn(pm.engine, 'readyMap').mockResolvedValue({ small: false, full: false })
    await pm.snapshot(false)
    expect(fetchImpl).not.toHaveBeenCalled()
    await expect(pm.thumbs.loadMuseumIndex()).rejects.toMatchObject({ kind: 'network' })
    await Promise.all([pm.thumbs.loadMuseumIndex(), pm.thumbs.loadMuseumIndex()])
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('reserves before persistence, serializes restarts and fences stale progress', async () => {
    const pm = createPackManager()
    const progress = vi.fn()
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const run = vi.spyOn(pm.thumbs, 'downloadMuseumPack').mockImplementationOnce(async (report) => {
      await pending
      report({ doneCount: 1, totalCount: 1, doneBytes: 42, totalBytes: 42 })
    }).mockResolvedValue(undefined)
    const first = pm.startMediaDownload('museum_wings', progress)
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    pm.pausePack('museum_wings')
    const second = pm.startMediaDownload('museum_wings', progress)
    const cancel = pm.cancelPack('museum_wings')
    const third = pm.startMediaDownload('museum_wings', progress)
    await Promise.resolve()
    expect(run).toHaveBeenCalledTimes(1)
    release()
    const results = await Promise.allSettled([first, second, cancel, third])
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'fulfilled', 'fulfilled'])
    expect(run).toHaveBeenCalledTimes(2)
    expect(progress).not.toHaveBeenCalled()
  })

  it('classifies network, abort and quota failures without retrying quota errors', async () => {
    const put = vi.fn().mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    const cache = { put } as unknown as Cache
    for (const [error, kind] of [[new TypeError('offline'), 'network'], [new DOMException('', 'AbortError'), 'cancelled']]) {
      await expect(fetchAndCacheNonOpaque(cache, '/photo', {
        fetchImpl: async () => { throw error },
      })).rejects.toMatchObject({ kind })
    }
    const failure = await fetchAndCacheNonOpaque(cache, '/photo', {
      fetchImpl: async () => new Response(JPEG),
    }).catch((error) => error)
    expect(failure).toBeInstanceOf(DownloadError)
    expect(failure.kind).toBe('refused')
    expect(isQuotaError(failure)).toBe(true)
  })

  it('defers SW reload until transfers and retained photos are both clear', async () => {
    const { nextTick } = await import('vue')
    const { deferUntilIdle } = await import('../../src/lib/pwa/useSwRegister')
    const { packTransfers, activeHasPhotos } = await import('../../src/lib/appState')
    const reload = vi.fn()
    packTransfers.guides.active = true
    deferUntilIdle(reload)
    expect(reload).not.toHaveBeenCalled()
    activeHasPhotos.value = true
    packTransfers.guides.active = false
    await nextTick()
    expect(reload).not.toHaveBeenCalled()
    activeHasPhotos.value = false
    await nextTick()
    expect(reload).toHaveBeenCalledTimes(1)
  })
  it('drains the persisted queue on startup in order and skips cancelled entries', async () => {
    const state = await import('../../src/lib/appState')
    const { packManager: manager } = state
    const ids = ['guides', 'field_thumbs', 'museum_wings'] as const
    for (const id of ids) manager.queuePackWhileOffline(id)
    vi.spyOn(manager, 'snapshot').mockImplementation(async () => ({
      ...state.packSnapshot.value, queuedPacks: [],
    }))
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const downloads = vi.spyOn(manager, 'startMediaDownload')
      .mockImplementationOnce(() => pending).mockResolvedValue(undefined)
    const upgrade = vi.spyOn(manager, 'upgradeGuides').mockResolvedValue()
    state.initAppState()
    await vi.waitFor(() => expect(downloads).toHaveBeenCalledTimes(1))
    // Files of an older version are looked at once, before the queue is read.
    expect(upgrade).toHaveBeenCalledTimes(1)
    await state.cancelPackTransfer('field_thumbs')
    expect(downloads).toHaveBeenCalledTimes(1)
    release()
    await vi.waitFor(() => expect(downloads.mock.calls.map(([id]) => id)).toEqual(['guides', 'museum_wings']))
  })

})

describe('Bilingual Confirmar guides pack', () => {
  const publicFile = (rel: string) => readFileSync(resolve(process.cwd(), 'public', rel))
  const guideJson = publicFile('confirmar/confirmar_native_guides.json').toString('utf8')
  const doc = JSON.parse(guideJson) as NativeGuideDoc
  const guides = Object.values(doc.guides)
  const imagesOf = (g: (typeof guides)[number]) => [...guidePanels(g), g.thumb]
  const images = guides.flatMap(imagesOf)
  const COUNT = 369 + 91
  const BYTES = 6_298_884
  const BASE = 'http://localhost/'
  const PLATES = ['confirmar/cards/en/p02.webp?v=1', 'confirmar/cards/es/p02.webp?v=1']
  const OUTDATED = ['confirmar/panels/p02_s1_a.webp?v=0000000000', 'confirmar/thumbs/p02.webp?v=0000000000']

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  const webp = (body: Uint8Array | string) => new Response(body as BodyInit, { headers: { 'content-type': 'image/webp' } })
  const fileAt = (url: string) => publicFile(new URL(url).pathname.replace(/^.*(?=confirmar\/)/, ''))

  /** One device: pack managers over one in-memory cache, with a fetch that `onImage` can fail, replace or delay. */
  async function device(
    onImage: (url: string, nth: number) => Promise<Response | void> | Response | void = () => {},
    { locks = null, base = BASE }: { locks?: Pick<LockManager, 'request'> | null; base?: string } = {},
  ) {
    const caches = memoryCaches()
    const requests: string[] = []
    let running = 0
    let peak = 0
    const hook = { onImage }
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('confirmar_native_guides.json')) return new Response(guideJson)
      requests.push(url)
      peak = Math.max(peak, ++running)
      try {
        return (await hook.onImage(url, requests.length)) ?? webp(fileAt(url))
      } finally {
        running--
      }
    }) as unknown as typeof fetch
    const open = () => createPackManager({ baseUrl: base, cacheStorage: caches as unknown as CacheStorage, fetchImpl, locks })
    const cache = await caches.open(PACKS_CACHE)
    const put = (path: string, body: Uint8Array | string = 'old') => cache.put(new URL(path, base), new Response(body as BodyInit))
    const keys = async (part = '') => (await cache.keys()).map((r) => r.url).filter((u) => u.includes(part))
    return { pm: open(), open, requests, hook, put, keys, cache, peak: () => peak }
  }

  it('downloads all 369 panels and 91 previews once for both languages', async () => {
    const { pm, open, requests, keys, peak } = await device()
    expect(await pm.guides.status()).toEqual({ cached: 0, cachedBytes: 0, total: 91, totalBytes: BYTES })
    expect(await pm.guides.isGuideCached('w6_01')).toBe(false)
    const seen: { doneCount: number; totalCount: number; doneBytes: number; totalBytes: number }[] = []
    await pm.startMediaDownload('guides', (p) => seen.push(p))

    expect((await keys()).sort()).toEqual(images.map((p) => panelUrl(p, BASE)).sort())
    expect(await keys('/confirmar/panels/')).toHaveLength(369)
    expect(await keys('/confirmar/thumbs/')).toHaveLength(91)
    expect(requests).toHaveLength(COUNT)
    expect(peak()).toBeLessThanOrEqual(4)
    expect(seen[0]).toMatchObject({ doneCount: 0, totalCount: COUNT, doneBytes: 0 })
    expect(seen.at(-1)).toMatchObject({ doneCount: COUNT, totalCount: COUNT, doneBytes: BYTES, totalBytes: BYTES })
    expect(seen.map((p) => p.doneCount)).toEqual(seen.map((p) => p.doneCount).sort((a, b) => a - b))
    expect(await pm.guides.status()).toEqual({ cached: 91, cachedBytes: BYTES, total: 91, totalBytes: BYTES })
    expect(await pm.guides.isGuideCached('w6_01')).toBe(true)
    expect(await pm.guides.isGuideCached('no_such_guide')).toBe(false)

    // A later visit finds everything and asks the network for nothing.
    await open().startMediaDownload('guides', () => {})
    expect(requests).toHaveLength(COUNT)
  })

  it('keeps finished images after a failure, reports the partial pack and resumes with the rest', async () => {
    const { pm, requests, hook, keys } = await device((_url, nth) => (nth > 100 ? new Response('', { status: 404 }) : undefined))
    await expect(pm.startMediaDownload('guides', () => {})).rejects.toMatchObject({ kind: 'refused' })
    const saved = new Set(await keys())
    expect(saved.size).toBe(100)

    const isSaved = (p: (typeof images)[number]) => saved.has(panelUrl(p, BASE))
    const complete = guides.filter((g) => imagesOf(g).every(isSaved)).map((g) => g.cardId)
    const partial = guides.find((g) => guidePanels(g).some(isSaved) && !guidePanels(g).every(isSaved))
    expect(complete.length).toBeGreaterThan(0)
    expect(await pm.guides.status()).toMatchObject({
      cached: complete.length,
      cachedBytes: images.filter(isSaved).reduce((sum, p) => sum + p.bytes, 0),
    })
    expect([...(await pm.guides.cachedGuideIds())].sort()).toEqual(complete.sort())
    expect(await pm.guides.isGuideCached(complete[0])).toBe(true)
    if (partial) expect(await pm.guides.isGuideCached(partial.cardId)).toBe(false)

    hook.onImage = () => {}
    requests.length = 0
    const first: number[] = []
    await pm.startMediaDownload('guides', (p) => first.push(p.doneCount))
    expect(first[0]).toBe(100)
    expect(requests).toHaveLength(COUNT - 100)
    expect(requests.some((url) => saved.has(url))).toBe(false)
    expect((await pm.guides.status()).cached).toBe(91)
  })

  it('counts a guide only when every file is there and correct, also for files saved without a check', async () => {
    const { pm, put, requests } = await device()
    const guide = doc.guides.w6_01
    const [first, ...rest] = guidePanels(guide)
    const real = (image: { path: string }) => new Uint8Array(publicFile(image.path))
    for (const panel of rest) await put(panelUrl(panel, BASE), real(panel))
    const restBytes = rest.reduce((sum, p) => sum + p.bytes, 0)
    expect(await pm.guides.isGuideCached('w6_01')).toBe(false)
    expect(await pm.guides.status()).toMatchObject({ cached: 0, cachedBytes: restBytes })

    // Right name, wrong picture
    await put(panelUrl(first, BASE), real(rest[0]))
    expect(await pm.guides.isGuideCached('w6_01')).toBe(false)
    expect(await pm.guides.status()).toMatchObject({ cached: 0, cachedBytes: restBytes })

    await pm.startMediaDownload('guides', () => {})
    expect(requests).toHaveLength(COUNT - rest.length)
    expect(requests).toContain(panelUrl(first, BASE))
    expect(await pm.guides.isGuideCached('w6_01')).toBe(true)

    // Reading and exporting need the panels alone; the saved count also needs the preview.
    const other = await device()
    for (const panel of guidePanels(guide)) await other.put(panelUrl(panel, BASE), real(panel))
    expect(await other.pm.guides.isGuideCached('w6_01')).toBe(true)
    expect(await other.pm.guides.countCachedGuides()).toBe(0)
    await other.put(panelUrl(guide.thumb, BASE), real(guide.thumb))
    expect(await other.pm.guides.countCachedGuides()).toBe(1)
  })

  it.each([
    ['another valid WebP', (url: string) => webp(url.includes('p02_s1_a') ? publicFile('confirmar/panels/p02_s1_b.webp') : fileAt(url))],
    ['a picture of the right size with one changed byte', (url: string) => { const b = Buffer.from(fileAt(url)); b[b.length >> 1] ^= 1; return webp(b) }],
    ['a truncated 200', (url: string) => webp(fileAt(url).subarray(0, -200))],
    ['a page instead of the picture', () => new Response('<!doctype html><title>Sign in</title>', { headers: { 'content-type': 'text/html' } })],
  ])('refuses %s, and saves the right file on the next try', async (_name, bad) => {
    const target = panelUrl(doc.guides.p02.steps[0].panels[0], BASE)
    const { pm, keys, hook, requests } = await device((url) => (url === target ? bad(url) : undefined))
    await expect(pm.startMediaDownload('guides', () => {})).rejects.toMatchObject({ kind: 'corrupt' })
    // Asked twice: the second time past the browser's own HTTP cache.
    expect(requests.filter((url) => url === target)).toHaveLength(2)
    expect(await keys()).not.toContain(target)
    expect(await pm.guides.isGuideCached('p02')).toBe(false)
    hook.onImage = () => {}
    await pm.startMediaDownload('guides', () => {})
    expect((await pm.guides.status()).cached).toBe(91)
  })

  it('recognises complete image files by their own bytes', async () => {
    const file = new Uint8Array(publicFile(images[0].path))
    expect(completeImageType(file)).toBe('image/webp')
    expect(completeImageType(file.subarray(0, -1))).toBeNull()
    expect(completeImageType(JPEG)).toBe('image/jpeg')
    expect(completeImageType(JPEG.subarray(0, 60))).toBeNull()
    const png = new Uint8Array(readFileSync(resolve(process.cwd(), 'public/icons/icon-192.png')))
    expect(completeImageType(png)).toBe('image/png')
    expect(completeImageType(png.subarray(0, -20))).toBeNull()
    expect(completeImageType(new TextEncoder().encode('Service unavailable, please try again later'))).toBeNull()
    expect(completeImageType(new Uint8Array())).toBeNull()

    const { cache, keys } = await device()
    const save = (res: Response) =>
      fetchAndCacheNonOpaque(cache as unknown as Cache, 'https://photos.test/1.jpg', { fetchImpl: async () => res, externalCors: true })
    await expect(save(new Response(JPEG.subarray(0, 60), { headers: { 'content-type': 'image/jpeg' } }))).rejects.toMatchObject({ kind: 'corrupt' })
    await expect(save(new Response(JPEG, { headers: { 'content-type': 'application/json' } }))).rejects.toMatchObject({ kind: 'corrupt' })
    expect(await keys()).toEqual([])
    await save(new Response(JPEG, { headers: { 'content-type': 'binary/octet-stream' } }))
    expect((await cache.match('https://photos.test/1.jpg'))!.headers.get('content-type')).toBe('image/jpeg')
  })

  it('leaves nothing behind when a download is cancelled and removed while images are still arriving', async () => {
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    let reached!: () => void
    const waiting = new Promise<void>((r) => (reached = r))
    // These responses ignore the abort, like a file that had already arrived when the user cancelled.
    const { pm, put, keys, requests } = await device(async (_url, nth) => {
      if (nth <= 20) return
      if (nth === 24) reached()
      await held
    })
    await put('data/museum_wings/keep.webp')
    const outcome = expect(pm.startMediaDownload('guides', () => {})).rejects.toMatchObject({ kind: 'cancelled' })
    await waiting
    const cancel = pm.cancelPack('guides')
    const removal = pm.removePack('guides')
    release()
    await Promise.all([outcome, cancel, removal])
    await new Promise((r) => setTimeout(r, 20))
    expect(requests).toHaveLength(24)
    expect(await keys()).toEqual([`${BASE}data/museum_wings/keep.webp`])
    expect(await pm.guides.status()).toMatchObject({ cached: 0, cachedBytes: 0 })
  })

  describe('upgrading from the full-page plates of an older version', () => {
    it('keeps the plates and queues the new pack when the app starts offline', async () => {
      const { pm, put, keys, requests } = await device()
      for (const path of PLATES) await put(path)
      await pm.upgradeGuides()
      expect((await keys()).sort()).toEqual(PLATES.map((p) => BASE + p).sort())
      expect(readQueuedPacks()).toEqual(['guides'])
      expect(requests).toEqual([])
      expect((await pm.guides.status()).legacyPlates).toBe(2)
      expect(await pm.guides.legacyPlateUrl('p02', 'es')).toBe(`${BASE}confirmar/cards/es/p02.webp`)
      expect(await pm.guides.legacyPlateUrl('p03', 'es')).toBeNull()
    })

    it('keeps the plates even when the guide list itself cannot be read', async () => {
      const caches = memoryCaches()
      const cache = await caches.open(PACKS_CACHE)
      await cache.put(BASE + PLATES[0], new Response('old'))
      const pm = createPackManager({
        baseUrl: 'http://localhost/', cacheStorage: caches as unknown as CacheStorage, locks: null,
        fetchImpl: async () => { throw new TypeError('offline') },
      })
      await pm.upgradeGuides()
      expect(await cache.keys()).toHaveLength(1)
      expect(readQueuedPacks()).toEqual(['guides'])
    })

    it('falls back to the plate in the other language', async () => {
      const { pm, put } = await device()
      await put(PLATES[0])
      expect(await pm.guides.legacyPlateUrl('p02', 'es')).toBe(`${BASE}confirmar/cards/en/p02.webp`)
    })

    it('frees old files only after an interrupted migration is complete', async () => {
      const other = 'data/museum_wings/keep.webp'
      const { pm, open, put, keys, hook } = await device((_url, nth) => (nth > 300 ? new Response('', { status: 404 }) : undefined))
      for (const path of [...PLATES, ...OUTDATED, other]) await put(path)
      await pm.upgradeGuides()
      await expect(pm.startMediaDownload('guides', () => {})).rejects.toMatchObject({ kind: 'refused' })
      expect(await keys('/confirmar/cards/')).toHaveLength(2)
      expect(await keys('v=0000000000')).toHaveLength(2)

      // Next start: still incomplete, so it is queued again and nothing is lost.
      localStorage.clear()
      const next = open()
      await next.upgradeGuides()
      expect(readQueuedPacks()).toEqual(['guides'])
      expect(await keys('/confirmar/cards/')).toHaveLength(2)

      hook.onImage = () => {}
      await next.startMediaDownload('guides', () => {})
      expect(await keys('/confirmar/cards/')).toEqual([])
      expect(await keys('v=0000000000')).toEqual([])
      expect(await keys()).toHaveLength(COUNT + 1)
      expect(readQueuedPacks()).toEqual([])

      // Plates left beside a complete pack are freed at the next start, with nothing to download.
      await put(PLATES[0])
      await open().upgradeGuides()
      expect(await keys('/confirmar/cards/')).toEqual([])
      expect(readQueuedPacks()).toEqual([])
    })

    it('checks the pack again before freeing anything, in case another tab deleted a file meanwhile', async () => {
      const { pm, put, keys, cache } = await device()
      await pm.startMediaDownload('guides', () => {})
      for (const path of [...PLATES, ...OUTDATED]) await put(path)
      expect(await pm.guides.upgradeState()).toBe('complete')
      await cache.delete(panelUrl(images[0], BASE))
      await pm.guides.pruneSuperseded()
      expect(await keys('/confirmar/cards/')).toHaveLength(PLATES.length)
      expect(await keys('v=0000000000')).toHaveLength(OUTDATED.length)
    })

    it('queues the pack when a new version changed some pictures, but not for a partial download', async () => {
      const { pm, put } = await device()
      const panel = images[0]
      await put(panelUrl(panel, BASE), new Uint8Array(publicFile(panel.path)))
      await pm.upgradeGuides()
      expect(readQueuedPacks()).toEqual([])
      await put(OUTDATED[0])
      await pm.upgradeGuides()
      expect(readQueuedPacks()).toEqual(['guides'])
    })

    it('frees the plates when the user deletes the pack', async () => {
      const { pm, put, keys } = await device()
      for (const path of [...PLATES, ...OUTDATED, 'data/museum_wings/keep.webp']) await put(path)
      await pm.removePack('guides')
      expect(await keys()).toEqual([`${BASE}data/museum_wings/keep.webp`])
    })
  })

  it('never touches the files of another app on the same origin', async () => {
    const base = 'http://localhost/lepidoptera/index.html'
    const foreign = [
      '/confirmar/panels/p02_s1_a.webp?v=0000000000', '/confirmar/cards/en/p02.webp?v=1',
      '/other-app/confirmar/panels/x.webp?v=1', '/other-app/confirmar/thumbs/x.webp?v=1',
      '/lepidoptera/other/confirmar/cards/en/x.webp',
    ].map((path) => `http://localhost${path}`)
    const { pm, put, keys } = await device(undefined, { base })
    for (const url of foreign) await put(url)
    await pm.upgradeGuides()
    expect(readQueuedPacks()).toEqual([])
    expect((await pm.guides.status()).legacyPlates).toBeUndefined()

    await put('confirmar/cards/en/p02.webp?v=1')
    await pm.startMediaDownload('guides', () => {})
    expect(await keys('http://localhost/lepidoptera/confirmar/cards/')).toEqual([])
    expect(await keys('http://localhost/lepidoptera/confirmar/')).toHaveLength(COUNT)
    await pm.removePack('guides')
    expect((await keys()).sort()).toEqual([...foreign].sort())
  })

  describe('with two tabs open', () => {
    /** Holds tab A's download at its 200th file while tab B deletes the pack. */
    async function deleteDuringDownload(locks: Pick<LockManager, 'request'> | null) {
      let release!: () => void
      const held = new Promise<void>((r) => (release = r))
      let reached!: () => void
      const waiting = new Promise<void>((r) => (reached = r))
      const tabs = await device(async (_url, nth) => {
        if (nth !== 200) return
        reached()
        await held
      }, { locks })
      const b = tabs.open()
      const download = tabs.pm.startMediaDownload('guides', () => {})
      const outcome = download.then(() => 'complete', (err: DownloadError) => err.kind)
      await waiting
      let removed = false
      const removal = b.removePack('guides').then(() => { removed = true })
      await new Promise((r) => setTimeout(r, 20))
      const removedEarly = removed
      release()
      return { ...tabs, b, outcome: await outcome, removedEarly, removal }
    }

    it('makes a deletion in one tab wait for the download in the other', async () => {
      const { names, locks } = sharedLocks()
      const { pm, keys, outcome, removedEarly, removal } = await deleteDuringDownload(locks)
      expect(removedEarly).toBe(false)
      expect(outcome).toBe('complete')
      await removal
      expect(await keys()).toEqual([])
      expect((await pm.guides.status()).cached).toBe(0)
      expect(new Set(names)).toEqual(new Set(['lepidoptera-id-guides:exclusive']))
    })

    it('without Web Locks, never reports a pack as complete after another tab deleted part of it', async () => {
      const { pm, outcome, removedEarly } = await deleteDuringDownload(null)
      expect(removedEarly).toBe(true)
      expect(outcome).toBe('changed')
      expect((await pm.guides.status()).cached).toBeLessThan(91)
      await pm.startMediaDownload('guides', () => {})
      expect((await pm.guides.status()).cached).toBe(91)
    })

    it('tells the other tab, and only the other tab, that saved files changed', async () => {
      const { pm: a, open } = await device()
      const b = open()
      const [seenA, seenB] = [vi.fn(), vi.fn()]
      const stop = [a.onOtherTabChange(seenA), b.onOtherTabChange(seenB)]
      await a.removePack('guides')
      await vi.waitFor(() => expect(seenB).toHaveBeenCalledTimes(1))
      expect(seenA).not.toHaveBeenCalled()
      stop.forEach((fn) => fn())

      // Browsers without BroadcastChannel: a storage event, which only reaches other tabs.
      vi.stubGlobal('BroadcastChannel', undefined)
      const unsubscribe = b.onOtherTabChange(seenB)
      await a.removePack('guides')
      expect(localStorage.getItem(PACKS_CHANGED_KEY)).toBeTruthy()
      window.dispatchEvent(new StorageEvent('storage', { key: 'lep-id:theme' }))
      expect(seenB).toHaveBeenCalledTimes(1)
      window.dispatchEvent(new StorageEvent('storage', { key: PACKS_CHANGED_KEY }))
      expect(seenB).toHaveBeenCalledTimes(2)
      unsubscribe()
    })
  })

  describe('when the automatic upgrade is cancelled', () => {
    afterEach(() => {
      vi.restoreAllMocks()
      vi.resetModules()
    })

    /** App instances over one origin: shared files, queue and locks, each with its own memory and connection. */
    async function origin() {
      const caches = memoryCaches()
      await (await caches.open(PACKS_CACHE)).put(new URL(PLATES[0], location.href), new Response('old'))
      vi.stubGlobal('caches', caches)
      vi.stubGlobal('fetch', async () => new Response(guideJson))
      vi.stubGlobal('navigator', { onLine: false, locks: sharedLocks().locks })
      return async () => {
        vi.resetModules()
        const state = await import('../../src/lib/appState')
        const downloads = vi.spyOn(state.packManager, 'startMediaDownload').mockResolvedValue()
        const handlers = new Map<string, () => void>()
        const listen = vi.spyOn(window, 'addEventListener')
          .mockImplementation((type: string, fn: unknown) => { handlers.set(type, fn as () => void) })
        state.isOnline.value = false
        const start = () => {
          state.initAppState()
          listen.mockRestore()
        }
        return { state, downloads, start, reconnect: () => handlers.get('online')!() }
      }
    }
    const settle = () => new Promise((r) => setTimeout(r, 100))

    it('stays cancelled in the other open tab after reconnecting, until someone asks or the next start', async () => {
      const open = await origin()
      const a = await open()
      a.start()
      await vi.waitFor(() => expect(readQueuedPacks()).toEqual(['guides']))
      const b = await open()
      b.start()
      await settle()

      await a.state.cancelPackTransfer('guides')
      expect(readQueuedPacks()).toEqual([])
      b.reconnect()
      a.reconnect()
      await settle()
      expect(readQueuedPacks()).toEqual([])
      expect(b.downloads).not.toHaveBeenCalled()
      expect(a.downloads).not.toHaveBeenCalled()

      // The next start offers it again, without waking the tabs where it was cancelled.
      const c = await open()
      c.start()
      await vi.waitFor(() => expect(readQueuedPacks()).toEqual(['guides']))
      b.reconnect()
      await settle()
      expect(b.downloads).not.toHaveBeenCalled()
      c.reconnect()
      await vi.waitFor(() => expect(c.downloads).toHaveBeenCalledTimes(1))

      // An explicit request starts at once and lifts the hold everywhere.
      await b.state.startPackTransfer('guides')
      expect(b.downloads).toHaveBeenCalledTimes(1)
      expect(a.state.packManager.guidesHeld()).toBe(false)
    })

    it.each(['cancel', 'remove'])('does not queue or start after a %s while the saved files were still being read', async (how) => {
      const { state, downloads, start, reconnect } = await (await origin())()
      let answer!: (state: 'incomplete') => void
      const inventory = vi.spyOn(state.packManager.guides, 'upgradeState')
        .mockReturnValue(new Promise((r) => { answer = r }))
      state.isOnline.value = true
      start()
      await vi.waitFor(() => expect(inventory).toHaveBeenCalledTimes(1))
      await state.cancelPackTransfer('guides', how === 'remove')
      answer('incomplete')
      await settle()
      expect(readQueuedPacks()).toEqual([])
      expect(downloads).not.toHaveBeenCalled()
      reconnect()
      await settle()
      expect(readQueuedPacks()).toEqual([])
      expect(downloads).not.toHaveBeenCalled()
    })

    it('gives up an automatic download that waited for the lock while another tab removed the pack', async () => {
      const { locks } = sharedLocks()
      const { pm, open, requests, keys } = await device(undefined, { locks })
      const other = open()
      let release!: () => void
      void locks.request('lepidoptera-id-guides', { mode: 'exclusive' }, () => new Promise<void>((r) => { release = r }))
      const automatic = expect(pm.startMediaDownload('guides', () => {}, true)).rejects.toMatchObject({ kind: 'cancelled' })
      const removal = other.removePack('guides')
      await vi.waitFor(() => expect(release).toBeTypeOf('function'))
      release()
      await Promise.all([automatic, removal])
      expect(requests).toEqual([])
      expect(await keys()).toEqual([])
      // Asking for it by hand still works.
      await pm.startMediaDownload('guides', () => {})
      expect(requests).toHaveLength(COUNT)
    })
  })

  it('turns packs queued per language by older versions into the single pack', async () => {
    const queue = (ids: unknown) => localStorage.setItem('lep-id:queued-packs', JSON.stringify(ids))
    queue(['guides_es', 'museum_wings', 'guides_en'])
    expect(readQueuedPacks()).toEqual(['guides', 'museum_wings'])
    queue(['guides_en'])
    expect(readQueuedPacks()).toEqual(['guides'])
    queue(['guides_fr', 'field_thumbs', 'guides', 'guides_en'])
    expect(readQueuedPacks()).toEqual(['field_thumbs', 'guides'])

    // Finishing the pack clears the migrated entry for good.
    queue(['guides_en', 'guides_es', 'museum_wings'])
    const { pm } = await device()
    await pm.startMediaDownload('guides', () => {})
    expect(JSON.parse(localStorage.getItem('lep-id:queued-packs')!)).toEqual(['museum_wings'])
  })
})
