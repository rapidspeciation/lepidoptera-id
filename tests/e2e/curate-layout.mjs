#!/usr/bin/env node
/**
 * Curate Workbench in a real browser: what must fit on a laptop and on a phone, and what must stay open for review.
 * Needs a preview server. CURATE_URL is its address, LEP_E2E_OUT_DIR the folder for the pictures, PLAYWRIGHT_PATH the
 * Playwright module when it is not installed here, SHOT_TAG a prefix for the file names.
 */
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const { chromium } = await import(process.env.PLAYWRIGHT_PATH ? pathToFileURL(resolve(process.env.PLAYWRIGHT_PATH)).href : 'playwright')
const BASE = process.env.CURATE_URL || 'http://127.0.0.1:4177'
const OUT = resolve(process.env.LEP_E2E_OUT_DIR || '.work/curate_layout')
const TAG = process.env.SHOT_TAG || ''
mkdirSync(OUT, { recursive: true })
let failed = 0
const errors = []
const check = (name, pass, info = '') => { if (!pass) failed++; console.log(pass ? 'ok  ' : 'FAIL', name, info) }
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, args: ['--disable-gpu'] })

async function demo(locale, theme, width, height) {
  const phone = width < 700
  const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: phone, isMobile: phone, serviceWorkers: 'block' })
  await ctx.addInitScript(([l, t]) => { localStorage.setItem('lep-id:locale', l); localStorage.setItem('lep-id:theme', t) }, [locale, theme])
  const page = await ctx.newPage()
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(`${BASE}/#curate`)
  await page.locator('.start__demo').click()
  await page.locator('.spec-card').nth(5).waitFor()
  await page.waitForTimeout(500)
  await page.waitForFunction(() => !document.querySelector('.curate__run'), null, { timeout: 120_000 })
  // The store of the open session, found through the component tree, so that readings can be put in without the models.
  await page.evaluate(() => {
    const seen = new Set()
    const find = (v) => {
      if (!v || typeof v !== 'object' || seen.has(v)) return null
      seen.add(v)
      if (v.component?.props?.store?.byId) return v.component.props.store
      for (const next of [v.component?.subTree, v.suspense?.activeBranch, ...(Array.isArray(v.children) ? v.children : [])]) { const hit = find(next); if (hit) return hit }
      return null
    }
    window.__store = find([...document.querySelectorAll('body, body *')].find((e) => e._vnode)._vnode)
  })
  return page
}
/** A label with every field, as the envelope reader gives it. */
const label = (page, id, over = {}) => page.evaluate(([id, over]) => {
  const r = window.__store.byId.value.get(id)
  const f = (value, y) => ({ value, confidence: 0.93, box: [0.62, y, 0.95, y + 0.05] })
  r.ocr = {
    pack: 'envelope', turn: 0, turnSure: true,
    lines: ['QCAZ-I 204518', 'Mechanitis polymnia', 'Estación Científica Yasuní, Orellana', '14 mar 2019'].map((text, i) => ({ text, confidence: 0.93, box: f('', 0.06 + i * 0.07).box })),
    catalogNumber: f('QCAZ-I 204518', 0.06), scientificName: f('Mechanitis polymnia', 0.13), locality: f('Estación Científica Yasuní, Orellana', 0.2), date: f('2019-03-14', 0.27), sex: f('female', 0.34), ...over,
  }
  window.__store.undoDecision(id)
}, [id, over])
const open = async (page, id) => {
  await page.evaluate((id) => document.querySelector(`.spec-card[data-id="${id}"] .spec-card__open`).click(), id)
  await page.waitForFunction(() => document.querySelector('.stage__img')?.naturalWidth > 500)
  await page.waitForTimeout(500)
}
const shot = (page, name) => page.screenshot({ path: join(OUT, `${TAG}${name}.png`) })
/** Elements that a person would not see whole: outside the window or cut by the panel. */
const hidden = (page, selector) => page.evaluate((selector) => [...document.querySelectorAll(selector)].filter((e) => {
  const r = e.getBoundingClientRect()
  const p = e.closest('.insp__panel')?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight, left: 0, right: innerWidth }
  return r.width < 1 || r.top < Math.max(0, p.top) - 1 || r.bottom > Math.min(innerHeight, p.bottom) + 1 || r.left < -1 || r.right > innerWidth + 1
}).map((e) => `${e.className || e.tagName} ${Math.round(e.getBoundingClientRect().bottom)}`), selector)

