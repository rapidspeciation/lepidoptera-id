<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { AlertTriangle, ArrowRight, Check, FileArchive, PencilLine, Undo2, X } from 'lucide-vue-next'
import { useDialogLayer } from '../../lib/ui/focusTrap'
import { useCurateI18n } from '../i18n'
import { saveBlob } from '../io/exports'
import { buildRenameRows, currentPath, DEFAULT_TEMPLATE, opsOf, partsOf, planRenames, TEMPLATE_FIELDS, type RefusalReason, type RenameRow, type SpeciesSource } from '../io/renamePlan'
import type { MutationResult } from '../io/fileMutations'
import type { CurateStore, FileChangeError } from '../store/curateStore'

const props = defineProps<{ store: CurateStore }>()
const emit = defineEmits<{ close: [] }>()
const { c, m, n, countPhotos, zipNote } = useCurateI18n()
const { records, shown, changing, undoable, recovery } = props.store

const root = ref<HTMLElement | null>(null)
const closeBtn = ref<HTMLElement | null>(null)
const busy = ref(false)
/** A window that closes in the middle of a change would hide how it went. */
const close = () => { if (!busy.value) emit('close') }
const { onKeydown } = useDialogLayer(ref(true), close, root, closeBtn)

const SOURCES: SpeciesSource[] = ['reviewed', 'ocr', 'ai']
const SHOWN_ROWS = 200
const template = ref(DEFAULT_TEMPLATE)
const templateInput = ref<HTMLInputElement | null>(null)
const source = ref<SpeciesSource>('reviewed')
const number = ref(true)
const onlyShown = ref(false)
const withOriginals = ref(false)
const writable = computed(() => props.store.session.value?.mode === 'handle')
const filtered = computed(() => writable.value && shown.value.length !== records.value.length)

function insert(field: string): void {
  const el = templateInput.value
  const at = el?.selectionStart ?? template.value.length
  const text = `{${field}}`
  template.value = template.value.slice(0, at) + text + template.value.slice(el?.selectionEnd ?? at)
  requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + text.length, at + text.length) })
}

// ---- preview ----
type Line = RenameRow & { refused: RefusalReason | null }
const lines = shallowRef<Line[]>([])
const planning = ref(true)
let turn = 0
let timer: ReturnType<typeof setTimeout> | undefined
async function preview(): Promise<void> {
  const mine = ++turn
  const list = filtered.value && onlyShown.value ? shown.value : records.value
  const rows = buildRenameRows(list, template.value, (r) => partsOf(r, source.value), number.value)
  const ops = opsOf(rows)
  // The folder knows about files the session never opened. Without access to it, the photos of the session have to do.
  const plan = (writable.value ? await props.store.planRename(ops).catch(() => null) : null)
    ?? planRenames(ops, records.value.flatMap((r) => [currentPath(r), ...r.companions]), 'preview')
  if (mine !== turn) return
  const refused = new Map(plan.refused.map((x) => [x.op.recordId, x.reason]))
  lines.value = rows.map((x) => ({ ...x, refused: refused.get(x.recordId) ?? null }))
  planning.value = false
}
watch([template, source, number, onlyShown, records, shown], () => {
  planning.value = true
  clearTimeout(timer)
  timer = setTimeout(() => void preview(), 150)
})
void preview()
onBeforeUnmount(() => { turn++; clearTimeout(timer) })

const moves = (x: Line) => x.from !== x.to || x.companions.some((f) => f.from !== f.to)
const bad = computed(() => lines.value.filter((x) => x.refused))
const good = computed(() => lines.value.filter((x) => !x.refused && moves(x)))
/** Problems first, so nobody has to scroll for them. */
const listed = computed(() => [...bad.value, ...good.value])

// ---- changes ----
const note = ref<{ tone: 'ok' | 'warn'; text: string } | null>(null)
const warn = (text: string) => { note.value = { tone: 'warn', text } }
async function run(job: () => Promise<MutationResult | FileChangeError>, done: 'renameDone' | 'renameUndone'): Promise<void> {
  note.value = null
  busy.value = true
  try {
    const out = await job()
    if (out === 'denied' || out === 'readOnly') warn(c('changeDenied'))
    else {
      const text = c(done, { n: n(out.done) })
      if (out.failed.length) warn(`${text} ${c('notChanged', { n: n(out.failed.length) })} ${out.failed.slice(0, 3).map((f) => f.name).join(', ')}`)
      else note.value = { tone: 'ok', text }
    }
  } catch (err) {
    console.warn('Curate could not rename the files', err)
    warn(c('renameFailed'))
  } finally {
    busy.value = false
    await preview()
  }
  // The workbench behind this window offers to finish or take back a half-done rename.
  if (recovery.value) emit('close')
}
const apply = () => run(() => props.store.applyRename(opsOf(good.value)), 'renameDone')
const undo = () => run(props.store.undoRename, 'renameUndone')

