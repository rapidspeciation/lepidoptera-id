<script setup lang="ts">
import { computed, ref } from 'vue'
import { AlertTriangle, Check, Download, FileSpreadsheet, FolderDown, Layers, Palette, Printer, RotateCw, Table2, X } from 'lucide-vue-next'
import { useDialogLayer } from '../../lib/ui/focusTrap'
import { auditStrings, useCurateI18n } from '../i18n'
import { auditReportHtml, hasMismatch, saveBlob, toDelimited } from '../io/exports'
import type { CurateStore } from '../store/curateStore'

const props = defineProps<{ store: CurateStore; name: string }>()
const emit = defineEmits<{ close: [] }>()
const { c, n, pct, zipNote } = useCurateI18n()

const root = ref<HTMLElement | null>(null)
const closeBtn = ref<HTMLElement | null>(null)
const { onKeydown } = useDialogLayer(ref(true), () => emit('close'), root, closeBtn)

const filtered = computed(() => props.store.shown.value.length !== props.store.records.value.length)
const onlyShown = ref(false)
const rows = computed(() => (onlyShown.value && filtered.value ? props.store.shown.value : props.store.records.value))
const mismatches = computed(() => rows.value.filter(hasMismatch))
const busy = ref(false)

const base = () => `${props.name.replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '') || 'curate'}_${new Date().toISOString().slice(0, 10)}`
function table(kind: 'csv' | 'tsv'): void {
  // The mark at the start makes Excel read accents and sex signs correctly.
  const text = kind === 'csv' ? `\uFEFF${toDelimited(rows.value, ',')}` : toDelimited(rows.value, '\t')
  saveBlob(new Blob([text], { type: `text/${kind === 'csv' ? 'csv' : 'tab-separated-values'};charset=utf-8` }), `${base()}_dwc.${kind}`)
}
const dataUrl = (blob: Blob) => new Promise<string>((ok, no) => {
  const r = new FileReader()
  r.onload = () => ok(String(r.result))
  r.onerror = () => no(r.error)
  r.readAsDataURL(blob)
})
async function report(print: boolean): Promise<void> {
  busy.value = true
  try {
    const thumbs = new Map<string, string>()
    for (const r of mismatches.value) {
      const blob = await props.store.thumbBlob(r.id)
      if (blob) thumbs.set(r.id, await dataUrl(blob))
    }
    const html = auditReportHtml(rows.value, thumbs, auditStrings(rows.value, props.name), (p) => pct(p))
    if (print) printHtml(html)
    else saveBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), `${base()}_mismatches.html`)
  } finally {
    busy.value = false
  }
}
function printHtml(html: string): void {
  const frame = document.createElement('iframe')
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0'
  frame.title = c('exportReport')
  frame.onload = () => {
    const win = frame.contentWindow
    if (!win) return
    win.addEventListener('afterprint', () => setTimeout(() => frame.remove()))
    win.focus()
    win.print()
  }
  frame.srcdoc = html
  document.body.append(frame)
}

const turned = computed(() => props.store.bakeable.value.length)
const writable = computed(() => props.store.session.value?.mode === 'handle')
type Copies = 'turned' | 'color' | 'masks'
const copies = computed(() => {
  const { color, masks } = props.store.derivables.value
  return ([
    { kind: 'turned', icon: RotateCw, count: turned.value, title: 'exportTurned', hint: 'exportTurnedHint', done: 'exportTurnedDone' },
    { kind: 'color', icon: Palette, count: color, title: 'exportColor', hint: 'exportColorHint', done: 'exportColorDone' },
    { kind: 'masks', icon: Layers, count: masks, title: 'exportMasks', hint: 'exportMasksHint', done: 'exportMasksDone' },
  ] as const).filter((x) => x.count)
})
const copyNote = ref<{ ok: boolean; text: string } | null>(null)
const working = ref<Copies | null>(null)
/** The number of the photo being saved, which the store knows only while it writes into the folder. */
const step = computed(() => (props.store.changing.value?.total ? c('progress', { done: n(props.store.changing.value.done), total: n(props.store.changing.value.total) }) : c('preparing')))
/** Copies go next to the photos where the browser may write, else into a ZIP. */
async function saveCopies(kind: Copies): Promise<void> {
  busy.value = true
  working.value = kind
  copyNote.value = null
  const { store } = props
  try {
    if (writable.value) {
      const done = copies.value.find((x) => x.kind === kind)!.done
      const out = await (kind === 'turned' ? store.exportRotated() : store.exportDerived(kind))
      copyNote.value = typeof out === 'number' ? { ok: true, text: c(done, { n: n(out) }) } : { ok: false, text: c('changeDenied') }
      return
    }
    let saved = 0
    let leftOut: { path: string }[] = []
    for await (const zip of kind === 'turned' ? store.zipExport([], false) : store.zipDerived(kind)) {
      saveBlob(zip.blob, zip.name)
      saved++
      leftOut = zip.leftOut
    }
    copyNote.value = { ok: !leftOut.length, text: zipNote(saved, leftOut) }
  } catch (err) {
    console.warn('Curate could not save the copies', err)
    copyNote.value = { ok: false, text: c('exportFailed') }
  } finally {
    busy.value = false
    working.value = null
  }
}

