import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  estimateTextWidth, guidePanels, layoutPanel, licenseNotice, loadNativeGuides, LONG_ARROW, MIN_SHAFT, panelUrl, TIP_CLEARANCE,
  titleBox, visibleShaft,
  type Box, type GuideLocale, type NativeGuideDoc, type PanelOverlay,
} from '../../src/lib/confirmar/nativeGuides'
import { createRefPhotoClient } from '../../src/lib/media/refPhotos'

const publicFile = (rel: string) => resolve(__dirname, '../../public', rel)
const readJson = (rel: string) => JSON.parse(readFileSync(publicFile(rel), 'utf8'))

const doc = readJson('confirmar/confirmar_native_guides.json') as NativeGuideDoc
const guides = Object.values(doc.guides)
const panels = guides.flatMap(guidePanels)
const LOCALES: GuideLocale[] = ['en', 'es']
const total = (count: (p: (typeof panels)[number]) => number) => panels.reduce((sum, p) => sum + count(p), 0)

describe('Confirmar native guide data', () => {
  it('holds the reviewed number of guides, steps, panels and labels', () => {
    expect(doc.schema).toBe('confirmar-native-guides/1')
    expect({
      guides: guides.length,
      steps: guides.reduce((sum, g) => sum + g.steps.length, 0),
      panels: panels.length,
      pills: total((p) => p.pills.length),
      arrows: total((p) => p.arrows.length),
      viewTags: total((p) => (p.viewTag ? 1 : 0)),
      columnLabels: total((p) => (p.columnLabel ? 1 : 0)),
    }).toEqual({ guides: 91, steps: 185, panels: 369, pills: 517, arrows: 517, viewTags: 58, columnLabels: 4 })
    expect(doc.counts).toMatchObject({ guides: 91, steps: 185, panels: 369, thumbs: 91 })
    expect(new Set(panels.map((p) => p.path)).size).toBe(369)
  })

  it('lists image files that exist with the stated sizes', () => {
    for (const image of [...panels, ...guides.map((g) => g.thumb)]) {
      expect(existsSync(publicFile(image.path)), image.path).toBe(true)
      expect(statSync(publicFile(image.path)).size, image.path).toBe(image.bytes)
    }
    expect(total((p) => p.bytes)).toBe(doc.counts.panelBytes)
  })

  it('has complete text in both languages', () => {
    for (const guide of guides) {
      for (const locale of LOCALES) {
        expect(guide[locale].region, guide.cardId).toBeTruthy()
        expect(guide[locale].footer, guide.cardId).toBeTruthy()
        for (const step of guide.steps) {
          const where = `${guide.cardId} step ${step.num} ${locale}`
          expect(step[locale].title, where).toBeTruthy()
          for (const caption of [step[locale].captionA, step[locale].captionB]) {
            expect(caption.map((s) => s.text).join('').trim(), where).not.toBe('')
          }
        }
        for (const label of guidePanels(guide).flatMap((p) => [...p.pills, p.viewTag, p.columnLabel, p.overlayTitle])) {
          if (label) expect(label[locale], guide.cardId).toBeTruthy()
        }
      }
    }
  })

  it('credits iNaturalist and the CC license on all 17 field-photo guides', () => {
    const field = guides.filter((g) => g.layoutKind === 'field_cc')
    expect(field).toHaveLength(17)
    for (const guide of field) {
      for (const locale of LOCALES) {
        expect(guide[locale].footer, guide.cardId).toContain('iNaturalist')
        expect(guide[locale].footer, guide.cardId).toMatch(/\bCC(?:0| BY)/)
      }
    }
  })

  it('names the change and links every CC license used, and only on field-photo guides', () => {
    const [by, sa, zero] = ['licenses/by/4.0', 'licenses/by-sa/4.0', 'publicdomain/zero/1.0'].map((p) => `creativecommons.org/${p}`)
    expect(licenseNotice(doc.guides.w3b_01, 'en')).toEqual({ edited: 'Cropped & annotated', urls: [by] })
    expect(licenseNotice(doc.guides.w3b_09, 'es')).toEqual({ edited: 'Recortadas y anotadas', urls: [by, sa] })
    expect(licenseNotice(doc.guides.w8f_04, 'en')!.urls).toEqual([by, zero])
    expect(licenseNotice(doc.guides.w6_01, 'en')).toBeNull()
    for (const guide of guides) {
      for (const locale of LOCALES) expect(Boolean(licenseNotice(guide, locale)?.urls.length), guide.cardId).toBe(guide.layoutKind === 'field_cc')
    }
  })

  it('keeps the five audited field tips, in both languages', () => {
    for (const locale of LOCALES) {
      const tips = guides.filter((g) => g[locale].fieldTip)
      expect(tips.map((g) => g.cardId).sort()).toEqual(['p01_east_napo', 'w3b_12', 'w6_01', 'w6_06', 'w7_21'])
      for (const g of tips) {
        expect(g[locale].fieldTip!.title).toBeTruthy()
        expect(g[locale].fieldTip!.body.length).toBeGreaterThan(20)
      }
    }
  })

  it('matches the active cards of the routing manifest one to one', () => {
    interface Route { status: string; card_id?: string }
    const manifest = readJson('confirmar/confirmar_visual_manifest.json') as { pairs: Record<string, { routes?: Route[] }> }
    const active = Object.entries(manifest.pairs).flatMap(([pairId, pair]) =>
      (pair.routes ?? []).filter((r) => r.status === 'active' && r.card_id).map((r) => ({ cardId: r.card_id!, pairId })),
    )
    const byCard = (a: { cardId: string }, b: { cardId: string }) => a.cardId.localeCompare(b.cardId)
    expect(active.sort(byCard)).toEqual(guides.map(({ cardId, pairId }) => ({ cardId, pairId })).sort(byCard))
    for (const [id, guide] of Object.entries(doc.guides)) expect(guide.cardId).toBe(id)
  })
})

