#!/usr/bin/env node
/**
 * Comprehensive Playwright Chromium E2E + Visual/DOM Metrics Audit for Lepidoptera ID.
 *
 * Covers:
 * 1. Preview server headers (COOP/COEP), secure context, crossOriginIsolated, active SW after reload.
 * 2. Real offline mode (`context.setOffline(true)`): downloads the bilingual Confirmar guides pack
 *    (91 guides, 369 panels + 91 previews) into `lepidoptera-id-packs-v1`, reloads completely offline, verifies the
 *    native guide dialog (EN <-> ES with no request, enlarged panel, real PDF export), All Taxa and Offline Packs with 0 fatal console/page errors.
 * 3. Install Prompt UX (synthetic `beforeinstallprompt` + iOS Safari 3-step guide sheet).
 * 4. Full Identify workflow on Desktop (1366x650) & Mobile (390x660, 390x750, 360px overflow check):
 *    - Multi-box `/predict_raw` mock (1,050 valid leaves summing to 1.0, Heliconius numata vs Melinaea menophilus)
 *    - Intake fold, Top Match calibrated %, CompareStage 2 wing boxes, Candidate Tree keyboard nav,
 *      ConfirmarCard w6_01 surface badge + PILOT10 field note + native guide, enlarged panel zoom & Esc close
 *    - Location filter pure client-side geo re-rank (0 extra `/predict_raw` requests)
 *    - Crop scope switch (All wings -> Wing 1 -> Whole photo) on desktop & mobile 44px sheet
 *    - Inference mode switch (Auto -> On-Device -> Server), privacy line & 0 network requests in On-Device
 *    - History view IndexedDB persistence, reopen, and delete
 *    - About modal DINOv3 notice, license link, privacy & no single-photo sex claim
 *    - EN <-> ES & Light <-> Dark toggles
 * 5. Viewport-clipped screenshots (22 PNGs) + structured `metrics.md` in `LEP_E2E_OUT_DIR`
 *    (defaulting to a fresh timestamped folder under `.work/ui_verify/`).
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '../..')
const PORT = 4179
const BASE_URL = `http://127.0.0.1:${PORT}`
const RUN_STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const OUT_DIR = process.env.LEP_E2E_OUT_DIR
  ? resolve(process.env.LEP_E2E_OUT_DIR)
  : join(ROOT, '.work/ui_verify', `e2e-${RUN_STAMP}`)
const CHROMIUM_EXEC = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || ''

async function loadPlaywright() {
  if (process.env.PLAYWRIGHT_PATH) {
    const spec = existsSync(process.env.PLAYWRIGHT_PATH)
      ? pathToFileURL(resolve(process.env.PLAYWRIGHT_PATH)).href
      : process.env.PLAYWRIGHT_PATH
    return await import(spec)
  }
  try {
    return await import('playwright')
  } catch {
    /* probe standard sibling/global locations */
  }
  const home = process.env.HOME || ''
  const candidates = [
    join(ROOT, 'node_modules/playwright/index.mjs'),
    join(resolve(ROOT, '..'), 'ithomiini_maps/node_modules/playwright/index.mjs'),
    ...(home
      ? [
          join(home, '.local/share/agent-tools/node_modules/playwright/index.mjs'),
          join(home, 'agent-work/ithomiini_maps/node_modules/playwright/index.mjs'),
          join(home, '.npm-global/lib/node_modules/playwright/index.mjs'),
        ]
      : []),
    '/usr/local/lib/node_modules/playwright/index.mjs',
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return await import(pathToFileURL(candidate).href)
    }
  }
  throw new Error(
    'Unable to locate Playwright. Install `playwright` or set PLAYWRIGHT_PATH to its entry module.',
  )
}

mkdirSync(OUT_DIR, { recursive: true })

// ---------------------------------------------------------------------------
// Synthetic clean butterfly PNG generator (zero external files, zero CAM IDs)
// ---------------------------------------------------------------------------
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crc])
}

