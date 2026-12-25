// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createApp, h, nextTick, reactive, ref, type App, type Component } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../src/i18n'
import type { GuideLocale, NativeGuideDoc } from '../../src/lib/confirmar/nativeGuides'
import type { IdentifyResult } from '../../src/lib/inference/types'
import type { ReferencePhoto, ReferenceResult } from '../../src/lib/media/refPhotos'

const publicFile = (rel: string) => resolve(__dirname, '../../public', rel)

let wide = true
let app: App | null = null
const flush = async () => {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()
  }
}

beforeEach(() => {
  wide = true
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width: 1000px') ? wide : false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  vi.stubGlobal('scrollTo', vi.fn())
  Element.prototype.scrollIntoView = vi.fn()
  if (!globalThis.CSS?.escape) vi.stubGlobal('CSS', { escape: (s: string) => s.replace(/["\\]/g, '\\$&') })
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const rel = String(input).replace(/^.*?(data|confirmar)\//, '$1/').split('?')[0]
    try {
      return new Response(readFileSync(publicFile(rel)))
    } catch {
      return new Response('', { status: 404 })
    }
  })
})

afterEach(() => {
  app?.unmount()
  app = null
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function mount(component: Component, props: Record<string, unknown> = {}) {
  const host = document.createElement('div')
  document.body.append(host)
  app = createApp({ render: () => h(component, props) })
  const errors: unknown[] = []
  app.config.errorHandler = (e) => errors.push(e)
  app.mount(host)
  return { host, errors }
}

const photo = (id: string, over: Partial<ReferencePhoto> = {}): ReferencePhoto => ({
  id,
  url: `https://photos.example/${id}-large.jpg`,
  thumb: `https://photos.example/${id}-small.jpg`,
  taxon: 'Mechanitis polymnia',
  level: 'species',
  source: 'inat',
  credit: `(c) Person ${id}, some rights reserved (CC BY)`,
  license: 'CC-BY',
  licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
  sourceUrl: `https://www.inaturalist.org/observations/${id}`,
  country: 'EC',
  ...over,
})
const result = (photos: ReferencePhoto[]): ReferenceResult => ({
  photos,
  source: photos[0]?.source ?? 'none',
  level: 'species',
  countryFilter: null,
  placeFallback: false,
  preferredSubspecies: null,
})

describe('All Taxa view', () => {
  async function open(query = 'Mechanitis polymnia') {
    const state = await import('../../src/lib/appState')
    state.guidesSubTab.value = 'all-taxa'
    state.isOnline.value = true
    const field = vi.spyOn(state.refClient, 'fieldReferences').mockResolvedValue(result([photo('f1'), photo('f2')]))
    const museum = vi.spyOn(state.refClient, 'museumReferences').mockResolvedValue(result([]))
    const links = vi.spyOn(state.refClient, 'externalLinksFor').mockRejectedValue(new Error('links down'))
    const { default: view } = await import('../../src/components/guides/GuidesBrowserView.vue')
    const { host, errors } = mount(view)
    await flush()
    const input = host.querySelector<HTMLInputElement>('.filter-bar--taxa input')!
    const search = async (text: string) => {
      input.value = text
      input.dispatchEvent(new Event('input'))
      await flush()
    }
    await search(query)
    const row = (name: string) => host.querySelector<HTMLButtonElement>(`.taxa-row[data-taxon="${name}"]`)!
    return { host, errors, field, museum, links, search, row }
  }

  it('shows names, classification, photos and plates, even when the link lookup fails', async () => {
    const { host, errors, row } = await open()
    expect(host.querySelector('.taxa-detail')).toBeNull()
    row('Mechanitis polymnia proceriformis').click()
    await flush()
    const detail = host.querySelector('.taxa-detail')!
    expect(document.activeElement).toBe(detail.querySelector('h2'))
    expect(detail.querySelector('.taxon-head__lineage')!.textContent).toMatch(/Danainae.*Ithomiini/)
    expect(detail.querySelector('.taxon-head')!.textContent).toContain('Photo locations: Ecuador')
    expect([...detail.querySelectorAll('.taxon-head__links a')].map((a) => a.textContent!.trim())).toEqual([
      'iNaturalist',
      'GBIF',
      'Wikipedia',
    ])
    expect(detail.querySelectorAll('.ref-figure')).toHaveLength(1)
    expect(detail.querySelector('.ref-grid--single')).not.toBeNull()
    expect(detail.textContent).toContain('No museum photos available.')
    // The photo is of the species, so the caption names it, with the whole credit outside the zoom button.
    const caption = detail.querySelector('figcaption')!
    expect(caption.closest('button')).toBeNull()
    expect(caption.textContent).toMatch(/Mechanitis polymnia.*Person f1, some rights reserved.*CC-BY.*Source/s)
    expect(detail.querySelectorAll('.match-card').length).toBeGreaterThan(1)
    expect(errors).toEqual([])
  })

  it('steps through photos and falls back to the thumbnail, then to a message', async () => {
    const { host, row } = await open()
    row('Mechanitis polymnia chimborazona').click()
    await flush()
    const img = () => host.querySelector<HTMLImageElement>('.ref-figure img')
    expect(img()!.src).toContain('f1-large')
    host.querySelectorAll<HTMLButtonElement>('.ref-figure__arrows button')[1].click()
    await flush()
    expect(img()!.src).toContain('f2-large')
    img()!.dispatchEvent(new Event('error'))
    await flush()
    expect(img()!.src).toContain('f2-small')
    img()!.dispatchEvent(new Event('error'))
    await flush()
    expect(img()).toBeNull()
    expect(host.querySelector('.ref-figure')!.textContent).toContain('Photo unavailable right now.')
  })

  it('ignores photos that arrive for a taxon that is no longer selected', async () => {
    const { host, field, row } = await open()
    let late: (r: ReferenceResult) => void = () => {}
    field.mockReturnValueOnce(new Promise((res) => { late = res }))
    row('Mechanitis polymnia chimborazona').click()
    await flush()
    expect(host.querySelector('.taxa-detail h2')!.textContent).toContain('chimborazona')
    row('Mechanitis polymnia proceriformis').click()
    await flush()
    late(result([photo('stale')]))
    await flush()
    expect(host.querySelector<HTMLImageElement>('.ref-figure img')!.src).toContain('f1-large')
  })

  it('replaces the list on small screens and returns to the same row, query and scroll', async () => {
    wide = false
    const { host, row } = await open()
    const list = host.querySelector<HTMLElement>('.taxa-list')!
    vi.stubGlobal('scrollY', 480)
    row('Mechanitis polymnia proceriformis').click()
    await flush()
    expect(list.style.display).toBe('none')
    host.querySelector<HTMLButtonElement>('.taxa-back')!.click()
    await flush()
    expect(host.querySelector('.taxa-detail')).toBeNull()
    expect(list.style.display).toBe('')
    expect(window.scrollTo).toHaveBeenCalledWith({ top: 480 })
    expect(document.activeElement).toBe(row('Mechanitis polymnia proceriformis'))
    expect(host.querySelector<HTMLInputElement>('.filter-bar--taxa input')!.value).toBe('Mechanitis polymnia')
  })

  it('closes the details when the search changes, and offers packs when no photo exists', async () => {
    const { host, field, search, row } = await open()
    field.mockResolvedValue(result([]))
    row('Mechanitis polymnia chimborazona').click()
    await flush()
    expect(host.querySelector('.no-photos button')).not.toBeNull()
    expect(host.querySelector('.ref-figure')).toBeNull()
    await search('Morpho helenor')
    expect(host.querySelector('.taxa-detail')).toBeNull()
  })
})

describe('Compare view', () => {
  const identified = {
    species: [['Mechanitis polymnia', 0.9, 0]],
    genus: [['Mechanitis', 0.95, 0]],
    boxes: [],
    wingBox: null,
    subspeciesHint: null,
  } as unknown as IdentifyResult

  async function open(width: number, height: number) {
    vi.stubGlobal('innerWidth', width)
    vi.stubGlobal('innerHeight', height)
    const state = await import('../../src/lib/appState')
    state.isOnline.value = true
    vi.spyOn(state.refClient, 'fieldReferences').mockResolvedValue(result([photo('f1'), photo('f2')]))
    vi.spyOn(state.refClient, 'externalLinksFor').mockResolvedValue([])
    const { default: view } = await import('../../src/components/identify/CompareStage.vue')
    const props = reactive({
      photoUrl: 'blob:x',
      photoFilename: 'x.jpg',
      result: identified,
      selectedTaxon: 'Mechanitis polymnia',
      scope: 'whole',
      location: null,
    })
    const mounted = mount(view, props)
    await flush()
    return mounted
  }

  it('moves the credit into a dialog on short phones and returns focus on close', async () => {
    const { host, errors } = await open(360, 660)
    expect(host.querySelector('.compare-meta')).toBeNull()
    const info = host.querySelector<HTMLButtonElement>('[aria-label="Photo credit"]')!
    info.focus()
    info.click()
    await flush()
    const sheet = document.querySelector('[role="dialog"][aria-label="Photo credit"]')!
    expect(sheet.textContent).toMatch(/Person f1, some rights reserved/)
    expect([...sheet.querySelectorAll('a')].map((a) => a.textContent!.trim())).toEqual(['CC-BY', 'View source'])
    sheet.querySelector<HTMLButtonElement>('.icon-btn')!.click()
    await vi.waitFor(() => expect(document.activeElement).toBe(info))
    expect(errors).toEqual([])
  })

  it('keeps the credit line in view on taller phones and on laptops', async () => {
    const phone = await open(390, 844)
    expect(phone.host.querySelector('.mobile-credit-line')!.textContent).toContain('Person f1')
    expect(phone.host.querySelector('[aria-label="Photo credit"]')).toBeNull()
    app!.unmount()
    const laptop = await open(1366, 768)
    expect(laptop.host.querySelector('.compare-credit')!.textContent).toContain('Person f1')
    expect([...phone.errors, ...laptop.errors]).toEqual([])
  })
})

describe('Native Confirmar guide', () => {
  const doc = JSON.parse(readFileSync(publicFile('confirmar/confirmar_native_guides.json'), 'utf8')) as NativeGuideDoc
  const squash = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim()

  beforeEach(() => setLocale('en'))
  afterEach(async () => {
    setLocale('en')
    const { isOnline, closeLightbox } = await import('../../src/lib/appState')
    isOnline.value = true
    closeLightbox()
  })

  /** Everything a reader needs from the guide, apart from the pictures and the labels drawn on them. */
  function writtenText(cardId: string, locale: GuideLocale): string[] {
    const guide = doc.guides[cardId]
    const meta = guide[locale]
    return [
      guide.taxonA, guide.taxonB, meta.region, meta.footer,
      ...[meta.fieldNote, meta.fieldTip].flatMap((n) => (n ? [n.title, n.body] : [])),
      ...guide.steps.flatMap((step) => {
        const { title, caution, captionA, captionB } = step[locale]
        return [title, caution ?? '', ...[captionA, captionB].map((c) => c.map((s) => s.text).join(''))]
      }),
    ].map(squash).filter(Boolean)
  }

  async function open(cardId: string, online = true) {
    const { isOnline } = await import('../../src/lib/appState')
    isOnline.value = online
    const { default: view } = await import('../../src/components/guides/ConfirmarNativeGuide.vue')
    const onOpenPacks = vi.fn()
    const mounted = mount(view, { cardId, onOpenPacks })
    await flush()
    const expectAllText = (locale: GuideLocale) => {
      const shown = squash(mounted.host.textContent)
      for (const text of writtenText(cardId, locale)) expect(shown).toContain(text)
    }
    return { ...mounted, onOpenPacks, expectAllText }
  }

  it('switches between English and Spanish at once, with no request', async () => {
    const { host, errors, expectAllText } = await open('w6_01')
    const fetched = vi.spyOn(globalThis, 'fetch')
    const article = host.querySelector<HTMLElement>('.native-guide[data-card-id="w6_01"]')!
    const sources = () => [...host.querySelectorAll('img')].map((i) => i.getAttribute('src'))
    const pills = () => [...host.querySelectorAll('.panel-overlay__pill text')].map((p) => p.textContent)
    const labels = (locale: GuideLocale) => doc.guides.w6_01.steps.flatMap((s) => s.panels.flatMap((p) => p.pills.map((l) => l[locale])))
    const before = sources()
    expect(before).toHaveLength(doc.guides.w6_01.steps.flatMap((s) => s.panels).length)
    expectAllText('en')
    expect(pills()).toEqual(labels('en'))

    setLocale('es')
    await nextTick()
    expect(article.lang).toBe('es')
    expectAllText('es')
    expect(pills()).toEqual(labels('es'))
    expect(squash(host.textContent)).not.toContain(doc.guides.w6_01.en.fieldTip!.title)

    setLocale('en')
    await nextTick()
    expectAllText('en')
    await flush()
    // Same article, same pictures: nothing was reloaded.
    expect(host.querySelector('.native-guide')).toBe(article)
    expect(sources()).toEqual(before)
    expect(fetched).not.toHaveBeenCalled()
    expect(errors).toEqual([])
  })

  it('keeps all text offline when no picture is saved, and offers the guides pack', async () => {
    const field = Object.values(doc.guides).find((g) => g.layoutKind === 'field_cc')!.cardId
    for (const cardId of ['w6_01', field]) {
      const { host, errors, expectAllText, onOpenPacks } = await open(cardId, false)
      const count = host.querySelectorAll('.guide-panel__img').length
      host.querySelectorAll('.guide-panel__img').forEach((img) => img.dispatchEvent(new Event('error')))
      await flush()
      expect(host.querySelectorAll('.guide-panel__img')).toHaveLength(0)
      const placeholders = host.querySelectorAll<HTMLElement>('.guide-panel--missing')
      expect(placeholders).toHaveLength(count)
      expect(placeholders[0].textContent).toContain('6.3 MB')
      expectAllText('en')
      setLocale('es')
      await nextTick()
      expect(host.querySelectorAll('.guide-panel--missing')).toHaveLength(count)
      expectAllText('es')
      setLocale('en')
      placeholders[0].querySelector('button')!.click()
      expect(onOpenPacks).toHaveBeenCalledTimes(1)
      expect(errors).toEqual([])
      app!.unmount()
    }
  })

  it('tries the pictures again after reconnecting', async () => {
    const { host } = await open('w6_01', false)
    host.querySelector('.guide-panel__img')!.dispatchEvent(new Event('error'))
    await flush()
    expect(host.querySelectorAll('.guide-panel--missing')).toHaveLength(1)
    const { isOnline } = await import('../../src/lib/appState')
    isOnline.value = true
    await flush()
    expect(host.querySelectorAll('.guide-panel--missing')).toHaveLength(0)
  })

  it('opens any panel enlarged with its labels and photo credit', async () => {
    const { lightboxState } = await import('../../src/lib/appState')
    const { host } = await open('w6_01')
    host.querySelectorAll<HTMLButtonElement>('button.guide-panel')[1].click()
    expect(lightboxState).toMatchObject({ open: true, index: 1 })
    const item = lightboxState.items[1]
    expect(item.guidePanel).toEqual(doc.guides.w6_01.steps[0].panels[1])
    expect(item.credit).toBe(doc.guides.w6_01.en.footer)
  })

  it('switches region and language inside the dialog, and closes', async () => {
    const { default: view } = await import('../../src/components/guides/ConfirmarGuideDialog.vue')
    const props = reactive<Record<string, unknown>>({
      cardId: 'p01_east_napo',
      'onUpdate:cardId': (id: string | null) => { props.cardId = id },
    })
    const { errors } = mount(view, props)
    await flush()
    const dialog = document.querySelector<HTMLElement>('.guide-dialog[role="dialog"]')!
    const shown = () => dialog.querySelector<HTMLElement>('.native-guide')!
    const regions = () => [...dialog.querySelectorAll<HTMLButtonElement>('.region-pill')]
    const siblings = Object.values(doc.guides).filter((g) => g.pairId === 'p01')
    // The switch names the region, so the guide's own badge is left out.
    expect(shown().querySelector('.native-guide__topline')!.textContent).not.toContain('Ecuador')
    expect(squash(dialog.querySelector('.guide-dialog__names--short')!.textContent)).toBe('H. e. lativitta vs. H. m. malleti')
    expect(shown().dataset.cardId).toBe('p01_east_napo')
    expect(regions().map((b) => squash(b.textContent))).toEqual(siblings.map((g) => g.en.region))

    const west = siblings.findIndex((g) => g.cardId === 'p01_west')
    regions()[west].click()
    await flush()
    expect(props.cardId).toBe('p01_west')
    expect(shown().dataset.cardId).toBe('p01_west')
    expect(regions().map((b) => b.getAttribute('aria-pressed'))).toEqual(siblings.map((_, i) => String(i === west)))

    dialog.querySelector<HTMLButtonElement>('.guide-dialog__lang')!.click()
    await flush()
    expect(shown().lang).toBe('es')
    expect(regions().map((b) => squash(b.textContent))).toEqual(siblings.map((g) => g.es.region))

    dialog.querySelector<HTMLButtonElement>('.guide-dialog__head .icon-btn')!.click()
    await flush()
    expect(document.querySelector('.guide-dialog')).toBeNull()
    expect(errors).toEqual([])
  })

  it('credits the photographers, the change and the licenses on a field-photo guide', async () => {
    const { host } = await open('w3b_09')
    const credit = host.querySelector('.native-guide__credit')!
    expect(squash(credit.querySelector('p')!.textContent)).toBe(doc.guides.w3b_09.en.footer)
    expect(squash(credit.querySelector('.native-guide__license')!.textContent))
      .toBe('Cropped & annotated · creativecommons.org/licenses/by/4.0 · creativecommons.org/licenses/by-sa/4.0')
    setLocale('es')
    await nextTick()
    expect(credit.querySelector('.native-guide__license')!.textContent).toContain('Recortadas y anotadas')
    app!.unmount()
    expect((await open('w6_01')).host.querySelector('.native-guide__license')).toBeNull()
  })

  it('shows the whole field note, and keeps each wingspan value in one piece', async () => {
    const { host } = await open('w3b_12')
    expect(squash(host.querySelector('.guide-note--audit')!.textContent)).toMatch(/^Step 1B illustrates .* separate subapical spots\.$/)
    app!.unmount()
    const west = (await open('p01_west')).host
    expect([...west.querySelectorAll('.species-box .wingspan')].map((w) => squash(w.textContent))).toEqual(['Wingspan: 57–63 mm', 'Wingspan: 60–72 mm'])
    expect([...west.querySelectorAll('.species-box .wingspan__value')].map((w) => w.textContent)).toEqual(['57–63 mm', '60–72 mm'])
  })

  it('shows the plate saved by an older version while the new pictures are out of reach', async () => {
    const { packManager, isOnline, lightboxState } = await import('../../src/lib/appState')
    vi.spyOn(packManager.guides, 'isGuideCached').mockResolvedValue(false)
    const find = vi.spyOn(packManager.guides, 'legacyPlateUrl').mockImplementation(async (id, locale) => `http://localhost/confirmar/cards/${locale}/${id}.webp`)
    const { host, errors, expectAllText } = await open('w6_01', false)
    const plate = () => host.querySelector<HTMLImageElement>('.legacy-plate img')
    expect(plate()!.src).toBe('http://localhost/confirmar/cards/en/w6_01.webp')
    expect(host.querySelector('.legacy-plate')!.textContent).toContain('replaces it once you are online')
    expect(host.querySelectorAll('.guide-panel-frame')).toHaveLength(0)
    expectAllText('en')
    host.querySelector<HTMLButtonElement>('.legacy-plate .guide-panel')!.click()
    expect(lightboxState).toMatchObject({ open: true, items: [{ url: plate()!.src }] })

    setLocale('es')
    await flush()
    expect(plate()!.src).toContain('/cards/es/')
    isOnline.value = true
    await flush()
    expect(plate()).toBeNull()
    expect(host.querySelectorAll('.guide-panel__img').length).toBeGreaterThan(0)
    expect(errors).toEqual([])

    // Without an old plate, each picture says that it is missing.
    app!.unmount()
    find.mockResolvedValue(null)
    const other = await open('w6_01', false)
    expect(other.host.querySelector('.legacy-plate')).toBeNull()
    expect(other.host.querySelectorAll('.guide-panel-frame').length).toBeGreaterThan(0)
  })

  it('recovers the dialog title and region switch after the guide list failed to load', async () => {
    const load = vi.spyOn(await import('../../src/lib/confirmar/nativeGuides'), 'loadNativeGuides').mockRejectedValue(new Error('HTTP 503'))
    const { default: view } = await import('../../src/components/guides/ConfirmarGuideDialog.vue')
    mount(view, { cardId: 'p01_east_napo' })
    await flush()
    const title = () => squash(document.querySelector('.guide-dialog__names')?.textContent)
    expect(title()).toBe('')
    expect(document.querySelectorAll('.region-pill')).toHaveLength(0)
    load.mockResolvedValue(doc)
    document.querySelector<HTMLButtonElement>('.native-guide__failed button')!.click()
    await flush()
    expect(title()).toBe('Heliconius erato lativitta vs. Heliconius melpomene malleti')
    expect(document.querySelectorAll('.region-pill').length).toBeGreaterThan(1)
  })
})

describe('Guide PDF actions', () => {
  const pdf = new File(['%PDF-1.4'], 'guide.pdf', { type: 'application/pdf' })
  const prepared = { file: pdf, title: 'A vs. B', text: 'How to tell them apart: A vs. B' }

  beforeEach(() => setLocale('en'))
  afterEach(async () => {
    const { isOnline } = await import('../../src/lib/appState')
    isOnline.value = true
    Reflect.deleteProperty(navigator, 'share')
    Reflect.deleteProperty(navigator, 'canShare')
  })

  function allowSharing(share: () => Promise<void>) {
    const spy = vi.fn(share)
    Object.defineProperty(navigator, 'share', { value: spy, configurable: true })
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true })
    return spy
  }
  async function open(props: Record<string, unknown> = {}) {
    const { default: view } = await import('../../src/components/guides/GuidePdfActions.vue')
    const mounted = mount(view, { cardId: 'w6_01', ...props })
    await flush()
    return mounted
  }

  it('ignores a slow offline answer that arrives after reconnecting', async () => {
    const { isOnline, packManager } = await import('../../src/lib/appState')
    let answer!: (cached: boolean) => void
    vi.spyOn(packManager.guides, 'isGuideCached').mockReturnValue(new Promise((r) => { answer = r }))
    isOnline.value = false
    const { host } = await open()
    isOnline.value = true
    await flush()
    answer(false)
    await flush()
    expect(host.querySelector('.pdf-export-btn')!.getAttribute('aria-disabled')).toBe('false')
    expect(host.querySelector('.pdf-message')).toBeNull()
  })

  it('ignores an offline answer to a click when the connection returned meanwhile', async () => {
    const { isOnline, packManager } = await import('../../src/lib/appState')
    const answers: ((cached: boolean) => void)[] = []
    vi.spyOn(packManager.guides, 'isGuideCached').mockImplementation(() => new Promise((r) => { answers.push(r) }))
    isOnline.value = false
    const { host } = await open()
    const button = host.querySelector<HTMLButtonElement>('.pdf-export-btn')!
    // Tapped before the first look at the saved files has answered, so the click asks for itself.
    button.click()
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    isOnline.value = true
    await flush()
    answers.forEach((answer) => answer(false))
    await flush()
    expect(button.getAttribute('aria-busy')).toBe('false')
    expect(host.querySelector('.pdf-message')).toBeNull()

    // Still offline, the same answer is shown.
    isOnline.value = false
    await flush()
    button.click()
    await vi.waitFor(() => expect(answers).toHaveLength(4))
    answers.forEach((answer) => answer(false))
    await flush()
    expect(host.querySelector('.pdf-message')).not.toBeNull()
  })

  it('offers sharing on cards too, and only where the device can', async () => {
    expect((await open({ onCard: true })).host.querySelector('.pdf-share-btn')).toBeNull()
    app!.unmount()
    allowSharing(async () => {})
    const { host } = await open({ onCard: true, short: true })
    expect([...host.querySelectorAll('.pdf-actions__row button')].map((b) => b.textContent!.trim())).toEqual(['PDF', 'Share'])
    expect(host.querySelector('.pdf-share-btn')!.getAttribute('aria-label')).toBe('Share PDF')
  })

  it('keeps a finished PDF for a second tap when the first one expired', async () => {
    const lib = await import('../../src/lib/confirmar/exportGuidePdf')
    const build = vi.spyOn(lib, 'exportGuidePdf').mockResolvedValue({ ok: true, outcome: 'needs_tap', filename: 'guide.pdf', prepared })
    const outcomes = [new DOMException('', 'AbortError'), new DOMException('', 'NotAllowedError'), null]
    const share = allowSharing(async () => {
      const error = outcomes.shift()
      if (error) throw error
    })
    const { host, errors } = await open()
    host.querySelector<HTMLButtonElement>('.pdf-share-btn')!.click()
    await flush()
    const ready = () => host.querySelector<HTMLButtonElement>('.pdf-ready-btn')
    expect(ready()!.textContent!.trim()).toBe('PDF ready · Share')
    // Closing the sheet, or a tap that expired again, keeps the file.
    for (let i = 0; i < 2; i++) {
      ready()!.click()
      await flush()
      expect(ready()).not.toBeNull()
    }
    ready()!.click()
    await flush()
    expect(ready()).toBeNull()
    expect(share).toHaveBeenCalledTimes(3)
    expect(share).toHaveBeenLastCalledWith({ files: [pdf], title: prepared.title, text: prepared.text })
    expect(build).toHaveBeenCalledTimes(1)
    expect(errors).toEqual([])
  })

  it('reports an expired tap with the file, a closed sheet silently, and downloads when sharing is broken', async () => {
    const { exportGuidePdf } = await import('../../src/lib/confirmar/exportGuidePdf')
    const guide = (JSON.parse(readFileSync(publicFile('confirmar/confirmar_native_guides.json'), 'utf8')) as NativeGuideDoc).guides.w6_01
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])
    const deps = { online: true, isGuideCached: async () => true, render: async () => ({ jpeg, width: 10, height: 10 }) }
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let name = 'NotAllowedError'
    allowSharing(async () => { throw new DOMException('', name) })
    expect(await exportGuidePdf(guide, 'en', 'share', deps)).toMatchObject({
      ok: true, outcome: 'needs_tap', prepared: { file: { name: 'confirmar-heliconius-numata-vs-melinaea-menophilus-en.pdf' } },
    })
    name = 'AbortError'
    expect(await exportGuidePdf(guide, 'en', 'share', deps)).toMatchObject({ ok: true, outcome: 'dismissed' })
    expect(click).not.toHaveBeenCalled()
    name = 'DataError'
    expect(await exportGuidePdf(guide, 'en', 'share', deps)).toMatchObject({ ok: true, outcome: 'downloaded' })
    expect(click).toHaveBeenCalledTimes(1)
  })
})

describe('Confirmar guide cards', () => {
  async function browse() {
    const state = await import('../../src/lib/appState')
    state.guidesSubTab.value = 'confirmar'
    const { default: view } = await import('../../src/components/guides/GuidesBrowserView.vue')
    const mounted = mount(view)
    await flush()
    return { ...mounted, state }
  }

  it('separates the names with real spaces, and puts the tribe in the header and the actions in one row', async () => {
    const { host, errors } = await browse()
    const cards = [...host.querySelectorAll('.guide-card')]
    expect(cards).toHaveLength(91)
    for (const card of cards) expect(card.querySelector('.guide-card__pair')!.textContent!.trim()).toMatch(/^\S.*\S vs\. \S.*\S$/)
    const first = cards.find((c) => c.textContent!.includes('Heliconius erato cyrbia'))!
    expect(first.querySelector('.guide-card__pair')!.textContent!.trim()).toBe('Heliconius erato cyrbia vs. Heliconius melpomene cythera')
    expect(first.querySelector('.guide-card__top')!.textContent).toContain('Heliconiini')
    expect([...first.querySelectorAll('.pdf-actions__row > button')].map((b) => b.textContent!.trim())).toEqual(['Open guide', 'Export PDF'])
    expect(host.querySelector<HTMLImageElement>('.guide-preview__img')!.getAttribute('src')).toMatch(/confirmar\/thumbs\/\w+\.webp\?v=[0-9a-f]{10}$/)
    expect(errors).toEqual([])
  })

  it('writes "1 guide" for a single result', async () => {
    const { host } = await browse()
    const input = host.querySelector<HTMLInputElement>('.filter-bar input')!
    input.value = 'cyrbia'
    input.dispatchEvent(new Event('input'))
    await flush()
    expect(host.querySelectorAll('.guide-card')).toHaveLength(1)
    expect(host.querySelector('.filter-status')!.textContent!.trim()).toMatch(/^1 guide(?!s)/)
  })

  it('shows both species from the saved panels when only the preview is missing', async () => {
    const { host, state } = await browse()
    const cached = vi.spyOn(state.packManager.guides, 'isGuideCached').mockResolvedValue(true)
    const preview = () => host.querySelector('.guide-card .guide-preview')!
    preview().querySelector('img')!.dispatchEvent(new Event('error'))
    await flush()
    const sources = [...preview().querySelectorAll('img')].map((i) => i.getAttribute('src')!)
    expect(sources.map((s) => s.match(/_s1_(\w+)\.webp/)?.[1])).toEqual(['a', 'b'])
    expect(preview().tagName).toBe('BUTTON')
    app!.unmount()
    cached.mockResolvedValue(false)
    const again = await browse()
    again.host.querySelector('.guide-card .guide-preview img')!.dispatchEvent(new Event('error'))
    await flush()
    expect(again.host.querySelector('.guide-card .guide-preview--missing')).not.toBeNull()
  })

  it('puts the photos before the external links on small screens', async () => {
    const state = await import('../../src/lib/appState')
    vi.spyOn(state.refClient, 'fieldReferences').mockResolvedValue(result([photo('f1')]))
    vi.spyOn(state.refClient, 'museumReferences').mockResolvedValue(result([]))
    vi.spyOn(state.refClient, 'externalLinksFor').mockResolvedValue([])
    for (const isWideScreen of [false, true]) {
      wide = isWideScreen
      state.guidesSubTab.value = 'all-taxa'
      const { default: view } = await import('../../src/components/guides/GuidesBrowserView.vue')
      const { host } = mount(view)
      await flush()
      const input = host.querySelector<HTMLInputElement>('.filter-bar--taxa input')!
      input.value = 'Mechanitis polymnia'
      input.dispatchEvent(new Event('input'))
      await flush()
      host.querySelector<HTMLButtonElement>('.taxa-row')!.click()
      await flush()
      const links = host.querySelectorAll('.taxon-head__links')
      expect(links).toHaveLength(1)
      const photosFirst = Boolean(host.querySelector('.ref-grid')!.compareDocumentPosition(links[0]) & Node.DOCUMENT_POSITION_FOLLOWING)
      expect(photosFirst).toBe(!isWideScreen)
      app!.unmount()
    }
  })
})

describe('Offline Packs view', () => {
  it.each(['en', 'es'] as const)('shows one bilingual row for the Confirmar guides (%s)', async (locale) => {
    setLocale(locale)
    try {
      const { default: view } = await import('../../src/components/packs/OfflinePacksView.vue')
      const { host, errors } = mount(view, { installPrompt: { canInstallManually: ref(false) } })
      await flush()
      const rows = [...host.querySelectorAll('.pack-row')].map((r) => r.textContent!.replace(/\s+/g, ' '))
      const guides = rows.filter((r) => /guides|guías/.test(r))
      expect(guides).toHaveLength(1)
      // Name, size and languages, each said once
      expect(guides[0]).toMatch(locale === 'en'
        ? /^\s*All guides \(91\)\s*6\.3 MB\s*Pictures for every guide, in English and Spanish\.\s*Download\s*$/
        : /^\s*Todas las guías \(91\)\s*6,3 MB\s*Imágenes de todas las guías, en español e inglés\.\s*Descargar\s*$/)
      // Fast, Full, museum wings, field photos, guides
      expect(rows).toHaveLength(5)
      expect(host.textContent).not.toMatch(/download both|descargar ambos|(?:English|Español) \(91\)|(?:EN|ES) \d+\/91/i)
      expect(host.querySelector('.readiness-box')!.textContent).toContain('0 / 91')
      expect(errors).toEqual([])
    } finally {
      setLocale('en')
    }
  })
})