describe('layoutPanel', () => {
  const EPS = 1e-6
  const inside = (box: Box, w: number, h: number) =>
    box.w > 0 && box.h > 0 && box.x >= -EPS && box.y >= -EPS && box.x + box.w <= w + EPS && box.y + box.h <= h + EPS
  const labelsOf = (o: PanelOverlay) => [...o.pills, o.viewTag, o.columnLabel].filter((l) => l !== null)

  /** Everything that hides something a reader needs: labels on labels, on arrow tips, on arrows, or cut off. */
  function hiddenThings(layout: typeof layoutPanel, panel: (typeof panels)[number], locale: GuideLocale, scale: number): string[] {
    const overlay = layout(panel, locale, scale)
    const labels: (Box & { text: string })[] = labelsOf(overlay)
    if (overlay.title) labels.push({ ...titleBox(overlay.title), text: overlay.title.text })
    const out = labels.filter((l) => !inside(l, panel.width, panel.height)).map((l) => `"${l.text}" is cut off`)
    labels.forEach((a, i) => labels.slice(i + 1).forEach((b) => { if (overlapping([a, b]).length) out.push(`"${a.text}" on "${b.text}"`) }))
    overlay.arrows.forEach((arrow, i) => {
      const src = panel.arrows[i]
      const [x, y] = arrow.head[0]
      for (const p of overlay.pills) {
        if (x > p.x - TIP_CLEARANCE && x < p.x + p.w + TIP_CLEARANCE && y > p.y - TIP_CLEARANCE && y < p.y + p.h + TIP_CLEARANCE) {
          out.push(`"${p.text}" covers the tip of arrow ${i}`)
        }
      }
      const [tx, ty] = locale === 'en' ? [src.x0En, src.y0En] : [src.x0Es, src.y0Es]
      const natural = Math.hypot((src.x1 - tx) * panel.width, (src.y1 - ty) * panel.height)
      const shown = visibleShaft([arrow.x0, arrow.y0], [x, y], overlay.pills)
      if (natural >= LONG_ARROW && shown < MIN_SHAFT) out.push(`arrow ${i} shows ${shown.toFixed(1)} px of ${natural.toFixed(1)}`)
    })
    return out.map((text) => `${panel.path} ${locale} x${scale}: ${text}`)
  }
  const overlapping = (boxes: Box[]) =>
    boxes.flatMap((a, i) => boxes.slice(i + 1).map((b, k) => [i, i + 1 + k, a, b] as const))
      .filter(([, , a, b]) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)
      .map(([i, k]) => `${i}-${k}`)

  describe.each(LOCALES)('%s', (locale) => {
    it.each([1, 1.5])('keeps every label and arrow of all 369 panels in view at scale %d', (scale) => {
      const problems: string[] = []
      for (const panel of panels) {
        const { width, height } = panel
        const overlay = layoutPanel(panel, locale, scale)
        expect(overlay.pills).toHaveLength(panel.pills.length)
        expect(overlay.arrows).toHaveLength(panel.arrows.length)
        overlay.pills.forEach((pill, i) => {
          if (pill.text !== panel.pills[i][locale]) problems.push(`${panel.path} wrong text "${pill.text}"`)
        })
        for (const label of labelsOf(overlay)) {
          if (!inside(label, width, height) || !(label.fontSize > 0)) problems.push(`${panel.path} label "${label.text}"`)
        }
        for (const arrow of overlay.arrows) {
          const points = [[arrow.x0, arrow.y0], [arrow.xs, arrow.ys], arrow.head[0]]
          if (!points.every(([x, y]) => x >= -EPS && y >= -EPS && x <= width + EPS && y <= height + EPS)) {
            problems.push(`${panel.path} arrow ${JSON.stringify(points)}`)
          }
        }
        const title = overlay.title
        if (title && !(title.x > 0 && title.x < width && title.y > 0 && title.y < height)) problems.push(`${panel.path} title`)
      }
      expect(problems).toEqual([])
    })

    it('adds no label overlap by enlarging labels, and never makes them smaller', () => {
      const problems: string[] = []
      let enlarged = 0
      for (const panel of panels) {
        const base = labelsOf(layoutPanel(panel, locale, 1))
        const big = labelsOf(layoutPanel(panel, locale, 1.5))
        const known = overlapping(base)
        const added = overlapping(big).filter((pair) => !known.includes(pair))
        if (added.length) problems.push(`${panel.path} overlap ${added}`)
        big.forEach((label, i) => { if (label.fontSize < base[i].fontSize - EPS) problems.push(`${panel.path} "${label.text}" shrank`) })
        if (big.some((label, i) => label.fontSize > base[i].fontSize * 1.2)) enlarged++
      }
      expect(problems).toEqual([])
      expect(enlarged).toBeGreaterThan(100)
    })
  })

  it.each([1, 1.5])('never hides a mark, an arrow or another label at scale %d, on all 369 panels in both languages', (scale) => {
    expect([TIP_CLEARANCE, MIN_SHAFT, LONG_ARROW]).toEqual([6, 16, 22])
    expect(panels.flatMap((p) => LOCALES.flatMap((locale) => hiddenThings(layoutPanel, p, locale, scale)))).toEqual([])
  })

  it.each(['w3b_01_s2_a', 'w3b_05_s1_a', 'w3b_08_s2_a', 'w3b_09_s2_a', 'w4_16_s2_b', 'w8f_05_s1_b', 'p08_s2_b'])(
    'shows every arrow of %s, which used to be covered', (name) => {
      const panel = panels.find((p) => p.path.endsWith(`/${name}.webp`))!
      for (const locale of LOCALES) {
        for (const scale of [1, 1.25, 1.5]) {
          expect(hiddenThings(layoutPanel, panel, locale, scale)).toEqual([])
          const overlay = layoutPanel(panel, locale, scale)
          for (const a of overlay.arrows) {
            expect(visibleShaft([a.x0, a.y0], a.head[0], overlay.pills)).toBeGreaterThanOrEqual(MIN_SHAFT)
            // The tail still starts at a label, not in the open.
            expect(overlay.pills.some((p) => a.x0 >= p.x && a.x0 <= p.x + p.w && a.y0 >= p.y && a.y0 <= p.y + p.h)).toBe(true)
          }
        }
      }
    })

  // Per character: Liberation Sans is near 0.55 em, DejaVu Sans Bold near 0.7 em.
  it.each([0.5, 0.56, 0.62, 0.7])('holds for a device font whose letters are %d em wide', async (em) => {
    vi.resetModules()
    vi.stubGlobal('CanvasRenderingContext2D', class {})
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ font: '', measureText: (text: string) => ({ width: text.length * 100 * em }) } as never)
    try {
      const fresh = await import('../../src/lib/confirmar/nativeGuides')
      for (const scale of [1, 1.5]) {
        expect(panels.flatMap((p) => LOCALES.flatMap((locale) => hiddenThings(fresh.layoutPanel, p, locale, scale)))).toEqual([])
      }
      expect(getContext).toHaveBeenCalled()
    } finally {
      getContext.mockRestore()
      vi.unstubAllGlobals()
      vi.resetModules()
    }
  })

  it('estimates text on the wide side when there is no canvas', () => {
    expect(estimateTextWidth('Orange band', 10, true)).toBeCloseTo(68.2)
    expect(estimateTextWidth('Orange band', 10, false)).toBeCloseTo(66)
  })

  it('points each arrow at the same wing trait in both languages', () => {
    for (const panel of panels) {
      const [en, es] = LOCALES.map((locale) => layoutPanel(panel, locale).arrows.map((a) => a.head[0]))
      expect(en).toEqual(es)
      en.forEach(([x, y], i) => {
        expect(x).toBeCloseTo(panel.arrows[i].x1 * panel.width)
        expect(y).toBeCloseTo(panel.arrows[i].y1 * panel.height)
      })
    }
  })

  it('connects every field-photo callout pill with at least one arrow', () => {
    const fieldProblems: string[] = []
    for (const guide of guides.filter((g) => g.layoutKind === 'field_cc')) {
      for (const panel of guidePanels(guide)) {
        for (const locale of LOCALES) {
          const overlay = layoutPanel(panel, locale, 1)
          overlay.pills.forEach((pill, pi) => {
            const owned = overlay.arrows.some(
              (a) => a.x0 >= pill.x - 18 && a.x0 <= pill.x + pill.w + 18 && a.y0 >= pill.y - 18 && a.y0 <= pill.y + pill.h + 18,
            )
            if (!owned) fieldProblems.push(`${panel.path} ${locale} pill ${pi} ("${pill.text}") has no arrow`)
          })
        }
      }
    }
    expect(fieldProblems).toEqual([])
  })

  it('pairs the baked yellow dashed ovals on w8b_04 with matching gold borders and arrows', () => {
    const w8b04 = doc.guides.w8b_04
    const withGoldOval = new Set(['confirmar/panels/w8b_04_s1_a.webp', 'confirmar/panels/w8b_04_s1_b.webp', 'confirmar/panels/w8b_04_s2_a.webp'])
    for (const panel of guidePanels(w8b04)) {
      expect(panel.pills).toHaveLength(2)
      expect(panel.arrows).toHaveLength(2)
      expect(panel.arrows[0].color).toBe('#f5be30')
      if (withGoldOval.has(panel.path)) expect(panel.pills[0].border).toBe('#f5be30')
    }
  })
})