let pressed = false
const onDown = (e: PointerEvent) => { pressed = e.target === e.currentTarget }
const onUp = (e: PointerEvent) => { if (pressed && e.target === e.currentTarget) emit('close') }
</script>

<template>
  <Teleport to="body">
    <div class="export-back" @pointerdown="onDown" @pointerup="onUp" @keydown="onKeydown">
      <div ref="root" class="export card" role="dialog" aria-modal="true" aria-labelledby="curate-export">
        <div class="export__head">
          <h2 id="curate-export" class="text-section">{{ c('exportTitle') }}</h2>
          <button ref="closeBtn" type="button" class="icon-btn" :aria-label="c('close')" @click="emit('close')"><X :size="20" aria-hidden="true" /></button>
        </div>
        <div v-if="filtered" class="export__scope" role="group" :aria-label="c('exportWhich')">
          <button type="button" class="btn" :class="{ 'is-chosen': !onlyShown }" :aria-pressed="!onlyShown" @click="onlyShown = false">{{ c('exportAll', { n: n(store.records.value.length) }) }}</button>
          <button type="button" class="btn" :class="{ 'is-chosen': onlyShown }" :aria-pressed="onlyShown" @click="onlyShown = true">{{ c('exportShown', { n: n(store.shown.value.length) }) }}</button>
        </div>
        <button type="button" class="export__item action-tile" :disabled="!rows.length" @click="table('csv')">
          <FileSpreadsheet :size="24" aria-hidden="true" /><span><strong>{{ c('exportCsv') }}</strong><span class="text-meta">{{ c('exportCsvHint') }}</span></span><Download :size="18" aria-hidden="true" />
        </button>
        <button type="button" class="export__item action-tile" :disabled="!rows.length" @click="table('tsv')">
          <Table2 :size="24" aria-hidden="true" /><span><strong>{{ c('exportTsv') }}</strong><span class="text-meta">{{ c('exportTsvHint') }}</span></span><Download :size="18" aria-hidden="true" />
        </button>
        <button v-for="x in copies" :key="x.kind" type="button" class="export__item action-tile" :data-export="x.kind" :disabled="busy" @click="saveCopies(x.kind)">
          <component :is="x.icon" :size="24" aria-hidden="true" /><span><strong>{{ c(x.title, { n: n(x.count) }) }}</strong><span class="text-meta">{{ working === x.kind ? step : c(writable ? x.hint : 'exportTurnedZip') }}</span></span><component :is="writable ? FolderDown : Download" :size="18" aria-hidden="true" />
        </button>
        <p v-if="copyNote" class="export__note" :class="{ 'is-ok': copyNote.ok }" role="status"><component :is="copyNote.ok ? Check : AlertTriangle" :size="18" aria-hidden="true" />{{ copyNote.text }}</p>
        <div class="export__report" :class="{ 'card--danger': mismatches.length }">
          <span><strong>{{ c('exportReport') }}</strong><span class="text-meta">{{ c('exportReportHint', { n: n(mismatches.length) }) }}</span></span>
          <div class="export__buttons">
            <button type="button" class="btn" :disabled="!mismatches.length || busy" @click="report(false)"><Download :size="18" aria-hidden="true" />{{ busy ? c('preparing') : c('download') }}</button>
            <button type="button" class="btn" :disabled="!mismatches.length || busy" @click="report(true)"><Printer :size="18" aria-hidden="true" />{{ c('print') }}</button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.export-back {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: grid;
  place-items: center;
  padding: var(--space-4);
  background-color: var(--scrim);
}
.export {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  width: min(520px, 100%);
  max-height: 100%;
  overflow-y: auto;
  border-radius: var(--radius-dialog);
}
.export__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.export__scope {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-2);
}
.export__item {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3);
  color: var(--ink-primary);
  font: 400 var(--text-body) / var(--lh-body) var(--font-sans);
  text-align: left;
  cursor: pointer;
}
.export__item:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.export__item > svg {
  flex-shrink: 0;
  color: var(--accent-primary);
}
.export__item > span {
  flex: 1;
}
.export strong,
.export .text-meta {
  display: block;
}
.export__note {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  color: var(--semantic-danger);
  font-weight: 600;
}
.export__note.is-ok {
  color: var(--semantic-ok);
}
.export__report {
  padding: var(--space-3);
  border-radius: var(--radius-card);
}
.export__report:not(.card--danger) {
  border: 1px solid var(--border-subtle);
}
.export__report.card--danger {
  border-style: solid;
  border-width: 1px 1px 1px 4px;
}
.export__buttons {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
</style>