function generateTestButterflyPng(width = 640, height = 480) {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 3 + 1)
    raw[rowOff] = 0 // filter: none
    const ny = y / height
    for (let x = 0; x < width; x++) {
      const nx = x / width
      // Soft forest leaf backdrop
      let r = Math.round(38 + 26 * ny + 10 * Math.sin(nx * 9))
      let g = Math.round(68 + 34 * (1 - ny) + 8 * Math.cos(ny * 7))
      let b = Math.round(44 + 16 * ny)

      // Stylized left & right tiger-ring butterfly wings (Heliconius/Melinaea motif)
      const dx = Math.abs(nx - 0.5)
      const dy = ny - 0.48
      const inForewing =
        dx > 0.025 &&
        dx < 0.37 &&
        dy < 0.06 &&
        dy > -0.28 + 0.45 * Math.pow(dx - 0.19, 2) * 8 &&
        (dx - 0.19) ** 2 / 0.032 + (dy + 0.09) ** 2 / 0.024 < 1
      const inHindwing =
        dx > 0.02 &&
        dx < 0.28 &&
        dy >= -0.02 &&
        (dx - 0.14) ** 2 / 0.02 + (dy - 0.12) ** 2 / 0.026 < 1
      const inBody = dx < 0.018 && dy > -0.17 && dy < 0.22

      if (inBody) {
        r = 24
        g = 22
        b = 20
      } else if (inForewing || inHindwing) {
        // Dark brown/black wing margin with warm tiger-orange & yellow bands
        const band = Math.sin((dx * 16 + dy * 10) * Math.PI)
        const marginDist = inForewing
          ? (dx - 0.19) ** 2 / 0.032 + (dy + 0.09) ** 2 / 0.024
          : (dx - 0.14) ** 2 / 0.02 + (dy - 0.12) ** 2 / 0.026
        if (marginDist > 0.72) {
          r = 28
          g = 22
          b = 18
        } else if (inForewing && dx > 0.21 && dy < -0.06 && band > -0.15) {
          // Pale yellow postmedian patch
          r = 246
          g = 222
          b = 112
        } else if (band > 0.25) {
          // Black tiger stripe
          r = 32
          g = 24
          b = 18
        } else {
          // Rich rust-orange tiger wing fill
          r = 214
          g = 110
          b = 34
        }
      }

      const px = rowOff + 1 + x * 3
      raw[px] = Math.max(0, Math.min(255, r))
      raw[px + 1] = Math.max(0, Math.min(255, g))
      raw[px + 2] = Math.max(0, Math.min(255, b))
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------------------------------------------------------------------------
// Realistic 1,050-leaf mock payload matching Confirmar w6_01
// ---------------------------------------------------------------------------
function buildMockPredictPayload(scopeTag = 'union') {
  const vocab = JSON.parse(readFileSync(join(ROOT, 'public/data/taxon_vocab.json'), 'utf8'))
  const allLeaves = vocab.leaves
  const pinned = [
    ['Heliconius numata bicoloratus', scopeTag === 'whole' ? 0.72 : 0.78],
    ['Melinaea menophilus', scopeTag === 'whole' ? 0.15 : 0.11],
    ['Heliconius numata euphone', 0.05],
    ['Melinaea menophilus zaneka', 0.02],
    ['Mechanitis polymnia', 0.015],
  ]
  const pinnedSet = new Set(pinned.map(([n]) => n))
  const filler = []
  for (const name of allLeaves) {
    if (!pinnedSet.has(name)) {
      filler.push(name)
      if (filler.length >= 1045) break
    }
  }
  const pinnedSum = pinned.reduce((s, [, p]) => s + p, 0)
  const remainder = Math.max(0, 1 - pinnedSum)
  const each = remainder / filler.length
  const fullLeaves = [...pinned, ...filler.map((name) => [name, each])]
  // Exact sum adjustment on last element so |sum - 1| < 1e-12
  const sumExceptLast = fullLeaves.slice(0, -1).reduce((s, [, p]) => s + p, 0)
  fullLeaves[fullLeaves.length - 1][1] = Math.max(0, 1 - sumExceptLast)

  return {
    model_version: 'slot1-server-20261211',
    results: [
      {
        head_version: 'slot1-server-20261211',
        leaf_distribution_complete: true,
        full_leaves: fullLeaves,
        leaves: fullLeaves.slice(0, 10),
        // Like the live servers: boxes are only listed on the automatic (union) call
        wing_box: scopeTag === 'union' ? [0.14, 0.16, 0.88, 0.80] : null,
        boxes:
          scopeTag === 'union'
            ? [
                [0.14, 0.16, 0.50, 0.78, 0.96],
                [0.52, 0.20, 0.88, 0.80, 0.91],
              ]
            : [],
        attn_recrop: false,
      },
    ],
  }
}

// ---------------------------------------------------------------------------
// Preview server spawn & teardown
// ---------------------------------------------------------------------------
async function waitForServer(url, timeoutMs = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(url)
      if (res.ok) return res
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Preview server at ${url} did not become ready within ${timeoutMs}ms`)
}

function startPreviewServer() {
  const proc = spawn(process.execPath, [join(ROOT, 'scripts/preview-server.mjs')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  proc.stdout.on('data', (d) => {
    logs += d.toString()
  })
  proc.stderr.on('data', (d) => {
    logs += d.toString()
  })
  return {
    proc,
    getLogs: () => logs,
    stop: async () => {
      if (proc.exitCode === null && !proc.killed) {
        proc.kill('SIGTERM')
        await new Promise((r) => {
          const t = setTimeout(() => {
            if (proc.exitCode === null) proc.kill('SIGKILL')
            r()
          }, 3000)
          proc.once('exit', () => {
            clearTimeout(t)
            r()
          })
        })
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Test ledger & assertion helpers
// ---------------------------------------------------------------------------
const assertions = []
const viewMetrics = []
const allErrors = []

function assert(condition, name, detail = '') {
  assertions.push({ name, pass: Boolean(condition), detail })
  if (!condition) {
    console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    console.log(`  [PASS] ${name}${detail ? ` (${detail})` : ''}`)
  }
}

function attachErrorCollectors(page, tag, state = null) {
  const bucket = { consoleErrors: [], pageErrors: [] }
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text()
      if (state?.allowNextNetworkError && /status of 503|Failed to load resource|ERR_FAILED/i.test(txt)) {
        return
      }
      bucket.consoleErrors.push(txt)
      allErrors.push(`[${tag}] console.error: ${txt}`)
    }
  })
  page.on('pageerror', (err) => {
    const txt = err?.message || String(err)
    bucket.pageErrors.push(txt)
    allErrors.push(`[${tag}] pageerror: ${txt}`)
  })
  return bucket
}

/** Every scope must stay selectable after a switch, with exactly the chosen one checked. */
async function assertScopeChoices(radios, selected, name) {
  const state = await radios.evaluateAll((els) =>
    els.map((el) => ({ label: el.textContent.trim(), checked: el.getAttribute('aria-checked') === 'true' })),
  )
  const labels = state.map((s) => s.label)
  const checked = state.filter((s) => s.checked).map((s) => s.label)
  assert(
    ['All wings', 'Wing 1', 'Wing 2', 'Whole photo'].every((l) => labels.includes(l)) &&
      checked.length === 1 &&
      checked[0] === selected,
    name,
    `offered=${labels.join(' | ')}, checked=${checked.join(' | ')}`,
  )
}

// Intercept backend + external reference APIs cleanly so online tests are 100% deterministic
async function setupNetworkRoutes(context, state) {
  const museumSampleWebp = readFileSync(
    join(ROOT, 'public/data/museum_wings/melinaea-menophilus-ff015cb0.webp'),
  )
  const testPng = state.testPng

  await context.route('**/*', async (route) => {
    const req = route.request()
    const url = req.url()

    // Always allow localhost app requests through to preview-server / Service Worker
    if (url.startsWith(BASE_URL)) {
      return route.continue()
    }

    // Health / status probes
    if (/\/(health|status)(\?|$)/.test(url)) {
      state.healthHits++
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ ok: true, status: 'ready' }),
      })
    }

    // Metadata endpoint (beta_calibration fallback for serverClient)
    if (/\/metadata(\?|$)/.test(url)) {
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({
          pipeline_revision: 'slot1-server-20261211',
          head: 'slot1-server-20261211',
          beta_calibration: {
            method: 'v3_11_beta_slot1',
            species: { a: 0.88064, b: 0.979115, c: 0.944051 },
            genus: { a: 1.167092, b: 1.144634, c: 2.180142 },
          },
        }),
      })
    }

    // Mock `/predict_raw`
    if (url.includes('/predict_raw')) {
      if (state.failNextPredict) {
        state.failNextPredict = false
        return route.fulfill({
          status: 400,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ error: 'Simulated scope inference failure' }),
        })
      }
      const postData = req.postData() || ''
      const hasYoloOff = /name="yolo"[\s\S]*?\r?\n\r?\noff/i.test(postData)
      const boxMatch = postData.match(/name="box"[\s\S]*?\r?\n\r?\n(\[[^\]]+\])/i)
      const entry = {
        url,
        hasYoloOff,
        box: boxMatch ? boxMatch[1] : null,
      }
      state.predictCalls.push(entry)
      const scopeTag = hasYoloOff ? 'whole' : boxMatch ? 'box' : 'union'
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify(buildMockPredictPayload(scopeTag)),
      })
    }

    // Mock external iNaturalist API (returns clean attributed observation pointing to mocked S3 photo)
    if (url.startsWith('https://api.inaturalist.org/')) {
      const u = new URL(url)
      const taxonName = u.searchParams.get('taxon_name') || 'Heliconius numata'
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({
          results: [
            {
              id: 990001,
              uri: 'https://www.inaturalist.org/observations/990001',
              place_guess: 'Napo, Ecuador',
              taxon: { name: taxonName, iconic_taxon_name: 'Insecta' },
              user: { name: 'Ecuador Field Observer', login: 'ec_obs' },
              photos: [
                {
                  id: 880001,
                  url: 'https://inaturalist-open-data.s3.amazonaws.com/photos/880001/small.jpg',
                  attribution: '© Ecuador Field Observer (CC-BY)',
                  license_code: 'cc-by',
                },
              ],
            },
          ],
        }),
      })
    }

    // Mock iNaturalist S3 photo images (clean local WebP/PNG with CORP header for COEP: credentialless)
    if (url.startsWith('https://inaturalist-open-data.s3.amazonaws.com/')) {
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        },
        body: testPng,
      })
    }

    // Mock GBIF API cleanly
    if (url.startsWith('https://api.gbif.org/')) {
      if (url.includes('/species/match')) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({ usageKey: 5130840, matchType: 'EXACT', rank: 'SPECIES' }),
        })
      }
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({
          results: [
            {
              key: 770001,
              countryCode: 'EC',
              recordedBy: 'Ikiam Collection',
              license: 'CC_BY_4_0',
              media: [
                {
                  type: 'StillImage',
                  identifier: 'https://mock-gbif.example/specimen.webp',
                  rightsHolder: 'Ikiam / Wellcome Sanger Institute',
                  license: 'https://creativecommons.org/licenses/by/4.0/',
                },
              ],
            },
          ],
        }),
      })
    }

    if (url.startsWith('https://mock-gbif.example/')) {
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'image/webp',
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        },
        body: museumSampleWebp,
      })
    }

    // Any unexpected external tile/resource (e.g. OpenStreetMap if map opened)
    return route.abort()
  })
}

// ---------------------------------------------------------------------------
// DOM Metrics collector
// ---------------------------------------------------------------------------
async function collectDomMetrics(page, viewName, opts = {}) {
  const { isMobile = false, checkFold = false, errorBucket = null } = opts
  const data = await page.evaluate(({ isMobileArg, checkFoldArg }) => {
    const innerWidth = window.innerWidth
    const innerHeight = window.innerHeight
    const scrollWidth = document.documentElement.scrollWidth
    const overflowPx = Math.max(0, scrollWidth - innerWidth)

    const isVisible = (el) => {
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false
      if (el.closest('.sr-only')) return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0.5 && rect.height > 0.5
    }

    const accessibleNameOf = (el) => {
      const ariaLabel = el.getAttribute('aria-label')?.trim()
      if (ariaLabel) return ariaLabel
      const labelledBy = el.getAttribute('aria-labelledby')
      if (labelledBy) {
        const txt = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() || '')
          .join(' ')
          .trim()
        if (txt) return txt
      }
      if (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') {
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`)
          if (lbl?.textContent?.trim()) return lbl.textContent.trim()
        }
        const wrapping = el.closest('label')
        if (wrapping?.textContent?.trim()) return wrapping.textContent.trim()
        if (el.getAttribute('placeholder')?.trim()) return el.getAttribute('placeholder').trim()
      }
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
      if (text) return text
      const title = el.getAttribute('title')?.trim()
      if (title) return title
      const imgAlt = el.querySelector('img[alt]')?.getAttribute('alt')?.trim()
      if (imgAlt) return imgAlt
      return ''
    }

    const interactiveSel =
      'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="radio"], [role="treeitem"]'
    const smallTargets = []
    const missingNames = []

    for (const el of document.querySelectorAll(interactiveSel)) {
      if (!isVisible(el)) continue
      const r = el.getBoundingClientRect()
      const name = accessibleNameOf(el)
      const tagDesc = `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`

      if (!name) {
        missingNames.push({ desc: tagDesc, rect: { w: Math.round(r.width), h: Math.round(r.height) } })
      }
      if (isMobileArg) {
        // Ignore range inputs whose browser thumb hit area differs or offscreen elements
        const minW = r.width
        const minH = r.height
        if (minW < 43.5 || minH < 43.5) {
          smallTargets.push({
            desc: tagDesc,
            name: name.slice(0, 40),
            w: Number(minW.toFixed(1)),
            h: Number(minH.toFixed(1)),
          })
        }
      }
    }

    const brokenImages = []
    for (const img of document.querySelectorAll('img')) {
      if (!isVisible(img)) continue
      const r = img.getBoundingClientRect()
      // Skip below-the-fold native lazy images that the browser intentionally has not fetched yet
      if (img.loading === 'lazy' && r.top > innerHeight + 150) continue
      if (!img.complete || img.naturalWidth === 0) {
        brokenImages.push({ src: img.currentSrc || img.src, alt: img.alt })
      }
    }

    let fold = null
    if (checkFoldArg) {
      const boxOf = (sel) => {
        const el = document.querySelector(sel)
        if (!el || !isVisible(el)) return null
        const r = el.getBoundingClientRect()
        return {
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          height: Math.round(r.height),
        }
      }
      const treeRows = [...document.querySelectorAll('[role="treeitem"]')].filter(isVisible)
      const firstCand = treeRows[0]?.getBoundingClientRect()
      const secondCand = treeRows[1]?.getBoundingClientRect()
      fold = {
        viewport: `${innerWidth}x${innerHeight}`,
        header: boxOf('.app-header'),
        photoStrip: boxOf('.photo-strip'),
        locationBar: boxOf('.loc-bar'),
        topMatch: boxOf('.top-match'),
        compareStage: boxOf('.compare-stage'),
        treePanel: boxOf('.tree-panel'),
        firstCandidate: firstCand ? { top: Math.round(firstCand.top), bottom: Math.round(firstCand.bottom) } : null,
        secondCandidate: secondCand ? { top: Math.round(secondCand.top), bottom: Math.round(secondCand.bottom) } : null,
        confirmarCard: boxOf('.confirmar-card'),
        bottomNav: boxOf('.mobile-bottom-nav'),
      }
    }

    return {
      viewport: `${innerWidth}x${innerHeight}`,
      scrollWidth,
      innerWidth,
      overflowPx,
      smallTargets,
      missingNames,
      brokenImages,
      fold,
    }
  }, { isMobileArg: isMobile, checkFoldArg: checkFold })

  const metric = {
    viewName,
    ...data,
    consoleErrors: errorBucket ? errorBucket.consoleErrors.length : 0,
    pageErrors: errorBucket ? errorBucket.pageErrors.length : 0,
  }
  viewMetrics.push(metric)
  return metric
}

async function waitForImagesLoaded(page) {
  await page.evaluate(async () => {
    const imgs = [...document.querySelectorAll('img')].filter((i) => {
      const s = getComputedStyle(i)
      return s.display !== 'none' && s.visibility !== 'hidden'
    })
    await Promise.all(
      imgs.map((img) => {
        if (img.complete && img.naturalWidth > 0) return Promise.resolve()
        return new Promise((res) => {
          const t = setTimeout(res, 3000)
          img.addEventListener('load', () => { clearTimeout(t); res() }, { once: true })
          img.addEventListener('error', () => { clearTimeout(t); res() }, { once: true })
        })
      }),
    )
  })
}

async function snap(page, filename) {
  await waitForImagesLoaded(page)
  await page.waitForTimeout(120)
  await page.screenshot({ path: join(OUT_DIR, filename), fullPage: false })
  console.log(`  [SHOT] ${filename}`)
}