const part = ref(0)
async function saveZip(): Promise<void> {
  note.value = null
  busy.value = true
  part.value = 1
  try {
    let saved = 0
    let leftOut: { path: string }[] = []
    for await (const zip of props.store.zipExport(good.value, withOriginals.value)) {
      saveBlob(zip.blob, zip.name)
      saved++
      leftOut = zip.leftOut
      part.value = Math.min(zip.index + 2, zip.total)
    }
    note.value = { tone: leftOut.length ? 'warn' : 'ok', text: zipNote(saved, leftOut) }
  } catch (err) {
    console.warn('Curate could not write the ZIP', err)
    warn(c('exportFailed'))
  } finally {
    busy.value = false
  }
}

let pressed = false
const onDown = (e: PointerEvent) => { pressed = e.target === e.currentTarget }
const onUp = (e: PointerEvent) => { if (pressed && e.target === e.currentTarget) close() }
</script>

<template>
  <Teleport to="body">
    <div class="ren-back" @pointerdown="onDown" @pointerup="onUp" @keydown="onKeydown">
      <div ref="root" class="ren card" role="dialog" aria-modal="true" aria-labelledby="curate-rename">
        <div class="ren__head">
          <h2 id="curate-rename" class="text-section">{{ c('renameTitle') }}</h2>
          <button ref="closeBtn" type="button" class="icon-btn" :disabled="busy" :aria-label="c('close')" @click="close"><X :size="20" aria-hidden="true" /></button>
        </div>

        <div class="ren__form">
          <label class="ren__label" for="curate-template">{{ c('renameTemplate') }}</label>
          <input id="curate-template" ref="templateInput" v-model="template" class="ren__input" type="text" spellcheck="false" autocomplete="off" :disabled="busy" />
          <div class="ren__fields">
            <button v-for="f in TEMPLATE_FIELDS" :key="f" type="button" class="ren__field" :class="{ 'is-used': template.includes(`{${f}}`) }" :disabled="busy" :aria-label="c('renameInsert', { field: m().renameField[f] })" @click="insert(f)">{{ m().renameField[f] }}</button>
          </div>
          <div class="ren__row">
            <span id="curate-source" class="ren__label">{{ c('renameSource') }}</span>
            <div class="ren__choice" role="group" aria-labelledby="curate-source">
              <button v-for="s in SOURCES" :key="s" type="button" class="btn" :class="{ 'is-chosen': source === s }" :aria-pressed="source === s" :disabled="busy" @click="source = s">{{ m().renameSourceName[s] }}</button>
            </div>
            <label class="ren__check"><input v-model="number" type="checkbox" :disabled="busy" />{{ c('renameNumber') }}</label>
          </div>
          <div v-if="filtered" class="ren__choice" role="group" :aria-label="c('renameTitle')">
            <button type="button" class="btn" :class="{ 'is-chosen': !onlyShown }" :aria-pressed="!onlyShown" :disabled="busy" @click="onlyShown = false">{{ c('exportAll', { n: n(records.length) }) }}</button>
            <button type="button" class="btn" :class="{ 'is-chosen': onlyShown }" :aria-pressed="onlyShown" :disabled="busy" @click="onlyShown = true">{{ c('exportShown', { n: n(shown.length) }) }}</button>
          </div>
        </div>

        <div class="ren__counts" role="status">
          <span class="badge badge--ok"><Check :size="14" aria-hidden="true" />{{ c('renameChanges', { n: n(good.length) }) }}</span>
          <span v-if="bad.length" class="badge badge--danger"><AlertTriangle :size="14" aria-hidden="true" />{{ c('renameRefused', { n: n(bad.length) }) }}</span>
        </div>
        <div class="ren__list" :class="{ 'is-old': planning }">
          <p v-if="!listed.length" class="ren__none">{{ planning ? c('preparing') : c('renameNothing') }}</p>
          <table v-else>
            <thead><tr><th scope="col">{{ c('renameNow') }}</th><th scope="col">{{ c('renameNew') }}</th></tr></thead>
            <tbody>
              <tr v-for="x in listed.slice(0, SHOWN_ROWS)" :key="x.recordId" :class="{ 'is-bad': x.refused }">
                <td>{{ x.from }}</td>
                <td><div><ArrowRight :size="14" aria-hidden="true" /><span>{{ x.to }}<span v-if="x.companions.length" class="badge">{{ c('withRaw') }}</span><strong v-if="x.refused">{{ m().refusal[x.refused] }}</strong></span></div></td>
              </tr>
            </tbody>
          </table>
          <p v-if="listed.length > SHOWN_ROWS" class="ren__none">{{ c('andMore', { n: n(listed.length - SHOWN_ROWS) }) }}</p>
        </div>

        <p v-if="note" class="ren__note" :class="`is-${note.tone}`" role="status"><component :is="note.tone === 'ok' ? Check : AlertTriangle" :size="18" aria-hidden="true" />{{ note.text }}</p>
        <div v-if="changing" class="ren__progress">
          <span class="text-meta">{{ m().changing[changing.kind] }} {{ c('progress', { done: n(changing.done), total: n(changing.total) }) }}</span>
          <div class="ren__track" role="progressbar" aria-valuemin="0" :aria-valuenow="changing.done" :aria-valuemax="changing.total" :aria-label="m().changing[changing.kind]"><div class="progress-fill" :style="{ width: `${(100 * changing.done) / Math.max(1, changing.total)}%` }" /></div>
        </div>

        <div v-if="writable" class="ren__foot">
          <button v-if="undoable.renamed" type="button" class="btn" :disabled="busy || changing !== null || recovery !== null" @click="undo"><Undo2 :size="18" aria-hidden="true" />{{ c('renameUndo') }}</button>
          <button type="button" class="btn btn--primary" :disabled="busy || planning || !good.length || changing !== null || recovery !== null" @click="apply"><PencilLine :size="18" aria-hidden="true" />{{ c('renameApply', { photos: countPhotos(good.length) }) }}</button>
        </div>
        <div v-else class="ren__zip">
          <p>{{ c('renameReadOnly') }}</p>
          <div class="ren__foot">
            <label class="ren__check"><input v-model="withOriginals" type="checkbox" :disabled="busy" />{{ c('renameOriginals') }}</label>
            <button type="button" class="btn btn--primary" :disabled="busy || planning" @click="saveZip"><FileArchive :size="18" aria-hidden="true" />{{ busy ? c('zipSaving', { i: n(part) }) : c('zipSave') }}</button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.ren-back {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: grid;
  place-items: center;
  padding: var(--space-4);
  background-color: var(--scrim);
}
.ren {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  width: min(840px, 100%);
  max-height: 100%;
  overflow-y: auto;
  border-radius: var(--radius-dialog);
}
.ren__head,
.ren__row,
.ren__foot,
.ren__counts,
.ren__note {
  display: flex;
  align-items: center;
  gap: var(--space-2) var(--space-3);
}
.ren__head {
  justify-content: space-between;
}
.ren__form {
  display: grid;
  gap: var(--space-2);
}
.ren__label {
  font-weight: 600;
}
.ren__input {
  width: 100%;
  min-height: var(--touch-target);
  padding: 0 var(--space-3);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font: 500 var(--text-control) / var(--lh-control) var(--font-mono);
}
.ren__fields,
.ren__choice {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.ren__field {
  min-height: 32px;
  padding: 4px var(--space-3);
  border: 1px solid var(--border-control);
  border-radius: 16px;
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font: 500 var(--text-meta) / var(--lh-meta) var(--font-sans);
  cursor: pointer;
}
.ren__field:hover {
  background-color: var(--bg-recessed);
}
.ren__field.is-used {
  border-color: var(--accent-primary);
  color: var(--accent-primary);
}
.ren__row {
  flex-wrap: wrap;
}
.ren__check {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch-target);
  cursor: pointer;
}
.ren__check input {
  width: 20px;
  height: 20px;
  accent-color: var(--accent-primary);
}
.ren__list {
  flex: 1 1 auto;
  min-height: 120px;
  max-height: 320px;
  overflow: auto;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  transition: opacity var(--motion-fast) linear;
}
.ren__list.is-old {
  opacity: 0.6;
}
.ren__none {
  margin: 0;
  padding: var(--space-3);
  color: var(--ink-secondary);
}
.ren__list table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-control);
  line-height: var(--lh-control);
}
.ren__list th:first-child {
  width: 40%;
}
.ren__list th,
.ren__list td {
  padding: 6px var(--space-3);
  text-align: left;
  vertical-align: top;
  overflow-wrap: anywhere;
}
.ren__list th {
  position: sticky;
  top: 0;
  background-color: var(--bg-recessed);
  color: var(--ink-secondary);
  font-size: var(--text-meta);
}
.ren__list tr + tr td {
  border-top: 1px solid var(--border-subtle);
}
.ren__list td:first-child {
  color: var(--ink-secondary);
}
.ren__list td div {
  display: flex;
  gap: var(--space-2);
}
.ren__list td svg {
  flex-shrink: 0;
  margin-top: 3px;
  color: var(--ink-muted);
}
.ren__list .badge {
  margin-left: var(--space-2);
}
.ren__list strong {
  display: block;
  color: var(--semantic-danger);
}
.ren__list .is-bad td:first-child {
  box-shadow: inset 4px 0 0 0 var(--semantic-danger);
}
.ren__note {
  margin: 0;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.ren__note.is-ok {
  color: var(--semantic-ok);
}
.ren__note.is-warn {
  color: var(--semantic-warn);
}
.ren__track {
  height: 8px;
  margin-top: 4px;
  border: 1px solid var(--border-control);
  border-radius: 4px;
  background-color: var(--bg-recessed);
  overflow: hidden;
}
.ren__foot {
  flex-wrap: wrap;
  justify-content: flex-end;
}
.ren__zip .ren__foot {
  justify-content: space-between;
}
.ren__zip p {
  margin: 0 0 var(--space-1);
  color: var(--ink-secondary);
}
</style>
