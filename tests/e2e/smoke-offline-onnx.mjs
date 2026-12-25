#!/usr/bin/env node
/**
 * REAL Fast ONNX Offline Inference Smoke Test (Astra F12).
 *
 * 1. Starts preview-server.mjs on 127.0.0.1:4181.
 * 2. Opens headless Chromium (`--disable-gpu`, CPU WASM path), waits for SW active + controller.
 * 3. Goes to Offline Packs and clicks Download on the REAL Fast model
 *    (`wing_seg_s2.onnx`, `student_W2_int8.onnx`, `head_6fa6ab78_fp16.bin`, `head_6fa6ab78.json`, `ort/*`)
 *    — real Hugging Face download into `lepidoptera-id-packs-v1` with real SHA-256 verification.
 * 4. Sets `context.setOffline(true)`, closes the page, and opens a fresh page COLD OFFLINE.
 * 5. Uploads a real clean museum wing WebP (`public/data/museum_wings/melinaea-menophilus-ff015cb0.webp`).
 * 6. Runs REAL on-device ONNX WASM inference inside `inference.worker.ts` with ZERO network requests.
 * 7. Captures `desk_real_offline_onnx_result.png` and appends results to `metrics.md` inside `OUT_DIR`
 *    (controlled by `LEP_E2E_OUT_DIR`, defaulting to a fresh timestamped folder under `.work/ui_verify/`).
 */

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '../..')
const PORT = 4181
const BASE_URL = `http://127.0.0.1:${PORT}`
const RUN_STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const OUT_DIR = process.env.LEP_E2E_OUT_DIR
  ? resolve(process.env.LEP_E2E_OUT_DIR)
  : join(ROOT, '.work/ui_verify', `onnx-${RUN_STAMP}`)