describe('loadNativeGuides', () => {
  it('shares one request, and tries again after a failure', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ schema: 'confirmar-native-guides/1', guides: {} })))
    await expect(loadNativeGuides('http://loader.test', fetchImpl)).rejects.toThrow('HTTP 503')
    const [a, b] = await Promise.all([loadNativeGuides('http://loader.test', fetchImpl), loadNativeGuides('http://loader.test/', fetchImpl)])
    expect(a).toBe(b)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls[0][0]).toBe('http://loader.test/confirmar/confirmar_native_guides.json')
  })

  it('refuses another schema, and versions panel URLs by content', async () => {
    const other: typeof fetch = async () => new Response('{"schema":"confirmar-native-guides/2"}')
    await expect(loadNativeGuides('http://schema.test/', other)).rejects.toThrow('Unexpected guide schema')
    expect(panelUrl({ path: 'confirmar/panels/x.webp', sha256: '0123456789abcdef' }, 'http://a.test')).toBe('http://a.test/confirmar/panels/x.webp?v=0123456789')
  })
})

describe('externalLinksFor with the shipped link table', () => {
  type SiteLinks = Record<'sangay' | 'noreste' | 'cotacachi', Record<string, string>>
  const links = readJson('data/taxon_links.json') as { eu_fiche: SiteLinks; eu_thumb: SiteLinks }
  const SITES = ['sangay', 'noreste', 'cotacachi'] as const

  afterEach(() => vi.unstubAllGlobals())

  function client() {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const rel = new URL(String(input), 'http://localhost/').pathname.slice(1)
      return existsSync(publicFile(rel)) ? new Response(readFileSync(publicFile(rel))) : new Response('', { status: 404 })
    }) as typeof fetch
    vi.stubGlobal('fetch', fetchImpl)
    return createRefPhotoClient({ baseUrl: 'http://localhost/', fetchImpl })
  }
  const urlsBySite = (found: { site: string; url: string }[]) => Object.fromEntries(found.map((l) => [l.site, l.url]))

  it('opens the species page of each regional site', async () => {
    const taxon = Object.keys(links.eu_fiche.sangay).find((n) => /^Mechanitis /.test(n) && SITES.every((s) => links.eu_fiche[s][n]))!
    expect(taxon).toBeTruthy()
    const found = urlsBySite(await client().externalLinksFor(taxon))
    for (const site of SITES) {
      expect(found[site]).toBe(links.eu_fiche[site][taxon])
      expect(found[site]).toMatch(new RegExp(`^https://www\\.${site}\\.eu/en/fiche-papillon/`))
    }
  })

  it('opens the genus page when a site has no page for the species, or for a genus alone', async () => {
    const api = client()
    for (const taxon of ['Mechanitis', 'Mechanitis inventedspecies']) {
      const found = urlsBySite(await api.externalLinksFor(taxon))
      for (const site of SITES) {
        expect(found[site]).toBe(links.eu_thumb[site].Mechanitis)
        expect(found[site]).toMatch(new RegExp(`^https://www\\.${site}\\.eu/en/liste-vignettes-espece/`))
      }
    }
  })
})
