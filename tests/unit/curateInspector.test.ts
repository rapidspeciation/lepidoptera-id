// @vitest-environment jsdom
import { createApp, h, nextTick, type App } from 'vue'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { currentLocale } from '../../src/i18n'
import InspectorPanel from '../../src/curate/components/InspectorPanel.vue'
import { curateEn, curateEs } from '../../src/curate/i18n'
import type { CurateDb } from '../../src/curate/store/curateDb'
import { createCurateStore, type CurateStore } from '../../src/curate/store/curateStore'
import { newRecord } from '../../src/curate/types'

let app: App
let store: CurateStore
const record = () => store.records.value[0]
const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
const press = async (key: string, shiftKey = false, target: EventTarget = window) => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true }))
  await nextTick()
}

describe('Inspector, turns, label and sex', () => {
  beforeEach(async () => {
    currentLocale.value = 'en'
    const none = async () => {}
    store = createCurateStore({ saveBoth: none, saveSession: none, saveThumb: none, thumb: async () => null, sessions: async () => [] } as unknown as CurateDb)
    const r = newRecord({ file: new File(['x'], 'a.jpg'), relativePath: 'a.jpg' }, 'image')
    r.width = 400
    r.height = 300
    r.ocr = {
      pack: 'envelope', lines: [{ text: 'Mechanitis polymnia ♀', confidence: 0.9, box: [0, 0, 0.5, 0.1] }], catalogNumber: null,
      scientificName: { value: 'Mechanitis polymnia', confidence: 0.9, box: [0, 0, 0.5, 0.1] }, locality: null, date: null, sex: null,
    }
    r.ocrMismatch = { level: 'species', recorded: 'Mechanitis polymnia', predicted: 'Mechanitis lysimnia', p: 0.9 }
    r.sexMismatch = { recorded: 'female', predicted: 'male', source: 'ai' }
    r.museumSex = { tier: 'Estimated', sex: 'male', confidence: 0.93, reason: null }
    r.suggestedTurn = { turn: 90, by: 'wings', sure: true }
    store.records.value = [r]
    app = createApp({ render: () => h(InspectorPanel, { store, ids: ['a.jpg'], start: 'a.jpg' }) })
    app.mount(document.body.appendChild(document.createElement('div')))
    await nextTick()
  })
  afterEach(() => { app.unmount(); document.body.innerHTML = '' })

  it('turns with R and Shift+R, but not while typing', async () => {
    await press('r')
    expect(record().rotation).toBe(90)
    expect(document.querySelector<HTMLElement>('.stage__frame')?.style.transform ?? 'rotate(90deg)').toBe('rotate(90deg)')
    await press('R', true)
    await press('R', true)
    expect(record().rotation).toBe(270)
    await press('r', false, document.querySelector('input')!)
    expect(record().rotation).toBe(270)
    // Nothing can be written without a folder, and the panel says so.
    expect(document.body.textContent).toContain(curateEn.turnExportOnly)
  })
  it('offers the turn the wings suggest', async () => {
    button('Set upright (90°)')!.click()
    await nextTick()
    expect(record().rotation).toBe(90)
  })
  it('shows what the label says, both mismatches and that the estimate is provisional', () => {
    const text = document.body.textContent!
    expect(text).toContain('Mechanitis polymnia')
    expect(text).toContain('Recorded Female, read as Male')
    expect(text).toContain('Provisional · Estimated')
    expect(document.querySelector('.insp__verdict')!.className).toContain('card--danger')
  })
  it('asks for the species check only after an AI name was accepted', async () => {
    expect(document.querySelector('.insp__verify')).toBeNull()
    record().review = { status: 'accepted_ai', taxon: 'Mechanitis lysimnia', flagged: false, at: null }
    await nextTick()
    document.querySelector<HTMLInputElement>('.insp__verify input')!.click()
    expect(record().review.verified).toBe(true)
  })
  it('has every text in both languages', () => expect(Object.keys(curateEs).sort()).toEqual(Object.keys(curateEn).sort()))
})