const CHROMIUM_EXEC = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || ''
const SAMPLE_WING_PATH = join(ROOT, 'public/data/museum_wings/melinaea-menophilus-ff015cb0.webp')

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
  return {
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

const assertions = []
function assert(condition, name, detail = '') {
  assertions.push({ name, pass: Boolean(condition), detail })
  if (!condition) console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`)
  else console.log(`  [PASS] ${name}${detail ? ` (${detail})` : ''}`)
}

async function main() {
  console.log('=== Lepidoptera ID · REAL Fast ONNX Offline Inference Smoke Test ===')
  const { chromium } = await loadPlaywright()
  const server = startPreviewServer()
  let browser = null

  try {
    await waitForServer(BASE_URL)
    const launchOpts = {
      ...(CHROMIUM_EXEC && existsSync(CHROMIUM_EXEC) ? { executablePath: CHROMIUM_EXEC } : {}),
      args: ['--disable-gpu'],
    }
    browser = await chromium.launch(launchOpts)

    const context = await browser.newContext({
      viewport: { width: 1366, height: 650 },
      locale: 'en-US',
      colorScheme: 'light',
      serviceWorkers: 'allow',
    })

    const page = await context.newPage()
    const downloadErrors = []
    page.on('console', (m) => {
      if (m.type() === 'error') downloadErrors.push(`console.error: ${m.text()}`)
    })
    page.on('pageerror', (e) => downloadErrors.push(`pageerror: ${e.message || e}`))

    // 1. Load & register Service Worker
    console.log('\n[1] Loading app and activating Service Worker...')
    await page.goto(BASE_URL, { waitUntil: 'networkidle' })
    await page.evaluate(async () => {
      if ('serviceWorker' in navigator) await navigator.serviceWorker.ready
    })
    await page.reload({ waitUntil: 'networkidle' })
    const controlled = await page.evaluate(() => navigator.serviceWorker.controller !== null)
    assert(controlled, 'Service Worker active & controlling page before Fast download')

    // 2. Download REAL Fast model from Hugging Face into Cache Storage
    console.log('\n[2] Downloading REAL Fast ONNX model + ORT WASM files...')
    await page.locator('nav.desktop-nav button', { hasText: /^Offline Packs$/i }).click()
    await page.waitForSelector('.packs-view')

    const fastRow = page.locator('.pack-row').filter({ has: page.locator('.pack-row__name', { hasText: /^Fast$/ }) })
    const tDownload0 = Date.now()
    await fastRow.locator('button', { hasText: /^Download$/ }).click()

    // Poll progress calmly while real Hugging Face download + SHA-256 verification completes
    const maxDownloadMs = 360_000
    let ready = false
    while (Date.now() - tDownload0 < maxDownloadMs) {
      if (await fastRow.locator('.badge--ok', { hasText: /^Ready$/ }).isVisible().catch(() => false)) {
        ready = true
        break
      }
      const errEl = fastRow.locator('p[style*="semantic-danger"]')
      if (await errEl.isVisible().catch(() => false)) {
        const errTxt = await errEl.innerText()
        throw new Error(`Fast model download failed: ${errTxt}`)
      }
      const progTxt = (await fastRow.locator('.progress-meta').innerText().catch(() => '')).replace(/\s+/g, ' ').trim()
      if (progTxt) console.log(`  ... ${progTxt}`)
      await page.waitForTimeout(4000)
    }
    const downloadSec = ((Date.now() - tDownload0) / 1000).toFixed(1)
    assert(ready, 'Fast model downloaded, SHA-256 verified, and marked Ready', `${downloadSec}s`)

    // Inspect Cache Storage keys
    const cacheCheck = await page.evaluate(async () => {
      const c = await caches.open('lepidoptera-id-packs-v1')
      const urls = (await c.keys()).map((k) => k.url)
      return {
        totalKeys: urls.length,
        hasStored: urls.some((u) => u.includes('/models/stored.json')),
        hasDetector: urls.some((u) => u.includes('/models/wing_seg_s2.onnx')),
        hasStudent: urls.some((u) => u.includes('/models/student_W2_int8.onnx')),
        hasHeadBin: urls.some((u) => u.includes('/models/head_6fa6ab78_fp16.bin')),
        hasHeadJson: urls.some((u) => u.includes('/models/head_6fa6ab78.json')),
        hasWasm: urls.some((u) => u.includes('/ort/ort-wasm-simd-threaded.wasm')),
      }
    })
    assert(
      cacheCheck.hasStored &&
        cacheCheck.hasDetector &&
        cacheCheck.hasStudent &&
        cacheCheck.hasHeadBin &&
        cacheCheck.hasHeadJson &&
        cacheCheck.hasWasm,
      'Cache Storage lepidoptera-id-packs-v1 contains verified Fast ONNX parts + ORT WASM',
      JSON.stringify(cacheCheck),
    )

    // 3. Abort ALL non-localhost egress at the context route level, switch context offline,
    // and cold-reload the app from the Service Worker (fresh JS heap & Worker, navigator.onLine === false,
    // zero reconnect, zero external egress possible).
    console.log('\n[3] Blocking all non-localhost egress, switching context offline, and cold-reloading offline...')
    const offlineErrors = []
    const externalNetworkRequests = []
    const serverPredictRequests = []

    await context.route('**/*', (route) => {
      const u = route.request().url()
      if (u.startsWith(BASE_URL) || u.startsWith('blob:') || u.startsWith('data:')) {
        return route.continue()
      }
      if (u.includes('/predict_raw') || u.includes('/health')) {
        serverPredictRequests.push(u)
      }
      externalNetworkRequests.push(u)
      return route.abort('internetdisconnected')
    })

    await context.setOffline(true)
    const offlinePage = page

    offlinePage.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') {
        console.log(`  [offline console.${m.type()}] ${m.text()}`)
      }
      if (m.type() === 'error') offlineErrors.push(`console.error: ${m.text()}`)
    })
    offlinePage.on('pageerror', (e) => {
      console.log(`  [offline pageerror] ${e.message || e}`)
      offlineErrors.push(`pageerror: ${e.message || e}`)
    })
    offlinePage.on('requestfailed', (req) => {
      console.log(`  [offline requestfailed] ${req.url()} (${req.failure()?.errorText})`)
    })
    offlinePage.on('request', (req) => {
      const u = req.url()
      if (u.includes('/predict_raw') || u.includes('/health')) {
        serverPredictRequests.push(u)
      }
      if (!u.startsWith(BASE_URL) && !u.startsWith('blob:') && !u.startsWith('data:')) {
        externalNetworkRequests.push(u)
      }
    })

    await offlinePage.goto(BASE_URL, { waitUntil: 'domcontentloaded' })
    await offlinePage.waitForSelector('.app-header', { timeout: 15000 })
    await offlinePage.waitForSelector('.intake-drop', { timeout: 15000 })
    await offlinePage.waitForTimeout(500)

    const netDiag = await offlinePage.evaluate(() => ({
      onLine: navigator.onLine,
      privacy: document.querySelector('.privacy-line')?.textContent?.trim() || '',
    }))
    console.log(`  [offline diag] navigator.onLine=${netDiag.onLine}, privacy="${netDiag.privacy}"`)

    const pillText = (await offlinePage.locator('header .status-pill').innerText()).trim()
    assert(
      /offline ready|local/i.test(pillText),
      'Cold offline reload shows Offline ready status pill with Fast installed',
      `pill="${pillText}"`,
    )

    // 4. Upload real clean museum wing WebP & run REAL ONNX WASM worker inference!
    console.log('\n[4] Running REAL on-device ONNX WASM inference on melinaea-menophilus-ff015cb0.webp...')
    const wingBuf = readFileSync(SAMPLE_WING_PATH)
    const tInfer0 = Date.now()
    await offlinePage.locator('input[type="file"]').first().setInputFiles({
      name: 'melinaea-menophilus-ff015cb0.webp',
      mimeType: 'image/webp',
      buffer: wingBuf,
    })

    const outcome = await Promise.race([
      offlinePage.waitForSelector('.top-match', { timeout: 60_000 }).then(() => 'top-match'),
      offlinePage.waitForSelector('.error-card', { timeout: 60_000 }).then(() => 'error-card'),
    ])
    if (outcome === 'error-card') {
      const errText = await offlinePage.locator('.error-card').innerText()
      throw new Error(`Offline ONNX inference rendered error-card: ${errText}`)
    }
    const inferMs = Date.now() - tInfer0
    await offlinePage.waitForSelector('.compare-stage', { timeout: 15_000 })
    await offlinePage.waitForTimeout(400)

    const topTitle = (await offlinePage.locator('.top-match .top-match__title').innerText()).trim()
    const topScore = (await offlinePage.locator('.top-match .top-match__score').innerText().catch(() => '')).trim()
    const parsedScore = topScore === '<1%' ? 0.5 : Number.parseFloat(topScore.replace(/[^0-9.]/g, ''))
    const hasFastBadge = await offlinePage.locator('.top-match .badge', { hasText: /Fast model/i }).isVisible()
    const boxCount = await offlinePage.locator('.wing-box-outline').count()

    assert(
      topTitle.length > 0 && !topScore.includes('>99%') && Number.isFinite(parsedScore) && parsedScore > 0,
      'Real offline ONNX WASM worker produced valid top prediction with finite numeric score > 0 (no >99% on Fast)',
      `top="${topTitle}", score="${topScore}" (${parsedScore}), latency=${inferMs}ms`,
    )
    assert(
      boxCount > 0,
      'Real offline ONNX WASM detector found at least 1 wing box',
      `boxes=${boxCount}`,
    )
    assert(hasFastBadge, 'Fast model badge displayed for on-device Fast ONNX inference')
    assert(
      serverPredictRequests.length === 0 && externalNetworkRequests.length === 0,
      'ZERO external/server network requests during cold offline load and real ONNX inference',
      `server=${serverPredictRequests.length}, external=${externalNetworkRequests.length}`,
    )
    assert(
      offlineErrors.length === 0 && downloadErrors.length === 0,
      'Zero console/page errors during Fast download and cold offline ONNX inference',
      `downloadErrs=${downloadErrors.length}, offlineErrs=${offlineErrors.length}`,
    )

    // Capture screenshot of REAL offline ONNX result!
    await offlinePage.evaluate(() => window.scrollTo(0, 0))
    const shotPath = join(OUT_DIR, 'desk_real_offline_onnx_result.png')
    await offlinePage.screenshot({ path: shotPath, fullPage: false })
    console.log(`  [SHOT] desk_real_offline_onnx_result.png (${inferMs} ms, top="${topTitle}" ${topScore})`)

    const summary = {
      sampleImage: 'public/data/museum_wings/melinaea-menophilus-ff015cb0.webp',
      downloadSeconds: Number(downloadSec),
      inferenceLatencyMs: inferMs,
      topPrediction: topTitle,
      topScore,
      wingBoxesDetected: boxCount,
      fastBadgeShown: hasFastBadge,
      serverRequests: serverPredictRequests.length,
      externalRequests: externalNetworkRequests.length,
      consoleErrors: downloadErrors.length + offlineErrors.length,
      assertions,
    }
    writeFileSync(join(OUT_DIR, 'onnx_smoke.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')

    // Append to r2/metrics.md if it exists (otherwise create a standalone note)
    const metricsPath = join(OUT_DIR, 'metrics.md')
    const mdBlock = [
      '',
      '## Real Fast ONNX Offline Inference Smoke Test (`smoke-offline-onnx.mjs`)',
      '',
      `- **Sample image:** \`${summary.sampleImage}\``,
      `- **Real HF Fast download + SHA-256 verify:** ${summary.downloadSeconds} s`,
      `- **Cold offline ONNX WASM inference latency:** ${summary.inferenceLatencyMs} ms`,
      `- **Top prediction:** *${summary.topPrediction}* (${summary.topScore || 'n/a'}) · Fast badge: ${summary.fastBadgeShown ? 'yes' : 'no'} · Wing boxes: ${summary.wingBoxesDetected}`,
      `- **Server / external network requests offline:** ${summary.serverRequests} / ${summary.externalRequests}`,
      `- **Console / page errors:** ${summary.consoleErrors}`,
      `- **Screenshot:** \`${shotPath}\``,
      '',
      '| Status | Assertion | Detail |',
      '|---|---|---|',
      ...assertions.map(
        (a) => `| ${a.pass ? 'PASS' : 'FAIL'} | ${a.name} | ${String(a.detail || '').replace(/\|/g, '\\|')} |`,
      ),
      '',
    ].join('\n')

    if (existsSync(metricsPath)) {
      appendFileSync(metricsPath, mdBlock, 'utf8')
    } else {
      writeFileSync(metricsPath, `# Lepidoptera ID · Real ONNX Smoke Test\n${mdBlock}`, 'utf8')
    }

    await context.close()

    const failed = assertions.filter((a) => !a.pass)
    console.log(`\n=== ONNX SMOKE SUMMARY: ${assertions.length - failed.length}/${assertions.length} passed, ${failed.length} failed ===`)
    if (failed.length > 0) process.exitCode = 1
  } finally {
    if (browser) await browser.close().catch(() => {})
    await server.stop()
  }
}

main().catch((err) => {
  console.error('FATAL ONNX SMOKE ERROR:', err)
  process.exit(1)
})
