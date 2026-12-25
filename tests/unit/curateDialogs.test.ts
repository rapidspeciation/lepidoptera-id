// @vitest-environment jsdom
import { createApp, h, nextTick, type App, type Component } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CurateWorkbench from '../../src/curate/CurateWorkbench.vue'
import CuratePackDrawer from '../../src/curate/components/CuratePackDrawer.vue'
import RenameModal from '../../src/curate/components/RenameModal.vue'
import { curateEn, curateEs } from '../../src/curate/i18n'
import type { CuratePackId } from '../../src/curate/pipeline/curatePacks'
import { createCurateDb, memoryBackend } from '../../src/curate/store/curateDb'
import { createCurateStore, type CurateStore } from '../../src/curate/store/curateStore'
import { newRecord, type CurateSession } from '../../src/curate/types'
import { currentLocale } from '../../src/i18n'

let app: App | null = null
let store: CurateStore
let warnings: string[] = []
const mount = async (view: Component, props: Record<string, unknown> = {}) => {
  app = createApp({ render: () => h(view, { store, ...props }) })
  app.config.warnHandler = (msg) => { warnings.push(msg) }
  app.mount(document.body.appendChild(document.createElement('div')))
  await nextTick()
}
const text = () => document.body.textContent!.replace(/\s+/g, ' ')
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent!.trim() || b.getAttribute('aria-label')) === label)!
const type = async (el: HTMLInputElement, value: string) => { el.value = value; el.dispatchEvent(new Event('input')); await nextTick() }
const session = (mode: CurateSession['mode']): CurateSession => ({ id: 's', name: 'Tray 4', mode, handle: null, createdAt: '', updatedAt: '', total: 2, reviewed: 0 })
const record = (path: string, catalogNumber: string, scientificName: string) => {
  const r = newRecord({ file: new File(['x'], path), relativePath: path }, 'image')
  Object.assign(r.recorded, { catalogNumber, scientificName, side: 'dorsal' })
  return r
}

beforeEach(() => {
  currentLocale.value = 'en'
  warnings = []
  store = createCurateStore(createCurateDb(memoryBackend()))
  store.packs.refresh = vi.fn(async () => {})
})
afterEach(() => {
  app?.unmount()
  app = null
  document.body.innerHTML = ''
  expect(warnings).toEqual([])
})

describe('model drawer', () => {
  it('lists the four packs, checks what is installed on opening, and states the limits of each', async () => {
    Object.assign(store.packs.states.curate_ocr_envelope, { missing: 18_213_783, total: 37_291_381 })
    await mount(CuratePackDrawer)
    expect(store.packs.refresh).toHaveBeenCalled()
    expect([...document.querySelectorAll('[data-pack]')].map((e) => (e as HTMLElement).dataset.pack)).toEqual(['curate_attributes', 'curate_museum_sex', 'curate_ocr_envelope', 'curate_ocr_pinlabel'])
    for (const part of ['Provisional · Estimated', 'Needs Full + Immature', 'v4 veto', '18.2 MB to download, 37.3 MB with shared files']) expect(text()).toContain(part)
    expect(document.querySelector('a')!.href).toContain('curate_attributes/LICENSE_AND_ATTRIBUTION.md')
  })
  it('asks for another address when the source has no models, and refuses what is not one', async () => {
    store.packs.install = vi.fn(async (id: CuratePackId) => { store.packs.states[id].error = 'sourceMissing'; return false })
    await mount(CuratePackDrawer)
    document.querySelector<HTMLButtonElement>('[data-pack="curate_attributes"] .btn--primary')!.click()
    await vi.waitFor(() => expect(text()).toContain('Connect staging or mirror URL'))
    await vi.waitFor(() => expect(document.activeElement?.id).toBe('curate-mirror'))
    await type(document.querySelector('#curate-mirror')!, 'javascript:alert(1)')
    document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    await nextTick()
    expect(text()).toContain(curateEn.mirrorBad)
  })
  it('starts the batch after an install only when a session is open', async () => {
    store.packs.install = vi.fn(async () => true)
    store.runBatch = vi.fn(async () => {})
    await mount(CuratePackDrawer)
    const install = document.querySelector<HTMLButtonElement>('[data-pack="curate_attributes"] .btn--primary')!
    install.click()
    await new Promise((ok) => setTimeout(ok))
    expect(store.runBatch).not.toHaveBeenCalled()
    store.session.value = session('files')
    install.click()
    await vi.waitFor(() => expect(store.runBatch).toHaveBeenCalledOnce())
  })
})