async function setTheme(page, theme) {
  const themeBtn = page.locator('header .popover-anchor button[aria-haspopup="menu"]').first()
  await themeBtn.click()
  const rx =
    theme === 'Dark'
      ? /^(Dark|Oscuro)$/i
      : theme === 'System'
        ? /^(System|Sistema)$/i
        : /^(Light|Claro)$/i
  await page.locator('[role="menu"] [role="menuitemradio"]', { hasText: rx }).click()
  await page.waitForTimeout(100)
}

/** Scrolls every panel of a native guide into view, so lazy images load, and lists those without pixels. */
async function loadGuidePanels(page, scope) {
  const imgs = page.locator(`${scope} .native-guide .guide-panel__img`)
  const count = await imgs.count()
  for (let i = 0; i < count; i++) await imgs.nth(i).scrollIntoViewIfNeeded()
  await waitForImagesLoaded(page)
  const empty = await imgs.evaluateAll((els) => els.filter((el) => !el.complete || el.naturalWidth === 0).map((el) => el.src))
  return { count, empty }
}

/** Clicks an export button and checks that the browser really saved a complete PDF. */
async function assertPdfExport(page, button, locale, name) {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), button.click()])
  const filename = download.suggestedFilename()
  const bytes = readFileSync(await download.path())
  const head = bytes.subarray(0, 8).toString('latin1')
  const tail = bytes.subarray(-16).toString('latin1').trimEnd()
  assert(
    head === '%PDF-1.4' && tail.endsWith('%%EOF') && bytes.includes('/DCTDecode') && bytes.length > 50_000 &&
      new RegExp(`^confirmar-[a-z0-9-]+-vs-[a-z0-9-]+-${locale}\\.pdf$`).test(filename),
    name,
    `file=${filename}, bytes=${bytes.length}, head=${head}, tail=${tail.slice(-5)}`,
  )
}

async function setLang(page, code) {
  const label = code === 'es' ? 'Español' : 'English'
  const btn = page.locator(`header .lang-group button[aria-label="${label}"]`)
  if (await btn.isVisible()) {
    await btn.click()
  } else {
    const single = page.locator('header button.lang-single')
    const cur = (await single.innerText()).trim().toLowerCase()
    if (cur !== code) await single.click()
  }
  await page.waitForTimeout(100)
}

async function navTo(page, routeNameEn, routeNameEs) {
  const desktopBtn = page.locator('nav.desktop-nav button', {
    hasText: new RegExp(`^(${routeNameEn}|${routeNameEs})$`, 'i'),
  })
  if (await desktopBtn.isVisible()) {
    await desktopBtn.click()
  } else {
    const mobileBtn = page.locator('nav.mobile-bottom-nav button', {
      hasText: new RegExp(`(${routeNameEn}|${routeNameEs}|Packs|Paquetes)`, 'i'),
    })
    // Match by aria-label when exact
    const exactMob = page.locator(
      `nav.mobile-bottom-nav button[aria-label="${routeNameEn}"], nav.mobile-bottom-nav button[aria-label="${routeNameEs}"]`,
    )
    if ((await exactMob.count()) > 0) {
      await exactMob.first().click()
    } else {
      await mobileBtn.first().click()
    }
  }
  await page.waitForTimeout(150)
}