const PARTS = ['.insp__verdict', '.insp__row', '.label', '.label__field', '.fact-box', '.fact-box__row', '.insp__facts > div', '.insp__thumb'].map((s) => `.insp ${s}`).join()
const LAPTOPS = [[1366, 768], [1440, 900]]
const PHONES = [[390, 844], [360, 800]]
async function resize(page, [width, height]) {
  await page.setViewportSize({ width, height })
  await page.waitForTimeout(300)
}
async function fits(page, at) {
  const size = await page.evaluate(() => { const p = document.querySelector('.insp__panel'); return [p.scrollHeight, p.clientHeight] })
  check(`${at}: the panel needs no scrolling`, size[0] <= size[1], size.join('/'))
  const out = await hidden(page, PARTS)
  check(`${at}: every box, field and the other side are in view`, !out.length && (await page.locator('.insp__thumb').count()) > 0, out.join(' | '))
}
async function laptop(locale, theme) {
  const page = await demo(locale, theme, ...LAPTOPS[0])
  for (const [id, what] of [['DEMO-002_D.jpg', 'paired'], ['DEMO-001_D.jpg', 'label']]) {
    if (what === 'label') {
      await page.keyboard.press('Escape')
      await page.evaluate((id) => { const r = window.__store.byId.value.get(id); r.recorded = { ...r.recorded, scientificName: '', catalogNumber: '' } }, id)
      await label(page, id)
    }
    await open(page, id)
    for (const size of LAPTOPS) {
      await resize(page, size)
      const at = `${size.join('x')} ${locale} ${theme} ${what}`
      await fits(page, at)
      if (what === 'label') { const box = await page.locator('.label__crop').boundingBox(); check(`${at}: the label picture stays low`, box?.height <= 104, String(box?.height)) }
      await shot(page, `${size[0]}_${locale}_${theme}_${what}`)
    }
  }
  await page.context().close()
}
async function phone(locale, theme) {
  const page = await demo(locale, theme, ...PHONES[0])
  await open(page, 'DEMO-002_D.jpg')
  for (const size of PHONES) {
    await resize(page, size)
    const [width, height] = size
    const at = `${width}x${height} ${locale} ${theme}`
    await shot(page, `${width}_${locale}_${theme}_phone`)
    const m = await page.evaluate(() => {
      const all = [...document.querySelectorAll('.stage__tools button')].map((b) => { const r = b.getBoundingClientRect(); return { l: r.left, r: r.right, t: Math.round(r.top), b: r.bottom, w: r.width, h: r.height, cut: b.scrollWidth > b.clientWidth + 1 } })
      const wide = (s) => { const e = document.querySelector(s); return e.scrollWidth - e.clientWidth }
      const edge = document.querySelector('.insp__panel').getBoundingClientRect().right
      return {
        all, over: Math.max(document.documentElement.scrollWidth - innerWidth, wide('.insp'), wide('.stage__tools'), wide('.insp__panel')),
        by: [...document.querySelectorAll('.insp__panel *')].filter((e) => e.getBoundingClientRect().right > edge).map((e) => e.className || e.tagName).slice(0, 4),
      }
    })
    check(`${at}: six switches and three zoom buttons`, m.all.length === 9 && (await page.locator('[data-layer-switch]').count()) === 6, String(m.all.length))
    check(`${at}: all inside the window, none cut`, m.all.every((b) => b.l >= 0 && b.r <= width && b.b <= height && !b.cut))
    check(`${at}: at most two rows of 44 px targets`, new Set(m.all.map((b) => b.t)).size <= 2 && m.all.every((b) => b.w >= 44 && b.h >= 44), JSON.stringify([...new Set(m.all.map((b) => b.t))]))
    check(`${at}: nothing scrolls sideways`, m.over <= 0, `${m.over} ${m.by}`)
  }
  await page.context().close()
}
async function decisions(locale, theme) {
  const page = await demo(locale, theme, 1366, 768)
  const state = (id) => page.evaluate((id) => { const r = window.__store.byId.value.get(id); return { ...r.review } }, id)
  // Only the label names the species.
  await page.evaluate(() => { const r = window.__store.byId.value.get('DEMO-004_D.jpg'); r.recorded = { ...r.recorded, scientificName: '' } })
  await label(page, 'DEMO-004_D.jpg', { sex: null })
  await open(page, 'DEMO-004_D.jpg')
  await page.keyboard.press('k')
  const kept = await state('DEMO-004_D.jpg')
  check(`${locale}: K keeps a name that only the label has`, kept.status === 'kept_label' && kept.taxon === 'Mechanitis polymnia', JSON.stringify(kept))
  await page.keyboard.press('Escape')
  // A name the model does not know, in the genus it sees.
  await page.evaluate(() => { const s = window.__store; const r = s.byId.value.get('DEMO-001_D.jpg'); r.recorded = { ...r.recorded, scientificName: `${r.ai.species.split(' ')[0]} incognita` }; s.undoDecision(r.id) })
  await open(page, 'DEMO-001_D.jpg')
  check(`${locale}: an unknown recorded name is neither agreement nor conflict`, await page.evaluate(() => Boolean(document.querySelector('.insp__verdict-line.is-neutral')) && !document.querySelector('.insp__verdict').matches('.card--ok, .card--danger')), (await page.locator('.insp__verdict-line').textContent()).trim())
  await shot(page, `1366_${locale}_${theme}_neutral`)
  await page.keyboard.press('Escape')
  // The sexes differ, and the species is already decided.
  await label(page, 'DEMO-002_D.jpg', { scientificName: null, sex: { value: 'male', confidence: 0.9, box: null } })
  await page.evaluate(() => { const s = window.__store; const r = s.byId.value.get('DEMO-002_D.jpg'); r.recorded = { ...r.recorded, sex: 'female' }; s.undoDecision(r.id); s.acceptAi(r.id) })
  // The label of another photo names another species.
  await page.evaluate(() => { const r = window.__store.byId.value.get('DEMO-006_D.jpg'); r.recorded = { ...r.recorded, scientificName: '' } })
  await label(page, 'DEMO-006_D.jpg', { sex: null, scientificName: { value: 'Danaus plexippus', confidence: 0.9, box: null } })
  await page.evaluate(() => { window.__store.filter.value = 'review'; window.scrollTo(0, 0) })
  await page.waitForTimeout(400)
  const card = (id) => page.evaluate((id) => { const e = document.querySelector(`.spec-card[data-id="${id}"]`); return e && [e.className.includes('card--danger'), e.querySelector('.spec-card__why')?.textContent.trim()] }, id)
  for (const id of ['DEMO-002_D.jpg', 'DEMO-003_D.jpg', 'DEMO-006_D.jpg']) { const x = await card(id); check(`${locale}: ${id} waits in Needs Review and says why`, Boolean(x?.[0] && x[1]), String(x?.[1])) }
  await shot(page, `1366_${locale}_${theme}_needs_review`)
  await open(page, 'DEMO-002_D.jpg')
  await shot(page, `1366_${locale}_${theme}_sex_mismatch`)
  for (const size of LAPTOPS) { await resize(page, size); await fits(page, `${size.join('x')} ${locale} ${theme} sex conflict, name accepted`) }
  await resize(page, LAPTOPS[0])
  await page.locator('.fact-box .insp__small').first().click()
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  check(`${locale}: dismissed, it leaves Needs Review`, (await card('DEMO-002_D.jpg')) === null, JSON.stringify(await state('DEMO-002_D.jpg')))
  await page.context().close()
}

const LOOKS = [['en', 'light'], ['es', 'dark']]
const jobs = LOOKS.flatMap((look) => [() => laptop(...look), ...(process.env.LAYOUT_ONLY ? [] : [() => decisions(...look)]), () => phone(...look)])
const work = async () => { for (let job; (job = jobs.shift());) await job().catch((e) => check('ran to the end', false, String(e).slice(0, 400))) }
await Promise.all([work(), work(), work()])
check('no page errors', !errors.length, errors.join(' | '))
await browser.close()
console.log(failed ? `${failed} failed` : 'all passed')
process.exit(failed ? 1 : 0)