describe('rename window', () => {
  const pair = () => { store.records.value = [record('one.jpg', 'SPEC-1', 'Greta oto'), record('two.jpg', 'SPEC-1', 'Greta oto')] }

  it('previews new names while the template changes, and names collisions', async () => {
    pair()
    store.session.value = session('handle')
    await mount(RenameModal)
    await vi.waitFor(() => expect(text()).toContain('SPEC-1_dorsal_Greta-oto_2.jpg'))
    expect(button('Rename 2 photos').disabled).toBe(false)
    document.querySelector<HTMLInputElement>('.ren__row input')!.click()
    await vi.waitFor(() => expect(text()).toContain(curateEn.refusal.duplicate))
    expect(text()).toContain('Not possible: 2')
    expect(button('Rename 0 photos').disabled).toBe(true)
    await type(document.querySelector('#curate-template')!, 'X-{original}')
    await vi.waitFor(() => expect(text()).toContain('X-two.jpg'))
  })
  it('says when the browser gives no write access', async () => {
    pair()
    store.session.value = session('handle')
    store.applyRename = vi.fn(async () => 'denied' as const)
    await mount(RenameModal)
    await vi.waitFor(() => expect(button('Rename 2 photos')?.disabled).toBe(false))
    button('Rename 2 photos').click()
    await vi.waitFor(() => expect(text()).toContain(curateEn.changeDenied))
  })
  it('offers a ZIP for a read-only folder, without the originals unless asked', async () => {
    pair()
    store.session.value = session('files')
    const asked: boolean[] = []
    store.zipExport = async function* (_rows, withOriginals) { asked.push(withOriginals) }
    await mount(RenameModal)
    await vi.waitFor(() => expect(button('Save ZIP')?.disabled).toBe(false))
    const box = document.querySelector<HTMLInputElement>('.ren__zip input')!
    expect(box.checked).toBe(false)
    button('Save ZIP').click()
    await vi.waitFor(() => expect(asked).toEqual([false]))
  })
})

describe('workbench controls', () => {
  it('shows an interrupted rename and offers both ways out, but only one when files changed since', async () => {
    store.records.value = [record('one.jpg', 'SPEC-1', 'Greta oto')]
    store.session.value = session('handle')
    store.recovery.value = { batch: {} as never, checks: [{ state: 'completed' }, { state: 'not_started' }] as never, conflicts: [] }
    store.recover = vi.fn(async () => 'denied' as const)
    await mount(CurateWorkbench)
    expect(text()).toContain('A rename was interrupted. 1 of 2 files have their new name.')
    button(curateEn.recoveryBack).click()
    await vi.waitFor(() => expect(text()).toContain(curateEn.changeDenied))
    expect(store.recover).toHaveBeenCalledWith('rollback')
    store.recovery.value = { ...store.recovery.value, conflicts: ['one.jpg'] }
    await nextTick()
    expect(button(curateEn.recoveryFinish)).toBeUndefined()
    expect(button(curateEn.recoveryLeave)).toBeTruthy()
  })
  it('switches steps, warns about a broken number pattern and reads a list of numbers', async () => {
    store.records.value = [record('one.jpg', 'SPEC-1', 'Greta oto')]
    store.session.value = session('files')
    await mount(CurateWorkbench)
    button(curateEn.steps).click()
    await nextTick()
    document.querySelector<HTMLInputElement>('[data-step="wings"]')!.click()
    expect(store.modules.wings).toBe(false)
    const scheme = document.querySelector<HTMLSelectElement>('[data-set="scheme"]')!
    scheme.value = 'custom'
    scheme.dispatchEvent(new Event('change'))
    await nextTick()
    await type(document.querySelector('.steps__pattern')!, '([')
    expect(text()).toContain(curateEn.patternBad)
    await type(document.querySelector('.steps__pattern')!, 'AB\\d{4}')
    expect(text()).not.toContain(curateEn.patternBad)
    const input = document.querySelector<HTMLInputElement>('.steps input[type="file"]')!
    Object.defineProperty(input, 'files', { value: [{ text: async () => 'id\nAB0001\nAB0002\n' }] })
    input.dispatchEvent(new Event('change'))
    await vi.waitFor(() => expect(text()).toContain('2 known numbers'))
    store.setOcrSettings({ scheme: { id: 'generic', pattern: '' } })
  })
  it('no longer promises that photos are never changed', () => {
    expect(curateEn.intro).not.toMatch(/never changed/)
    expect(curateEs.intro).not.toMatch(/nunca se modifican/)
    const deep = (o: object): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? deep(v).map((x) => `${k}.${x}`) : [k]))
    expect(deep(curateEs).sort()).toEqual(deep(curateEn).sort())
  })
})