// ---------------------------------------------------------------------------
// Main test runner
// ---------------------------------------------------------------------------
async function main() {
  console.log('=== Lepidoptera ID Playwright E2E + Visual/DOM Audit ===')
  const { chromium } = await loadPlaywright()
  const server = startPreviewServer()
  let browser = null

  try {
    // 1. Start server & verify HTTP headers + malformed URI safety (Opus F4)
    console.log('\n[1] Verifying preview server, COOP/COEP headers, and malformed URI safety...')
    const headRes = await waitForServer(BASE_URL)
    const coop = headRes.headers.get('cross-origin-opener-policy')
    const coep = headRes.headers.get('cross-origin-embedder-policy')
    assert(coop === 'same-origin', 'HTTP COOP header is same-origin', `got: ${coop}`)
    assert(coep === 'credentialless', 'HTTP COEP header is credentialless', `got: ${coep}`)

    const badUriRes = await fetch(`${BASE_URL}/%E0%A4%A`)
    const afterBadRes = await fetch(`${BASE_URL}/`)
    assert(
      badUriRes.status === 400 && afterBadRes.status === 200,
      'Preview server returns 400 on malformed URI (%E0%A4%A) and stays alive (next GET / -> 200)',
      `bad=${badUriRes.status}, next=${afterBadRes.status}`,
    )

    const launchOpts = CHROMIUM_EXEC && existsSync(CHROMIUM_EXEC) ? { executablePath: CHROMIUM_EXEC } : {}
    browser = await chromium.launch(launchOpts)

    const testPng = generateTestButterflyPng(640, 480)
    const netState = { testPng, predictCalls: [], healthHits: 0, failNextPredict: false, allowNextNetworkError: false }

    // =========================================================================
    // DESKTOP CONTEXT (1366x650) — SW, Real Offline Mode, Install UX, Full Flow
    // =========================================================================
    const deskCtx = await browser.newContext({
      viewport: { width: 1366, height: 650 },
      locale: 'en-US',
      colorScheme: 'light',
      serviceWorkers: 'allow',
    })
    await setupNetworkRoutes(deskCtx, netState)
    const page = await deskCtx.newPage()
    const deskErrors = attachErrorCollectors(page, 'desktop', netState)

    console.log('\n[2] Verifying secure context, crossOriginIsolated, and active Service Worker...')
    await page.goto(BASE_URL, { waitUntil: 'networkidle' })
    const secInfo = await page.evaluate(async () => {
      const swReady = 'serviceWorker' in navigator ? await navigator.serviceWorker.ready : null
      return {
        isSecureContext: window.isSecureContext,
        crossOriginIsolated: window.crossOriginIsolated,
        hasActiveSw: Boolean(swReady?.active),
      }
    })
    assert(secInfo.isSecureContext === true, 'window.isSecureContext === true')
    assert(secInfo.crossOriginIsolated === true, 'window.crossOriginIsolated === true')
    assert(secInfo.hasActiveSw === true, 'Service Worker registered & active')

    // Reload to verify SW controls the client cleanly
    await page.reload({ waitUntil: 'networkidle' })
    const hasController = await page.evaluate(() => navigator.serviceWorker.controller !== null)
    assert(hasController === true, 'Active SW controller after reload (navigator.serviceWorker.controller !== null)')

    // Ensure Light theme + EN explicitly before capturing empty desktop screenshots
    await setTheme(page, 'Light')
    await setLang(page, 'en')
    await page.evaluate(() => window.scrollTo(0, 0))
    const mDeskEmpty = await collectDomMetrics(page, 'desk_identify_empty_light_en', {
      errorBucket: deskErrors,
    })
    assert(mDeskEmpty.overflowPx === 0, 'Desktop 1366px empty Identify has 0 horizontal overflow', `overflow=${mDeskEmpty.overflowPx}`)
    await snap(page, 'desk_identify_empty_light_en.png')

    await setTheme(page, 'Dark')
    await snap(page, 'desk_identify_empty_dark_en.png')
    await setTheme(page, 'Light')

    // =========================================================================
    // [3] REAL OFFLINE MODE (`context.setOffline(true)`)
    // =========================================================================
    console.log('\n[3] Testing Real Offline Mode (download the bilingual Confirmar guides pack -> setOffline(true) -> full reload)...')
    await navTo(page, 'Offline Packs', 'Paquetes sin conexión')
    await page.waitForSelector('.packs-view')

    // Capture packs light & dark screenshots after download (or also check initial state)
    const guidesRow = page.locator('.pack-row', { hasText: 'All guides (91)' })
    const guidesRowText = (await guidesRow.allInnerTexts()).join(' ').replace(/\s+/g, ' ')
    assert(
      (await guidesRow.count()) === 1 && /in English and Spanish/.test(guidesRowText) && /6\.3 MB/.test(guidesRowText),
      'Offline Packs shows one bilingual Confirmar guides row (6.3 MB)',
      guidesRowText.slice(0, 120),
    )
    await guidesRow.locator('button', { hasText: 'Download' }).click()

    // Wait for all 91 guides cached & Ready badge
    await page.waitForFunction(
      () => document.querySelector('.readiness-box')?.innerText.includes('91 / 91'),
      null,
      { timeout: 60000 },
    )
    await guidesRow.locator('.badge--ok', { hasText: 'Ready' }).waitFor({ timeout: 10000 })
    const cachedPackKeys = await page.evaluate(async () => {
      const c = await caches.open('lepidoptera-id-packs-v1')
      const urls = (await c.keys()).map((k) => k.url)
      return {
        panels: urls.filter((u) => u.includes('/confirmar/panels/')).length,
        thumbs: urls.filter((u) => u.includes('/confirmar/thumbs/')).length,
        oldPlates: urls.filter((u) => u.includes('/confirmar/cards/')).length,
      }
    })
    assert(
      cachedPackKeys.panels === 369 && cachedPackKeys.thumbs === 91 && cachedPackKeys.oldPlates === 0,
      'Confirmar guides 91 / 91 (369 panels + 91 previews) downloaded into lepidoptera-id-packs-v1',
      `panels=${cachedPackKeys.panels}, thumbs=${cachedPackKeys.thumbs}, oldPlates=${cachedPackKeys.oldPlates}`,
    )

    // Snap Offline Packs Light & Dark while the guides pack is cached, and record dynamic Fast MB badge!
    const packsFastMb = (
      await page
        .locator('.pack-row')
        .filter({ has: page.locator('.pack-row__name', { hasText: /^Fast$/ }) })
        .locator('.pack-row__head .badge')
        .innerText()
    ).trim()
    await page.evaluate(() => window.scrollTo(0, 0))
    await collectDomMetrics(page, 'desk_packs_light_en', { errorBucket: deskErrors })
    await snap(page, 'desk_packs_light_en.png')
    await setTheme(page, 'Dark')
    await snap(page, 'desk_packs_dark_en.png')
    await setTheme(page, 'Light')

    // Record active shell cache index.html before reloading online to verify SW immutability across navigation
    const shellIndexBeforeNav = await page.evaluate(async () => {
      const keys = await caches.keys()
      const sk = keys.find((k) => k.startsWith('lepidoptera-id-shell-'))
      if (!sk) return null
      const c = await caches.open(sk)
      const r = await c.match('./index.html')
      return r ? await r.text() : null
    })

    // GO COMPLETELY OFFLINE AND RELOAD FROM SCRATCH!
    await deskCtx.setOffline(true)
    const errCountBeforeOffline = deskErrors.consoleErrors.length + deskErrors.pageErrors.length
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.app-header', { timeout: 15000 })
    await page.waitForTimeout(400)

    const shellIndexAfterOfflineNav = await page.evaluate(async () => {
      const keys = await caches.keys()
      const sk = keys.find((k) => k.startsWith('lepidoptera-id-shell-'))
      if (!sk) return null
      const c = await caches.open(sk)
      const r = await c.match('./index.html')
      return r ? await r.text() : null
    })
    assert(
      Boolean(shellIndexBeforeNav) && shellIndexBeforeNav === shellIndexAfterOfflineNav,
      'Active SW shell cache index.html remains immutable across navigation & offline reload',
    )

    const offlineIndicator = await page.locator('header .status-pill').innerText()
    assert(
      /offline/i.test(offlineIndicator),
      'Offline indicator displays after full offline reload',
      `pill="${offlineIndicator.trim()}"`,
    )

    // Capture offline no-model Identify screen & verify Queue Fast button matches dynamic Packs Fast MB! (Astra R2 New F2)
    await navTo(page, 'Identify', 'Identificar')
    await page.waitForSelector('.recovery-card')
    const queueFastBtnText = (await page.locator('.recovery-card .btn--primary').innerText()).trim()
    assert(
      packsFastMb.length > 0 && queueFastBtnText.includes(packsFastMb),
      'Offline recovery Queue Fast button shows exact same dynamic MB size as Offline Packs',
      `packs="${packsFastMb}", recoveryBtn="${queueFastBtnText}"`,
    )
    await page.evaluate(() => window.scrollTo(0, 0))
    await collectDomMetrics(page, 'desk_identify_offline_nomodel_light_en', { errorBucket: deskErrors })
    await snap(page, 'desk_identify_offline_nomodel_light_en.png')

    // Verify Offline Packs while completely offline
    await navTo(page, 'Offline Packs', 'Paquetes sin conexión')
    await page.waitForSelector('.packs-view')
    const packsTextOffline = await page.locator('.packs-view').innerText()
    assert(
      /\b91 \/ 91\b/.test(packsTextOffline),
      'Offline Packs shows 91 / 91 guides cached while offline',
    )
    assert(
      /Protected|May be cleared|Unknown/i.test(packsTextOffline) &&
        /Used|Storage estimate unavailable/i.test(packsTextOffline),
      'Offline Packs displays storage quota & persistence badge while offline',
    )
    assert(
      /Fast[\s\S]*\d+\.\d+\s*MB/i.test(packsTextOffline) &&
        /Full \+ Immature[\s\S]*\d+\.\d+\s*MB/i.test(packsTextOffline) &&
        packsTextOffline.includes('Built with DINOv3.'),
      'Offline Packs displays Fast/Full dynamic decimal MB sizes & "Built with DINOv3." while offline',
    )
    assert(
      packsTextOffline.includes('Server Endpoint') && packsTextOffline.includes('Active host'),
      'Offline Packs displays Server Endpoint settings while offline',
    )

    // Verify Guides -> Confirmar while completely offline
    await navTo(page, 'Guides', 'Guías')
    await page.waitForSelector('.guides-view')
    await page.waitForTimeout(300)

    // Search "Heliconius" offline
    const confirmarSearch = page.locator('.guides-view input[type="search"]').first()
    await confirmarSearch.fill('Heliconius')
    await page.waitForTimeout(200)
    const heliconiusCount = await page.locator('.guide-card').count()
    assert(heliconiusCount > 0, 'Guides -> Confirmar searches "Heliconius" offline', `matches=${heliconiusCount}`)

    // Filter by Region (East) and Surface (Both surfaces)
    await page.locator('.filter-pill', { hasText: /^East$/ }).click()
    await page.locator('.filter-pill', { hasText: /^Both surfaces$/ }).click()
    await page.waitForTimeout(200)
    const filteredCount = await page.locator('.guide-card').count()
    assert(filteredCount > 0, 'Guides -> Confirmar filters by Region & Surface offline', `matches=${filteredCount}`)

    // Previews come with the pack, so every card shows its pair offline without having been opened before
    await waitForImagesLoaded(page)
    const offlinePreview = await page.locator('.guide-card .guide-preview__img').first().evaluate((img) => ({ src: img.src, w: img.naturalWidth }))
    assert(
      offlinePreview.w === 560 && offlinePreview.src.includes('/confirmar/thumbs/') && (await page.locator('.guide-card .guide-preview__pair').count()) === 0,
      'Guide card shows the saved two-species preview offline',
      `${offlinePreview.src.split('/').pop()} (${offlinePreview.w}px)`,
    )

    // Open a saved guide while offline: every panel has pixels, and the text switches language in place
    await page.locator('.guide-card .open-plate-btn').first().click()
    await page.waitForSelector('.guide-dialog .native-guide[data-card-id]')
    const offlineGuide = page.locator('.guide-dialog .native-guide')
    const offlineGuideId = await offlineGuide.getAttribute('data-card-id')
    const offlinePanels = await loadGuidePanels(page, '.guide-dialog')
    assert(
      offlinePanels.count > 0 && offlinePanels.empty.length === 0 && (await page.locator('.guide-panel--missing').count()) === 0,
      'Saved Confirmar guide opens offline with every panel image loaded',
      `card=${offlineGuideId}, panels=${offlinePanels.count}, empty=${offlinePanels.empty.length}`,
    )
    await snap(page, 'desk_guide_dialog_light_en.png')

    const toggleRequests = []
    const onToggleRequest = (req) => toggleRequests.push(req.url())
    const guideState = async () => ({
      lang: await offlineGuide.getAttribute('lang'),
      kicker: (await offlineGuide.locator('.native-guide__kicker').textContent()).trim(),
      pills: (await offlineGuide.locator('.panel-overlay__pill text').allTextContents()).join(' | '),
    })
    const guideEn = await guideState()
    page.on('request', onToggleRequest)
    await page.locator('.guide-dialog__lang').click()
    await page.waitForSelector('.guide-dialog .native-guide[lang="es"]')
    const guideEs = await guideState()
    await page.waitForTimeout(300)
    page.off('request', onToggleRequest)
    assert(
      guideEn.lang === 'en' && guideEn.kicker === 'How to tell them apart' && guideEs.kicker === 'Cómo distinguirlas' &&
        guideEn.pills !== guideEs.pills && (await offlineGuide.getAttribute('data-card-id')) === offlineGuideId,
      'Native guide switches EN -> ES in place, including the labels on the panels',
      `en="${guideEn.pills.slice(0, 40)}", es="${guideEs.pills.slice(0, 40)}"`,
    )
    assert(toggleRequests.length === 0, 'Native guide language switch makes 0 requests', toggleRequests.join(', '))

    // Real PDF files, drawn offline from the saved panels
    const dialogPdfBtn = page.locator('.guide-dialog .pdf-export-btn')
    await assertPdfExport(page, dialogPdfBtn, 'es', 'Spanish guide PDF exports offline as a complete PDF 1.4 file')
    await page.locator('.guide-dialog__lang').click()
    await page.waitForSelector('.guide-dialog .native-guide[lang="en"]')
    await assertPdfExport(page, dialogPdfBtn, 'en', 'English guide PDF exports offline as a complete PDF 1.4 file')

    // Enlarge one panel above the dialog: Escape closes only the top layer each time
    await page.locator('.guide-dialog .guide-panel').first().click()
    await page.waitForSelector('.lightbox-root')
    await waitForImagesLoaded(page)
    const lbImgInfo = await page.evaluate(() => {
      const img = document.querySelector('.lightbox-root img.lb-img')
      return img ? { complete: img.complete, w: img.naturalWidth, h: img.naturalHeight } : null
    })
    assert(
      Boolean(lbImgInfo && lbImgInfo.complete && lbImgInfo.w > 0) &&
        (await page.locator('.lightbox-root .panel-overlay').count()) === 1,
      'Saved guide panel enlarges offline in PhotoLightbox with its labels',
      lbImgInfo ? `${lbImgInfo.w}x${lbImgInfo.h}` : 'missing',
    )
    await page.keyboard.press('Escape')
    await page.waitForSelector('.lightbox-root', { state: 'detached' })
    await page.waitForTimeout(200)
    assert((await page.locator('.guide-dialog').count()) === 1, 'Escape closes the enlarged panel and keeps the guide dialog open')
    await page.keyboard.press('Escape')
    await page.waitForSelector('.guide-dialog', { state: 'detached' })
    assert((await page.locator('.guide-dialog').count()) === 0, 'Escape closes the guide dialog while offline')
    await page.waitForTimeout(200)

    // Clear filters and capture Guides Confirmar screenshots (Light & Dark EN - Opus F15 + R2 F5 uniform header heights)
    await page.locator('.clear-btn').click()
    await page.waitForTimeout(200)
    await page.evaluate(() => window.scrollTo(0, 0))
    const clippedGuideBadges = await page.evaluate(() =>
      [...document.querySelectorAll('.guide-card .guide-card__top')]
        .filter((el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight + 1).length,
    )
    assert(
      clippedGuideBadges === 0,
      'Confirmar guide card badges wrap without clipping (including 3-badge cross-genus cards)',
      `clipped=${clippedGuideBadges}`,
    )
    await collectDomMetrics(page, 'desk_guides_confirmar_light_en', { errorBucket: deskErrors })
    await snap(page, 'desk_guides_confirmar_light_en.png')
    await setTheme(page, 'Dark')
    await collectDomMetrics(page, 'desk_guides_dark_en', { errorBucket: deskErrors })
    await snap(page, 'desk_guides_dark_en.png')
    await setTheme(page, 'Light')

    // Verify Guides -> All Taxa searches "Mechanitis" offline and opens taxon reference sheet
    await page.locator('.mode-switch button[role="tab"]', { hasText: /All Taxa/i }).click()
    await page.waitForTimeout(200)
    const taxaSearch = page.locator('.guides-view input[type="search"]').first()
    await taxaSearch.fill('Mechanitis')
    await page.waitForTimeout(200)
    const taxaHitCount = await page.locator('.taxa-row').count()
    assert(taxaHitCount > 0, 'Guides -> All Taxa searches "Mechanitis" offline', `hits=${taxaHitCount}`)
    const taxonName = 'Mechanitis polymnia proceriformis'
    await taxaSearch.fill('Mechanitis polymnia')
    await page.locator(`.taxa-row[data-taxon="${taxonName}"]`).click()
    await page.waitForSelector('.taxa-detail .match-card')
    await page.locator('.taxa-detail .taxon-head__link', { hasText: 'Sangay' }).waitFor({ timeout: 10000 })
    const taxaDetail = page.locator('.taxa-detail')
    const taxaHeading = (await taxaDetail.locator('#taxon-heading').innerText()).trim()
    const taxaLineage = (await taxaDetail.locator('.taxon-head__lineage').innerText()).replace(/\s+/g, ' ')
    const taxaLinks = await taxaDetail.locator('.taxon-head__link').evaluateAll((els) => els.map((a) => a.href))
    assert(
      taxaHeading === taxonName && /Danainae.*Ithomiini/.test(taxaLineage),
      'All Taxa opens the detail pane offline with name and classification',
      `taxon="${taxaHeading}", lineage="${taxaLineage.trim()}"`,
    )
    assert(
      ['sangay', 'noreste', 'cotacachi'].every((site) => taxaLinks.some((url) => url.startsWith(`https://www.${site}.eu/en/fiche-papillon/`))),
      'All Taxa links to the species pages of Sangay, Noreste and Cotacachi',
      `links=${taxaLinks.length}`,
    )
    await taxaDetail.locator('.match-card .match-card__actions .btn--primary').first().click()
    await page.waitForSelector('.guide-dialog .native-guide[data-card-id]')
    await page.keyboard.press('Escape')
    await page.waitForSelector('.guide-dialog', { state: 'detached' })
    await page.waitForTimeout(200)
    assert((await taxaDetail.count()) === 1, 'All Taxa matching guide opens in the native dialog and returns to the same taxon')
    await page.evaluate(() => window.scrollTo(0, 0))
    await collectDomMetrics(page, 'desk_guides_taxa_light_en', { errorBucket: deskErrors })
    await snap(page, 'desk_guides_taxa_light_en.png')

    const offlineAddedErrors =
      deskErrors.consoleErrors.length + deskErrors.pageErrors.length - errCountBeforeOffline
    assert(offlineAddedErrors === 0, 'Zero fatal console/page errors during complete offline session', `errors=${offlineAddedErrors}`)

    // Switch back online!
    await deskCtx.setOffline(false)
    await page.waitForTimeout(200)

    // =========================================================================
    // [4] INSTALL PROMPT UX (Desktop beforeinstallprompt)
    // =========================================================================
    console.log('\n[4] Testing Install Prompt UX (synthetic beforeinstallprompt)...')
    await navTo(page, 'Identify', 'Identificar')
    await page.waitForSelector('.intake-drop')
    await page.evaluate(() => {
      localStorage.removeItem('lep-id:install-dismissed-until')
      const ev = new Event('beforeinstallprompt', { cancelable: true })
      ev.prompt = async () => {}
      ev.userChoice = Promise.resolve({ outcome: 'dismissed', platform: 'web' })
      window.dispatchEvent(ev)
    })
    await page.waitForSelector('.install-bar')
    const hasInstallBtn = await page.locator('.install-bar button', { hasText: 'Install App' }).isVisible()
    const hasNotNowBtn = await page.locator('.install-bar button', { hasText: 'Not now' }).isVisible()
    assert(hasInstallBtn && hasNotNowBtn, 'InstallBanner renders Install App & Not now on beforeinstallprompt')
    await page.locator('.install-bar button', { hasText: 'Not now' }).click()
    await page.waitForSelector('.install-bar', { state: 'detached' })
    assert((await page.locator('.install-bar').count()) === 0, 'InstallBanner dismisses cleanly on Not now')

    // =========================================================================
    // [5] FULL IDENTIFY WORKFLOW (Desktop 1366x650)
    // =========================================================================
    console.log('\n[5] Testing Full Identify Workflow on Desktop (1366x650)...')
    // Test Inference Mode privacy line & On-Device 0 network requests first on intake
    const modeSegs = page.locator('.intake-row .mode-segments button[role="radio"]')
    await modeSegs.nth(1).click() // On-Device
    const localPrivacy = await page.locator('.privacy-line').innerText()
    assert(
      /stays on this device|no upload/i.test(localPrivacy),
      'On-Device mode updates privacy line',
      `"${localPrivacy.trim()}"`,
    )
    // Try uploading in On-Device mode with no local weights -> asserts 0 network requests to server!
    const predictBeforeLocal = netState.predictCalls.length
    const healthBeforeLocal = netState.healthHits
    await modeSegs.nth(2).click() // Server
    const serverPrivacy = await page.locator('.privacy-line').innerText()
    assert(
      serverPrivacy.includes('ithomiini-ikiam.com') && serverPrivacy.includes('fr4nzzch-butterfly-id.hf.space'),
      'Server mode privacy line discloses BOTH configured server hosts (primary & fallback)',
      `"${serverPrivacy.trim()}"`,
    )
    await modeSegs.nth(0).click() // Auto

    // Astra F2: verify pasting an image while on Guides, History, or Packs does NOT ingest or trigger /predict_raw!
    const predictBeforeBgPaste = netState.predictCalls.length
    for (const [enTab, esTab] of [
      ['Guides', 'Guías'],
      ['History', 'Historial'],
      ['Offline Packs', 'Paquetes sin conexión'],
    ]) {
      await navTo(page, enTab, esTab)
      await page.waitForTimeout(120)
      await page.evaluate(() => {
        const dt = new DataTransfer()
        dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'bg-paste.png', { type: 'image/png' }))
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
        window.dispatchEvent(ev)
      })
      await page.waitForTimeout(120)
    }
    await navTo(page, 'Identify', 'Identificar')
    await page.waitForSelector('.intake-drop')
    assert(
      netState.predictCalls.length === predictBeforeBgPaste && (await page.locator('.photo-strip').count()) === 0,
      'KeepAlive guard: pasting an image on Guides/History/Packs does NOT ingest or trigger prediction',
      `predictDelta=${netState.predictCalls.length - predictBeforeBgPaste}`,
    )

    // Verify On-Device sends 0 network requests when invoked on a photo
    await modeSegs.nth(1).click() // On-Device
    const fileInput = page.locator('input[type="file"]').first()
    await fileInput.setInputFiles({
      name: 'heliconius-field-test.png',
      mimeType: 'image/png',
      buffer: testPng,
    })
    await page.waitForSelector('.error-card', { timeout: 10000 })
    assert(
      netState.predictCalls.length === predictBeforeLocal && netState.healthHits === healthBeforeLocal,
      'On-Device mode sends 0 network requests when no local model installed',
      `predictDelta=${netState.predictCalls.length - predictBeforeLocal}, healthDelta=${netState.healthHits - healthBeforeLocal}`,
    )
    // Remove that test photo so we return cleanly to idle and switch to Auto
    await page.locator('.photo-strip button[aria-label="Remove photo"]').click()
    await page.waitForSelector('.intake-drop')
    await page.locator('.intake-row .mode-segments button[role="radio"]').nth(0).click() // Auto

    // Upload test butterfly PNG in Auto (Server) mode
    await fileInput.setInputFiles({
      name: 'heliconius-field-test.png',
      mimeType: 'image/png',
      buffer: testPng,
    })
    await page.waitForSelector('.top-match', { timeout: 15000 })
    await page.waitForSelector('.compare-stage')
    await page.waitForSelector('.confirmar-card')
    await waitForImagesLoaded(page)

    // Verify intake folded to thumbnail strip
    assert(
      (await page.locator('.photo-strip').isVisible()) && (await page.locator('.intake-drop').count()) === 0,
      'Intake folds to thumbnail strip after upload',
    )

    // Top Match shows the calibrated 93%; every Candidates row shows the model's raw share (83% / 83% / 13%)
    const topMatchText = await page.locator('.top-match').innerText()
    const topScoreText = (await page.locator('.top-match .top-match__score').innerText()).trim()
    const treeTopSpPct = (
      await page.locator('[data-row-key="s:Heliconius numata"] .tree-row__pct').innerText()
    ).trim()
    const treeTopGenusPct = (
      await page.locator('[data-row-key="g:Heliconius"] .tree-row__pct').innerText()
    ).trim()
    const treeSecondGenusPct = (
      await page.locator('[data-row-key="g:Melinaea"] .tree-row__pct').innerText()
    ).trim()
    assert(
      topMatchText.includes('Heliconius numata') && topScoreText === '93%',
      'Top Match shows calibrated 93% for Heliconius numata',
      `topMatch="${topScoreText}"`,
    )
    assert(
      treeTopGenusPct === '83%' && treeTopSpPct === '83%' && treeSecondGenusPct === '13%',
      'Candidates tree shows raw model shares on every row (Heliconius 83%, Heliconius numata 83%, Melinaea 13%)',
      `Heliconius="${treeTopGenusPct}", Heliconius numata="${treeTopSpPct}", Melinaea="${treeSecondGenusPct}"`,
    )
    assert(
      /^Share of the model.s score$/.test((await page.locator('.tree-head__note').innerText()).trim()),
      'Candidates header says the percentages are shares of the model score',
    )

    // Verify credit license is not duplicated (Opus F12)
    const compareCreditText = (await page.locator('.compare-credit').innerText()).trim()
    assert(
      !compareCreditText.includes('(CC-BY) · CC-BY'),
      'CompareStage photo credit deduplicates CC license text while keeping link',
      `"${compareCreditText}"`,
    )

    // Verify CompareStage shows 2 numbered wing boxes beside Reference Photo
    const boxCount = await page.locator('.wing-box-outline').count()
    const badgeCount = await page.locator('.wing-badge-hit').count()
    const refImgLoaded = await page.evaluate(() => {
      const imgs = [...document.querySelectorAll('.compare-pane img.photo-img')]
      return imgs.length >= 2 && imgs.every((i) => i.complete && i.naturalWidth > 0)
    })
    assert(boxCount === 2 && badgeCount === 2, 'CompareStage renders 2 numbered wing boxes', `boxes=${boxCount}, badges=${badgeCount}`)
    assert(refImgLoaded, 'CompareStage renders User Photo beside loaded Reference Photo')

    // Verify ConfirmarCard displays w6_01 (Heliconius numata vs Melinaea menophilus), surface badge & PILOT10 field note
    const confirmarText = await page.locator('.confirmar-card').innerText()
    assert(
      confirmarText.includes('Heliconius numata') && confirmarText.includes('Melinaea menophilus'),
      'ConfirmarCard matches w6_01 (Heliconius numata vs Melinaea menophilus)',
    )
    assert(
      /Upperside & underside/i.test(confirmarText),
      'ConfirmarCard displays upfront surface badge',
    )
    assert(
      /antennae/i.test(confirmarText) && !/Field-audit/i.test(confirmarText),
      'ConfirmarCard displays PILOT10 field-audit note for w6_01',
    )

    // Desktop fold & DOM metrics check + screenshot (Light EN)
    await page.evaluate(() => window.scrollTo(0, 0))
    const mDeskRes = await collectDomMetrics(page, 'desk_identify_results_light_en', {
      checkFold: true,
      errorBucket: deskErrors,
    })
    assert(mDeskRes.overflowPx === 0, 'Desktop 1366x650 results has 0 horizontal overflow', `overflow=${mDeskRes.overflowPx}`)
    assert(
      Boolean(mDeskRes.fold?.compareStage && mDeskRes.fold.compareStage.bottom <= 650),
      'Desktop 1366x650 CompareStage fits above the fold (<= 650px)',
      `bottom=${mDeskRes.fold?.compareStage?.bottom}`,
    )
    assert(
      Boolean(mDeskRes.fold?.confirmarCard && mDeskRes.fold.confirmarCard.top < 650),
      'Desktop 1366x650 ConfirmarCard opening row visible above the fold (< 650px)',
      `top=${mDeskRes.fold?.confirmarCard?.top}`,
    )
    await snap(page, 'desk_identify_results_light_en.png')

    // Expand the native guide -> enlarge a panel -> zoom -> capture desk_lightbox_dark_en.png -> close on Esc
    await page.locator('.confirmar-card button', { hasText: 'Open guide' }).click()
    await page.waitForSelector('.confirmar-card .native-guide[data-card-id="w6_01"]')
    const inlinePanels = await loadGuidePanels(page, '.confirmar-card')
    assert(
      inlinePanels.count === 4 && inlinePanels.empty.length === 0,
      'ConfirmarCard shows the native w6_01 guide with its 4 panels',
      `panels=${inlinePanels.count}, empty=${inlinePanels.empty.length}`,
    )
    await page.locator('.confirmar-card .guide-panel').first().click()
    await page.waitForSelector('.lightbox-root')
    await waitForImagesLoaded(page)
    await snap(page, 'desk_lightbox_dark_en.png')
    await page.locator('.lightbox-root button[aria-label="Zoom in"]').click()
    await page.waitForTimeout(120)
    const zoomedTransform = await page.locator('.lightbox-root .lb-transform').getAttribute('style')
    assert(
      /scale\((1\.[1-9]|[2-9])/.test(zoomedTransform || ''),
      'PhotoLightbox zoom in updates transform scale',
      zoomedTransform || '',
    )
    await page.keyboard.press('Escape')
    await page.waitForSelector('.lightbox-root', { state: 'detached' })
    assert((await page.locator('.lightbox-root').count()) === 0, 'Confirmar PhotoLightbox closes on Escape')
    await page.waitForTimeout(200)
    // The same guide in the full dialog
    await page.locator('.confirmar-card .open-full-guide').click()
    await page.waitForSelector('.guide-dialog .native-guide[data-card-id="w6_01"]')
    assert(
      (await page.locator('.guide-dialog .pdf-export-btn').count()) === 1 && (await page.locator('.guide-dialog__lang').isVisible()),
      'Full guide dialog offers the language switch and PDF export',
    )
    await page.keyboard.press('Escape')
    await page.waitForSelector('.guide-dialog', { state: 'detached' })
    await page.waitForTimeout(200)
    // Collapse Confirmar guide back cleanly
    await page.locator('.confirmar-card button', { hasText: 'Hide guide' }).click()

    // Test Candidate Tree keyboard navigation (Up/Down + Enter)
    const firstTreeItem = page.locator('[role="tree"] [role="treeitem"]').first()
    await firstTreeItem.focus()
    const initialFocusedKey = await page.evaluate(() => document.activeElement?.getAttribute('data-row-key'))
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(80)
    const downFocusedKey = await page.evaluate(() => document.activeElement?.getAttribute('data-row-key'))
    await page.keyboard.press('ArrowUp')
    await page.waitForTimeout(80)
    const upFocusedKey = await page.evaluate(() => document.activeElement?.getAttribute('data-row-key'))
    assert(
      initialFocusedKey && downFocusedKey && downFocusedKey !== initialFocusedKey && upFocusedKey === initialFocusedKey,
      'Candidate Tree supports ArrowDown / ArrowUp roving keyboard navigation',
      `first=${initialFocusedKey}, down=${downFocusedKey}, up=${upFocusedKey}`,
    )

    // Test Location filter (Any -> Ecuador -> Oriente -> Any) with ZERO extra /predict_raw requests!
    const predictBeforeGeo = netState.predictCalls.length
    await page.locator('.loc-bar__desktop-controls button', { hasText: 'Change location' }).click()
    await page.waitForSelector('.loc-advanced')
    await page.locator('.loc-advanced select').selectOption('EC')
    await page.waitForTimeout(200)
    const ecLocText = await page.locator('.loc-bar__value').innerText()
    await page.locator('.loc-advanced button', { hasText: /^Oriente$/ }).click()
    await page.waitForTimeout(200)
    const orienteLocText = await page.locator('.loc-bar__value').innerText()
    await page.locator('.loc-bar__desktop-controls .loc-chip', { hasText: /^Anywhere$/ }).click()
    await page.waitForTimeout(200)
    await page.locator('.loc-bar__desktop-controls button', { hasText: 'Change location' }).click() // close advanced
    assert(
      netState.predictCalls.length === predictBeforeGeo &&
        /Ecuador/i.test(ecLocText) &&
        /Oriente/i.test(orienteLocText),
      'Location filter (Any -> Ecuador -> Oriente -> Any) reranks purely on-device with 0 extra /predict_raw requests',
      `extraCalls=${netState.predictCalls.length - predictBeforeGeo}, ec="${ecLocText}", oriente="${orienteLocText}"`,
    )

    // Test atomic scope switch with rejected Wing 1 re-inference -> keeps All wings & shows inline retry! (Astra F4)
    netState.failNextPredict = true
    netState.allowNextNetworkError = true
    await page.locator('.scope-pills button[role="radio"]', { hasText: 'Wing 1' }).click()
    await page.waitForSelector('.scope-error-banner', { timeout: 8000 })
    netState.allowNextNetworkError = false
    const allWingsStillChecked = await page
      .locator('.scope-pills button[role="radio"]', { hasText: 'All wings' })
      .getAttribute('aria-checked')
    const wing1NotChecked = await page
      .locator('.scope-pills button[role="radio"]', { hasText: 'Wing 1' })
      .getAttribute('aria-checked')
    assert(
      allWingsStillChecked === 'true' && wing1NotChecked === 'false' && (await page.locator('.scope-error-banner').isVisible()),
      'Rejected Wing 1 scope switch preserves All wings selection and shows inline retry banner',
      `allWings=${allWingsStillChecked}, wing1=${wing1NotChecked}`,
    )

    // Click Retry in inline banner -> succeeds and commits Wing 1 with box=[...]
    const predictBeforeScope = netState.predictCalls.length
    await page.locator('.scope-error-banner .scope-retry-btn').click()
    await page.waitForSelector('.scope-error-banner', { state: 'detached', timeout: 8000 })
    await page.waitForTimeout(250)
    const wing1NowChecked = await page
      .locator('.scope-pills button[role="radio"]', { hasText: 'Wing 1' })
      .getAttribute('aria-checked')
    const boxCall = netState.predictCalls.slice(predictBeforeScope).find((c) => Boolean(c.box))
    assert(
      Boolean(boxCall) && wing1NowChecked === 'true',
      'Inline retry commits Wing 1 scope and sends box=[...] to /predict_raw',
      boxCall?.box || 'none',
    )
    const deskScopes = page.locator('.scope-pills button[role="radio"]')
    await assertScopeChoices(deskScopes, 'Wing 1', 'Desktop keeps every scope after switching to Wing 1')

    const predictBeforeWhole = netState.predictCalls.length
    await page.locator('.scope-pills button[role="radio"]', { hasText: 'Whole photo' }).click()
    await page.waitForTimeout(400)
    const wholeCall = netState.predictCalls.slice(predictBeforeWhole).find((c) => c.hasYoloOff)
    assert(Boolean(wholeCall), 'Desktop scope switch to Whole photo sends yolo=off to /predict_raw')
    await assertScopeChoices(deskScopes, 'Whole photo', 'Desktop keeps every scope after switching to Whole photo')

    // Switch back to All wings
    await page.locator('.scope-pills button[role="radio"]', { hasText: 'All wings' }).click()
    await page.waitForTimeout(200)

    // Capture Desktop Spanish Light screenshot (Opus F15)
    await setTheme(page, 'Light')
    await setLang(page, 'es')
    await page.waitForTimeout(200)
    await page.evaluate(() => window.scrollTo(0, 0))
    await collectDomMetrics(page, 'desk_identify_results_light_es', { errorBucket: deskErrors })
    await snap(page, 'desk_identify_results_light_es.png')

    // Test Dark + Spanish toggle and capture desk_identify_results_dark_es.png
    await setTheme(page, 'Dark')
    await page.waitForTimeout(200)
    const darkThemeAttr = await page.evaluate(() => document.documentElement.getAttribute('data-theme'))
    const esNavText = await page.locator('nav.desktop-nav').innerText()
    assert(
      darkThemeAttr === 'dark' && esNavText.includes('Identificar') && esNavText.includes('Guías'),
      'Dark theme & Spanish locale toggle update data-theme="dark" and Spanish labels',
      `theme=${darkThemeAttr}`,
    )
    await page.evaluate(() => window.scrollTo(0, 0))
    await snap(page, 'desk_identify_results_dark_es.png')

    // Restore Light + EN for About & History tests
    await setTheme(page, 'Light')
    await setLang(page, 'en')
    await page.waitForTimeout(150)

    // Test About Modal
    await page.locator('header .brand-btn').click()
    await page.waitForSelector('.about-dialog')
    const aboutText = await page.locator('.about-dialog').innerText()
    const hasDinoLicenseLink =
      (await page.locator('.about-dialog a[href*="DINOv3-LICENSE.txt"]').count()) > 0
    assert(
      aboutText.includes('Built with DINOv3.') &&
        hasDinoLicenseLink &&
        /Single-photo sex prediction is not offered/i.test(aboutText) &&
        /EXIF/i.test(aboutText),
      'About modal displays "Built with DINOv3.", license link, honest privacy wording, and no single-photo sex claim',
    )
    await page.keyboard.press('Escape')
    await page.waitForSelector('.about-dialog', { state: 'detached' })

    // Test History view (IndexedDB saved entry -> Light & Dark screenshots -> COLD RELOAD -> reopen -> rerank location with 0 server calls -> delete)
    await navTo(page, 'History', 'Historial')
    await page.waitForSelector('.history-card')
    await waitForImagesLoaded(page)
    await page.evaluate(() => window.scrollTo(0, 0))
    await collectDomMetrics(page, 'desk_history_light_en', { errorBucket: deskErrors })
    await snap(page, 'desk_history_light_en.png')
    await setTheme(page, 'Dark')
    await collectDomMetrics(page, 'desk_history_dark_en', { errorBucket: deskErrors })
    await snap(page, 'desk_history_dark_en.png')
    await setTheme(page, 'Light')

    const historyText = await page.locator('.history-card').first().innerText()
    assert(historyText.includes('Heliconius numata'), 'History view displays saved IndexedDB identification')

    // Astra F5: FULL COLD PAGE RELOAD before opening History entry, then verify location rerank (0 server calls) & wing box!
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForSelector('.app-header')
    await navTo(page, 'History', 'Historial')
    await page.waitForSelector('.history-card')
    await page.locator('.history-card .history-open-btn').first().click()
    await page.waitForSelector('.top-match')
    assert(
      (await page.locator('.top-match').innerText()).includes('Heliconius numata'),
      'History Open after full cold reload restores saved result in Identify',
    )
    const predictBeforeColdRerank = netState.predictCalls.length
    await page.locator('.loc-bar__desktop-controls button', { hasText: 'Change location' }).click()
    await page.waitForSelector('.loc-advanced')
    await page.locator('.loc-advanced select').selectOption('EC')
    await page.waitForTimeout(250)
    const coldLocVal = (await page.locator('.loc-bar__value').innerText()).trim()
    const rerankDisabledCount = await page.locator('.loc-bar__disabled').count()
    assert(
      netState.predictCalls.length === predictBeforeColdRerank &&
        rerankDisabledCount === 0 &&
        /Ecuador/i.test(coldLocVal),
      'History Open after cold reload reranks location purely on-device using persisted raw full_leaves (0 server calls)',
      `extraCalls=${netState.predictCalls.length - predictBeforeColdRerank}, loc="${coldLocVal}"`,
    )
    // Verify wing scope on cold-reloaded history entry sends box=[...]
    const predictBeforeColdBox = netState.predictCalls.length
    await page.locator('.scope-pills button[role="radio"]', { hasText: 'Wing 1' }).click()
    await page.waitForTimeout(350)
    const coldBoxCall = netState.predictCalls.slice(predictBeforeColdBox).find((c) => Boolean(c.box))
    assert(Boolean(coldBoxCall), 'History Open after cold reload sends box=[...] on Wing 1 scope switch', coldBoxCall?.box || 'none')

    // Go back to History and delete entry
    await navTo(page, 'History', 'Historial')
    await page.waitForSelector('.history-card')
    await page.locator('.history-card button[aria-label="Delete"]').first().click()
    await page.waitForSelector('.confirm-delete')
    await page.locator('.confirm-delete button', { hasText: 'Delete' }).click()
    await page.waitForSelector('.empty-history')
    assert(await page.locator('.empty-history').isVisible(), 'History entry deletes cleanly after confirmation')

    await deskCtx.close()

    // =========================================================================
    // MOBILE CONTEXT (390x660 browser + 390x750 installed + 360px overflow check)
    // =========================================================================
    console.log('\n[6] Testing Mobile Workflows (390x660, 390x750, 360px overflow & 44px touch targets)...')
    const mobCtx = await browser.newContext({
      viewport: { width: 390, height: 660 },
      hasTouch: true,
      isMobile: true,
      locale: 'en-US',
      colorScheme: 'light',
      serviceWorkers: 'allow',
    })
    await setupNetworkRoutes(mobCtx, netState)
    const mobPage = await mobCtx.newPage()
    const mobErrors = attachErrorCollectors(mobPage, 'mobile')

    await mobPage.goto(BASE_URL, { waitUntil: 'networkidle' })
    await setTheme(mobPage, 'Light')
    await setLang(mobPage, 'en')
    await mobPage.evaluate(() => window.scrollTo(0, 0))

    const mMobEmpty = await collectDomMetrics(mobPage, 'mob_identify_empty_light_en', {
      isMobile: true,
      errorBucket: mobErrors,
    })
    assert(mMobEmpty.overflowPx === 0, 'Mobile 390x660 empty Identify has 0 horizontal overflow', `overflow=${mMobEmpty.overflowPx}`)
    await snap(mobPage, 'mob_identify_empty_light_en.png')

    // Upload test photo on Mobile
    await mobPage.locator('input[type="file"]').first().setInputFiles({
      name: 'heliconius-mobile-test.png',
      mimeType: 'image/png',
      buffer: testPng,
    })
    await mobPage.waitForSelector('.top-match', { timeout: 15000 })
    await mobPage.waitForSelector('.compare-stage')
    await mobPage.waitForSelector('.confirmar-card')
    await waitForImagesLoaded(mobPage)
    await mobPage.evaluate(() => window.scrollTo(0, 0))

    const mMobRes = await collectDomMetrics(mobPage, 'mob_identify_results_light_en', {
      isMobile: true,
      checkFold: true,
      errorBucket: mobErrors,
    })
    assert(mMobRes.overflowPx === 0, 'Mobile 390x660 results has 0 horizontal overflow', `overflow=${mMobRes.overflowPx}`)
    assert(
      Boolean(mMobRes.fold?.compareStage && mMobRes.fold.compareStage.bottom <= 600),
      'Mobile 390x660 CompareStage fits above bottom nav (<= 600px)',
      `bottom=${mMobRes.fold?.compareStage?.bottom}`,
    )
    assert(
      Boolean(mMobRes.fold?.firstCandidate && mMobRes.fold.firstCandidate.bottom <= 600),
      'Mobile 390x660 first Candidate Tree item fits above bottom nav (<= 600px)',
      `candBottom=${mMobRes.fold?.firstCandidate?.bottom}`,
    )
    // Astra F13: assert collapsed phone candidate row is a distinct competing alternative (Melinaea, NOT Heliconius)!
    const mobFirstCandText = (await mobPage.locator('.tree-panel [role="treeitem"]').first().innerText()).trim()
    assert(
      /Melinaea/i.test(mobFirstCandText) && !/Heliconius/i.test(mobFirstCandText),
      'Mobile 390x660 collapsed Candidates surfaces distinct competing alternative (Melinaea, not Heliconius)',
      `"${mobFirstCandText.replace(/\s+/g, ' ')}"`,
    )
    // Opus F7: verify Square button removed from phone pane header and Single photo view is inside Scope sheet
    assert(
      (await mobPage.locator('.compare-pane button[aria-label="Full width"]').count()) === 0,
      'Phone CompareStage header removed ambiguous Square single-photo button',
    )
    await snap(mobPage, 'mob_identify_results_light_en.png')

    // Test single 44px phone scope menu on 390x660!
    const phoneScopeBtn = mobPage.locator('.compare-pane .phone-select-btn').first()
    const scopeBtnBox = await phoneScopeBtn.boundingBox()
    assert(
      Boolean(scopeBtnBox && scopeBtnBox.height >= 43.5),
      'Mobile phone scope selector button is >= 44px tall',
      scopeBtnBox ? `${scopeBtnBox.width.toFixed(1)}x${scopeBtnBox.height.toFixed(1)}` : 'missing',
    )
    const mobPredictBeforeBox = netState.predictCalls.length
    await phoneScopeBtn.click()
    await mobPage.waitForSelector('.choice-sheet')
    await mobPage.locator('.choice-sheet button[role="radio"]', { hasText: 'Wing 1' }).click()
    await mobPage.waitForTimeout(400)
    const mobBoxCall = netState.predictCalls.slice(mobPredictBeforeBox).find((c) => Boolean(c.box))
    assert(Boolean(mobBoxCall), 'Mobile 44px scope menu Wing 1 sends box=[...] to /predict_raw')

    const mobPredictBeforeWhole = netState.predictCalls.length
    await phoneScopeBtn.click()
    await mobPage.waitForSelector('.choice-sheet')
    const mobScopes = mobPage.locator('.choice-sheet button[role="radio"]')
    await assertScopeChoices(mobScopes, 'Wing 1', 'Mobile keeps every scope after switching to Wing 1')
    await mobPage.locator('.choice-sheet button[role="radio"]', { hasText: 'Whole photo' }).click()
    await mobPage.waitForTimeout(400)
    const mobWholeCall = netState.predictCalls.slice(mobPredictBeforeWhole).find((c) => c.hasYoloOff)
    assert(Boolean(mobWholeCall), 'Mobile 44px scope menu Whole photo sends yolo=off to /predict_raw')

    // Switch back to All wings, resize to 390x750 (installed PWA viewport), Dark + ES screenshot
    await phoneScopeBtn.click()
    await mobPage.waitForSelector('.choice-sheet')
    await assertScopeChoices(mobScopes, 'Whole photo', 'Mobile keeps every scope after switching to Whole photo')
    await mobPage.locator('.choice-sheet button[role="radio"]', { hasText: 'All wings' }).click()
    await mobPage.waitForTimeout(200)
    await mobPage.setViewportSize({ width: 390, height: 750 })
    await setTheme(mobPage, 'Dark')
    await setLang(mobPage, 'es')
    await mobPage.waitForTimeout(200)
    await mobPage.evaluate(() => window.scrollTo(0, 0))
    const mMobDarkEs = await collectDomMetrics(mobPage, 'mob_identify_results_dark_es', {
      isMobile: true,
      checkFold: true,
      errorBucket: mobErrors,
    })
    assert(mMobDarkEs.overflowPx === 0, 'Mobile 390x750 Dark ES results has 0 horizontal overflow', `overflow=${mMobDarkEs.overflowPx}`)
    await snap(mobPage, 'mob_identify_results_dark_es.png')

    // Check 360px width overflow + competing alternative ABOVE bottom nav AND capture mob_360px_results_dark_es.png!
    await mobPage.setViewportSize({ width: 360, height: 660 })
    await mobPage.waitForTimeout(150)
    await mobPage.evaluate(() => window.scrollTo(0, 0))
    const mMob360 = await collectDomMetrics(mobPage, 'mob_360px_results_dark_es', {
      isMobile: true,
      checkFold: true,
      errorBucket: mobErrors,
    })
    assert(
      mMob360.overflowPx === 0 && mMob360.innerWidth === 360,
      'Mobile 360px results has 0 horizontal overflow (innerWidth=360)',
      `viewport=${mMob360.viewport}, overflow=${mMob360.overflowPx}`,
    )
    assert(
      Boolean(
        mMob360.fold?.firstCandidate &&
          mMob360.fold?.bottomNav &&
          mMob360.fold.firstCandidate.bottom <= mMob360.fold.bottomNav.top,
      ),
      'Mobile 360x660 Dark ES competing alternative row clears bottom nav bar (candBottom <= navTop)',
      `candBottom=${mMob360.fold?.firstCandidate?.bottom}, navTop=${mMob360.fold?.bottomNav?.top}`,
    )
    await snap(mobPage, 'mob_360px_results_dark_es.png')

    // Back to 390x660, Light EN for Guides & Dark EN for Packs
    await mobPage.setViewportSize({ width: 390, height: 660 })
    await setTheme(mobPage, 'Light')
    await setLang(mobPage, 'en')
    await navTo(mobPage, 'Guides', 'Guías')
    await mobPage.waitForSelector('.guides-view')
    await waitForImagesLoaded(mobPage)
    await mobPage.evaluate(() => window.scrollTo(0, 0))
    const mMobGuides = await collectDomMetrics(mobPage, 'mob_guides_light_en', {
      isMobile: true,
      errorBucket: mobErrors,
    })
    assert(mMobGuides.overflowPx === 0, 'Mobile 390x660 Guides has 0 horizontal overflow', `overflow=${mMobGuides.overflowPx}`)
    await snap(mobPage, 'mob_guides_light_en.png')

    await navTo(mobPage, 'Offline Packs', 'Paquetes sin conexión')
    await mobPage.waitForSelector('.packs-view')
    await setTheme(mobPage, 'Dark')
    await mobPage.evaluate(() => window.scrollTo(0, 0))
    const mMobPacks = await collectDomMetrics(mobPage, 'mob_packs_dark_en', {
      isMobile: true,
      errorBucket: mobErrors,
    })
    assert(mMobPacks.overflowPx === 0, 'Mobile 390x660 Packs has 0 horizontal overflow', `overflow=${mMobPacks.overflowPx}`)
    await snap(mobPage, 'mob_packs_dark_en.png')

    await mobCtx.close()

    // =========================================================================
    // [7] iOS SAFARI INSTALL SHEET (390x660 iPhone Safari UA)
    // =========================================================================
    console.log('\n[7] Testing iOS Safari 3-step install guide sheet (390x660)...')
    const iosCtx = await browser.newContext({
      viewport: { width: 390, height: 660 },
      hasTouch: true,
      isMobile: true,
      locale: 'en-US',
      colorScheme: 'light',
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    })
    await setupNetworkRoutes(iosCtx, netState)
    const iosPage = await iosCtx.newPage()
    const iosErrors = attachErrorCollectors(iosPage, 'ios')

    await iosPage.goto(BASE_URL, { waitUntil: 'networkidle' })
    await iosPage.waitForSelector('.install-bar')
    await iosPage.locator('.install-bar button', { hasText: 'Install App' }).click()
    await iosPage.waitForSelector('.ios-sheet')

    const iosSheetText = await iosPage.locator('.ios-sheet').innerText()
    assert(
      /1\.\s*Tap the Share/i.test(iosSheetText) &&
        /2\.\s*Choose Add to Home Screen/i.test(iosSheetText) &&
        /3\.\s*Tap Add/i.test(iosSheetText),
      'iOS Safari install guide sheet renders 3-step Share -> Add to Home Screen -> Add instructions',
    )
    const mIos = await collectDomMetrics(iosPage, 'mob_ios_install_light_en', {
      isMobile: true,
      errorBucket: iosErrors,
    })
    assert(mIos.overflowPx === 0, 'iOS install sheet has 0 horizontal overflow', `overflow=${mIos.overflowPx}`)
    await snap(iosPage, 'mob_ios_install_light_en.png')

    // Close on Escape
    await iosPage.keyboard.press('Escape')
    await iosPage.waitForSelector('.ios-sheet', { state: 'detached' })
    assert((await iosPage.locator('.ios-sheet').count()) === 0, 'iOS install sheet closes cleanly on Escape')

    await iosCtx.close()

    // =========================================================================
    // [8] Aggregate DOM Audit Assertions & Write metrics.md
    // =========================================================================
    console.log('\n[8] Checking aggregated DOM metrics & writing metrics.md...')
    const mobileSmallTargets = viewMetrics
      .filter((m) => m.viewName.startsWith('mob_'))
      .flatMap((m) => m.smallTargets.map((t) => ({ view: m.viewName, ...t })))
    const allMissingNames = viewMetrics.flatMap((m) =>
      m.missingNames.map((n) => ({ view: m.viewName, ...n })),
    )
    const allBrokenImages = viewMetrics.flatMap((m) =>
      m.brokenImages.map((img) => ({ view: m.viewName, ...img })),
    )

    assert(
      mobileSmallTargets.length === 0,
      'Zero mobile interactive touch targets < 44x44 CSS px',
      mobileSmallTargets.length
        ? `${mobileSmallTargets.length} found: ${mobileSmallTargets.slice(0, 6).map((t) => `${t.view}:${t.desc}(${t.w}x${t.h})`).join(', ')}`
        : '0 violations',
    )
    assert(
      allMissingNames.length === 0,
      'Zero interactive controls missing accessible names',
      allMissingNames.length
        ? `${allMissingNames.length} found: ${allMissingNames.slice(0, 6).map((n) => `${n.view}:${n.desc}`).join(', ')}`
        : '0 violations',
    )
    assert(
      allBrokenImages.length === 0,
      'Zero broken visible images across all audited views',
      allBrokenImages.length ? `${allBrokenImages.length} broken` : '0 broken',
    )
    assert(
      allErrors.length === 0,
      'Zero console.error / pageerror events across entire E2E suite',
      allErrors.length ? allErrors.slice(0, 4).join(' | ') : '0 errors',
    )

    writeMetricsReport(assertions, viewMetrics, allErrors)

    const failed = assertions.filter((a) => !a.pass)
    console.log(`\n=== SUMMARY: ${assertions.length - failed.length}/${assertions.length} passed, ${failed.length} failed ===`)
    if (failed.length > 0) {
      for (const f of failed) {
        console.error(`  FAILED: ${f.name}${f.detail ? ` — ${f.detail}` : ''}`)
      }
      process.exitCode = 1
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    await server.stop()
  }
}

function writeMetricsReport(assertionsList, metricsList, errorsList) {
  const lines = []
  lines.push(`# Lepidoptera ID · E2E & Visual/DOM Metrics Audit (\`${basename(OUT_DIR)}\`)`)
  lines.push('')
  const passed = assertionsList.filter((a) => a.pass).length
  lines.push(`- **Assertions:** ${passed}/${assertionsList.length} passed`)
  lines.push(`- **Console / page errors:** ${errorsList.length}`)
  lines.push(`- **Screenshots directory:** \`${OUT_DIR}\``)
  lines.push('')

  lines.push('## Per-view DOM Metrics')
  lines.push('')
  lines.push('| View | Viewport | Overflow (px) | Mobile <44px targets | Missing a11y names | Broken imgs | Console/Page errs |')
  lines.push('|---|---|---:|---:|---:|---:|---:|')
  for (const m of metricsList) {
    lines.push(
      `| \`${m.viewName}\` | ${m.viewport} | ${m.overflowPx} | ${m.smallTargets.length} | ${m.missingNames.length} | ${m.brokenImages.length} | ${m.consoleErrors + m.pageErrors} |`,
    )
  }
  lines.push('')

  lines.push('## First-Screen Fold Bounding Boxes')
  lines.push('')
  for (const m of metricsList.filter((x) => x.fold)) {
    const f = m.fold
    lines.push(`### \`${m.viewName}\` (${f.viewport})`)
    lines.push('')
    lines.push('| Region | Top (px) | Bottom (px) | Height (px) |')
    lines.push('|---|---:|---:|---:|')
    const rows = [
      ['Header', f.header],
      ['Photo Strip', f.photoStrip],
      ['Location Bar', f.locationBar],
      ['Top Match', f.topMatch],
      ['CompareStage', f.compareStage],
      ['Candidate Tree Panel', f.treePanel],
      ['First Candidate Item', f.firstCandidate],
      ['Second Candidate Item', f.secondCandidate],
      ['Confirmar Card', f.confirmarCard],
      ['Mobile Bottom Nav', f.bottomNav],
    ]
    for (const [label, box] of rows) {
      if (!box) continue
      lines.push(`| ${label} | ${box.top} | ${box.bottom} | ${box.height ?? box.bottom - box.top} |`)
    }
    lines.push('')
  }

  const smallAll = metricsList.flatMap((m) => m.smallTargets.map((t) => ({ view: m.viewName, ...t })))
  if (smallAll.length) {
    lines.push('## Mobile Touch Targets < 44px')
    lines.push('')
    for (const t of smallAll) {
      lines.push(`- \`${t.view}\`: \`${t.desc}\` ("${t.name}") — ${t.w}×${t.h} px`)
    }
    lines.push('')
  }

  const missAll = metricsList.flatMap((m) => m.missingNames.map((n) => ({ view: m.viewName, ...n })))
  if (missAll.length) {
    lines.push('## Controls Missing Accessible Names')
    lines.push('')
    for (const n of missAll) {
      lines.push(`- \`${n.view}\`: \`${n.desc}\` (${n.rect.w}×${n.rect.h} px)`)
    }
    lines.push('')
  }

  if (errorsList.length) {
    lines.push('## Console / Page Errors')
    lines.push('')
    for (const e of errorsList) {
      lines.push(`- ${e}`)
    }
    lines.push('')
  }

  lines.push('## E2E Assertions')
  lines.push('')
  lines.push('| Status | Assertion | Detail |')
  lines.push('|---|---|---|')
  for (const a of assertionsList) {
    lines.push(`| ${a.pass ? 'PASS' : 'FAIL'} | ${a.name} | ${String(a.detail || '').replace(/\|/g, '\\|')} |`)
  }
  lines.push('')

  writeFileSync(join(OUT_DIR, 'metrics.md'), lines.join('\n'), 'utf8')
}

main().catch((err) => {
  console.error('FATAL E2E ERROR:', err)
  process.exit(1)
})
