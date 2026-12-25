<script setup lang="ts">
import { computed, onActivated, onDeactivated, onMounted, ref, watch } from 'vue'
import { AlertTriangle, ArrowDownUp, ArrowLeft, Boxes, CheckCircle2, Cpu, Download, FolderOpen, FolderSync, Pause, PencilLine, Play, RotateCw, Save, Search, SlidersHorizontal, Table2, Undo2, X } from 'lucide-vue-next'
import { navigateTo } from '../lib/appState'
import CuratePackDrawer from './components/CuratePackDrawer.vue'
import ExportModal from './components/ExportModal.vue'
import InspectorPanel from './components/InspectorPanel.vue'
import RenameModal from './components/RenameModal.vue'
import SpecimenGrid from './components/SpecimenGrid.vue'
import StartScreen from './components/StartScreen.vue'
import StepsPanel from './components/StepsPanel.vue'
import { useCurateI18n } from './i18n'
import { createCurateOfflineCache } from './io/curateOfflineCache'
import { canPickFolder, filesFromInput, pickFolder, type OpenedFolder } from './io/folderAccess'
import type { MutationResult } from './io/fileMutations'
import { createCurateStore, type CurateStore, type FileChangeError } from './store/curateStore'
import type { CurateSession, TriageFilter, TriageSort } from './types'

const props = defineProps<{ store?: CurateStore }>()
const store = props.store ?? createCurateStore()
const { session, records, counts, filter, sort, search, shown, batch, pendingIds, hasModel, connected, saveFailed, opening, saved, changing, recovery, undoable, suggested } = store
const { c, m, n, countPhotos } = useCurateI18n()

const FILTERS: TriageFilter[] = ['all', 'review', 'mismatch', 'duplicates', 'qc', 'unrotated']
const SORTS: TriageSort[] = ['name', 'issues', 'taxon', 'date']

type Notice = { tone: 'ok' | 'warn'; text: string; items?: string[]; undo?: () => void }
const notice = ref<Notice | null>(null)
const inspecting = ref<{ ids: string[]; start: string } | null>(null)
const exporting = ref(false)
const renaming = ref(false)
const showModels = ref(false)
const showSteps = ref(false)
function closeDialogs(): void { inspecting.value = null; exporting.value = false; renaming.value = false; showModels.value = false }
const tableInput = ref<HTMLInputElement | null>(null)
const againInput = ref<HTMLInputElement | null>(null)
/** The workbench stays in memory while another tab is open. Its dialogs must not. */
const active = ref(true)
onActivated(() => { active.value = true })
onDeactivated(() => { active.value = false; closeDialogs() })

const name = computed(() => (session.value?.mode === 'demo' ? c('demoName') : session.value?.name || c('untitled')))
const reviewed = computed(() => records.value.filter((r) => r.review.status !== 'pending').length)
const offline = computed(() => session.value !== null && session.value.mode !== 'demo' && connected.value === 0)

onMounted(() => {
  void store.loadSaved()
  void store.packs.refresh().catch(() => {})
  if (!import.meta.env.DEV) {
    createCurateOfflineCache({ runningUrl: import.meta.url }).sync().then(() => store.loadRings()).catch((err) => console.warn('Curate is not saved for offline use yet', err))
  }
})
watch(() => session.value?.id, closeDialogs)

const warn = (text: string) => { notice.value = { tone: 'warn', text } }
async function guard(work: () => Promise<unknown>): Promise<void> {
  notice.value = null
  try { await work() } catch (err) { console.warn(err); warn(c('openFailed')) }
}
async function openFiles(src: OpenedFolder | null): Promise<void> {
  if (src && !(await store.openFolder(src))) warn(c('noPhotos'))
}
const pick = () => guard(async () => openFiles(await pickFolder()))
const demo = () => guard(store.openDemo)
const resume = (s: CurateSession) => guard(() => store.resume(s))
const leave = () => guard(store.closeSession)

function showReconnect(res: { missing: string[]; added: number }): void {
  const added = res.added ? ` ${c('added', { n: n(res.added) })}` : ''
  notice.value = res.missing.length
    ? { tone: 'warn', text: `${c('reconnected')}${added} ${c('missing', { n: n(res.missing.length) })}`, items: res.missing }
    : { tone: 'ok', text: c('reconnected') + added }
}
const reconnect = () => guard(async () => {
  if (session.value?.handle) {
    const res = await store.reconnectSaved()
    return res ? showReconnect(res) : warn(c('denied'))
  }
  if (!canPickFolder()) return againInput.value?.click()
  const src = await pickFolder()
  if (src) showReconnect(await store.reconnect(src))
})
function again(e: Event): void {
  const input = e.target as HTMLInputElement
  const src = input.files?.length ? filesFromInput(input.files) : null
  input.value = ''
  if (src) void guard(async () => showReconnect(await store.reconnect(src)))
}

async function importTable(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  const res = await file.text().then(store.importTable, () => null)
  input.value = ''
  if (!res) warn(c('importBad'))
  else if (!res.matched) warn(c('importNone'))
  else notice.value = { tone: res.unmatched ? 'warn' : 'ok', text: [c('importDone', { n: n(res.matched) }), res.unmatched ? c('importLeft', { n: n(res.unmatched) }) : ''].join(' ').trim() }
}

// ---- changes to files ----
const busyFiles = computed(() => changing.value !== null)
/** Runs a change and says how it went. Returns the result only when the browser allowed the change. */
async function changeFiles<T extends { failed: MutationResult['failed'] }>(job: () => Promise<T | FileChangeError>, say: (out: T) => string): Promise<T | null> {
  notice.value = null
  try {
    const out = await job()
    if (out === 'denied' || out === 'readOnly') { warn(c('changeDenied')); return null }
    const done = out as T
    const bad = done.failed.map((f) => f.name)
    notice.value = bad.length
      ? { tone: 'warn', text: `${say(done)} ${c('notChanged', { n: n(bad.length) })}`.trim(), items: bad }
      : { tone: 'ok', text: say(done) }
    return done
  } catch (err) {
    console.warn('Curate could not change the files', err)
    warn(c('renameFailed'))
    return null
  }
}
const recovered = computed(() => recovery.value?.checks.filter((x) => x.state === 'completed').length ?? 0)
const recover = (how: 'finish' | 'rollback') => changeFiles(() => store.recover(how), (o) => c(how === 'finish' ? 'renameDone' : 'renameUndone', { n: n(o.done) }))
const leaveFiles = () => guard(async () => { if ((await store.abandonRecovery()) === 'denied') warn(c('changeDenied')) })

const turned = computed(() => (connected.value ? records.value : []).filter((r) => r.rotation && !r.exportOnlyRotation && store.fileOf(r.id)).length)
const canWrite = computed(() => session.value?.mode === 'handle')
const showTurns = computed(() => (canWrite.value && turned.value > 0) || (filter.value === 'unrotated' && (suggested.value.length > 0 || undoable.value.rotated > 0)))
async function saveTurns(): Promise<void> {
  const out = await changeFiles(() => store.applyRotations(), (o) => [c('turnsSaved', { n: n(o.rotated.length) }), o.untagged.length ? c('turnsNoTag', { n: n(o.untagged.length) }) : ''].join(' ').trim())
  if (out?.rotated.length && notice.value) notice.value = { ...notice.value, undo: undoTurns }
}
const undoTurns = () => void changeFiles(store.undoRotations, (o) => c('turnsUndone', { n: n(o.done) }))

function inspect(id: string): void {
  const ids = shown.value.map((r) => r.id)
  inspecting.value = { ids: ids.includes(id) ? ids : [id, ...ids], start: id }
}
function closeInspector(id: string): void {
  inspecting.value = null
  // Brings the card last looked at back into view.
  setTimeout(() => {
    const card = [...document.querySelectorAll<HTMLElement>('.spec-card')].find((el) => el.dataset.id === id)
    card?.scrollIntoView?.({ block: 'nearest' })
  })
}
</script>

<template>
  <div class="curate">
    <div v-if="saveFailed" class="card card--danger curate__notice" role="alert"><AlertTriangle :size="20" aria-hidden="true" /><p>{{ c('saveFailed') }}</p></div>
    <div v-if="notice" class="card curate__notice" :class="`card--${notice.tone}`" role="status">
      <component :is="notice.tone === 'ok' ? CheckCircle2 : AlertTriangle" :size="20" :class="`curate__${notice.tone}`" aria-hidden="true" />
      <p>{{ notice.text }}<template v-if="notice.items"> {{ notice.items.slice(0, 5).join(', ') }}<template v-if="notice.items.length > 5"> {{ c('andMore', { n: n(notice.items.length - 5) }) }}</template></template></p>
      <button v-if="notice.undo" type="button" class="btn" :disabled="busyFiles" @click="notice.undo()"><Undo2 :size="18" aria-hidden="true" />{{ c('undo') }}</button>
      <button type="button" class="icon-btn" :aria-label="c('dismiss')" @click="notice = null"><X :size="18" aria-hidden="true" /></button>
    </div>

    <StartScreen v-if="!session" :saved="saved" :busy="opening" @pick="pick" @files="(f) => guard(() => openFiles(f))" @demo="demo" @models="showModels = true" @resume="resume" @remove="store.deleteSaved" @fail="warn(c('openFailed'))" />

    <template v-else>
      <div class="curate__bar">
        <div class="curate__top">
          <button type="button" class="icon-btn" :aria-label="c('allSessions')" :title="c('allSessions')" @click="leave"><ArrowLeft :size="20" aria-hidden="true" /></button>
          <div class="curate__folder">
            <h1 class="text-section">{{ name }}</h1>
            <span class="text-meta">{{ countPhotos(records.length) }}<template v-if="reviewed"> · {{ c('reviewed', { n: n(reviewed) }) }}</template></span>
          </div>

          <div v-if="changing" class="curate__run" role="group" :aria-label="m().changing[changing.kind]">
            <span class="curate__run-text text-meta">{{ m().changing[changing.kind] }} <span class="curate__num">{{ c('progress', { done: n(changing.done), total: n(changing.total) }) }}</span></span>
            <div class="curate__track" role="progressbar" :aria-valuenow="changing.done" aria-valuemin="0" :aria-valuemax="changing.total" :aria-label="m().changing[changing.kind]"><div class="progress-fill" :style="{ width: `${(100 * changing.done) / Math.max(1, changing.total)}%` }" /></div>
          </div>
          <div v-else-if="batch.state !== 'idle'" class="curate__run" role="group" :aria-label="c('running')">
            <span class="curate__run-text text-meta">{{ batch.state === 'paused' ? c('paused') : c('running') }} <span class="curate__num">{{ c('progress', { done: n(batch.done), total: n(batch.total) }) }}</span></span>
            <div class="curate__track" role="progressbar" :aria-valuenow="batch.done" aria-valuemin="0" :aria-valuemax="batch.total" :aria-label="c('running')"><div class="progress-fill" :style="{ width: `${(100 * batch.done) / Math.max(1, batch.total)}%` }" /></div>
            <button v-if="batch.state === 'running'" type="button" class="btn" @click="store.pause"><Pause :size="18" aria-hidden="true" />{{ c('pause') }}</button>
            <button v-else type="button" class="btn" @click="store.resumeBatch"><Play :size="18" aria-hidden="true" />{{ c('resume') }}</button>
            <button type="button" class="icon-btn" :aria-label="c('cancel')" :title="c('cancel')" @click="store.cancelBatch"><X :size="18" aria-hidden="true" /></button>
          </div>
          <template v-else>
            <button v-if="pendingIds.length" type="button" class="btn btn--primary" @click="store.runBatch()"><Play :size="18" aria-hidden="true" />{{ c(hasModel || session.mode === 'demo' ? 'run' : 'runChecks', { photos: countPhotos(pendingIds.length) }) }}</button>
            <button v-if="!hasModel && session.mode !== 'demo'" type="button" class="btn" :title="c('getModelHint')" @click="navigateTo('packs')"><Cpu :size="18" aria-hidden="true" />{{ c('getModel') }}</button>
          </template>
          <button type="button" class="btn" :class="{ 'is-chosen': showSteps }" :aria-expanded="showSteps" data-open="steps" @click="showSteps = !showSteps"><SlidersHorizontal :size="18" aria-hidden="true" />{{ c('steps') }}</button>
          <button type="button" class="btn" data-open="models" @click="showModels = true"><Boxes :size="18" aria-hidden="true" />{{ c('models') }}</button>
          <button type="button" class="btn" @click="tableInput?.click()"><Table2 :size="18" aria-hidden="true" />{{ c('importTable') }}</button>
          <button type="button" class="btn" data-open="rename" :disabled="busyFiles" @click="renaming = true"><PencilLine :size="18" aria-hidden="true" />{{ c('rename') }}</button>
          <button type="button" class="btn" @click="exporting = true"><Download :size="18" aria-hidden="true" />{{ c('export') }}</button>
          <input ref="tableInput" type="file" accept=".csv,.tsv,.txt,.json" hidden @change="importTable" />
        </div>

        <StepsPanel v-if="showSteps" :store="store" @models="showModels = true" @core="navigateTo('packs')" />

        <div v-if="recovery" class="curate__reconnect" role="alert" data-notice="recovery">
          <AlertTriangle :size="20" class="curate__warn" aria-hidden="true" />
          <p>
            <strong>{{ c('recoveryTitle') }}</strong>{{ ' ' }}
            <template v-if="recovery.conflicts.length"> {{ c('recoveryConflict', { n: n(recovery.conflicts.length) }) }} {{ recovery.conflicts.slice(0, 5).join(', ') }}<template v-if="recovery.conflicts.length > 5"> {{ c('andMore', { n: n(recovery.conflicts.length - 5) }) }}</template></template>
            <template v-else> {{ c('recoveryText', { done: n(recovered), total: n(recovery.checks.length) }) }}</template>
          </p>
          <button v-if="recovery.conflicts.length" type="button" class="btn" :disabled="busyFiles" @click="leaveFiles">{{ c('recoveryLeave') }}</button>
          <template v-else>
            <button type="button" class="btn" :disabled="busyFiles" @click="recover('rollback')"><Undo2 :size="18" aria-hidden="true" />{{ c('recoveryBack') }}</button>
            <button type="button" class="btn btn--primary" :disabled="busyFiles" @click="recover('finish')">{{ c('recoveryFinish') }}</button>
          </template>
        </div>

        <div v-if="showTurns" class="curate__turns fact-box" data-notice="turns">
          <RotateCw :size="20" aria-hidden="true" />
          <p>{{ turned ? c('turnsWaiting', { n: n(turned) }) : '' }}</p>
          <button v-if="suggested.length" type="button" class="btn" @click="store.acceptTurns()">{{ c('turnsUpright', { n: countPhotos(suggested.length) }) }}</button>
          <button v-if="undoable.rotated" type="button" class="btn" :disabled="busyFiles || recovery !== null" @click="undoTurns"><Undo2 :size="18" aria-hidden="true" />{{ c('turnsUndo', { n: n(undoable.rotated) }) }}</button>
          <button v-if="canWrite && turned" type="button" class="btn btn--primary" :disabled="busyFiles || recovery !== null" @click="saveTurns"><Save :size="18" aria-hidden="true" />{{ c('turnsSave') }}</button>
        </div>

        <div v-if="offline" class="curate__reconnect">
          <FolderSync :size="20" class="curate__warn" aria-hidden="true" />
          <p><strong>{{ c('reconnectTitle') }}.</strong> {{ c(session.handle ? 'reconnectHint' : 'repickHint') }}</p>
          <button type="button" class="btn" @click="reconnect"><FolderOpen :size="18" aria-hidden="true" />{{ session.handle ? c('reconnect', { name }) : c('chooseFolderAgain') }}</button>
          <input ref="againInput" type="file" webkitdirectory multiple hidden @change="again" />
        </div>

        <div class="curate__find">
          <div class="curate__chips" role="group" :aria-label="c('filters')">
            <button v-for="f in FILTERS" :key="f" type="button" class="pill-btn curate__chip" :class="{ 'is-on': filter === f }" :aria-pressed="filter === f" @click="filter = f">
              {{ m().filter[f] }}<span class="curate__count" :class="counts[f] ? `curate__count--${f}` : ''">{{ n(counts[f]) }}</span>
            </button>
          </div>
          <div class="curate__search">
            <Search :size="18" aria-hidden="true" />
            <input v-model="search" type="search" :placeholder="`${c('search')}…`" :aria-label="c('search')" />
          </div>
          <label class="curate__sort" :title="c('sort')"><ArrowDownUp :size="18" aria-hidden="true" />
            <select v-model="sort" :aria-label="c('sort')"><option v-for="s in SORTS" :key="s" :value="s">{{ m().sortBy[s] }}</option></select>
          </label>
        </div>
      </div>

      <SpecimenGrid v-if="shown.length" :store="store" @open="inspect" />
      <div v-else class="curate__empty">
        <p>{{ search.trim() ? c('nothingFound', { q: search.trim() }) : c('nothingShown') }}</p>
        <button type="button" class="btn" @click="filter = 'all'; search = ''">{{ c('showAll') }}</button>
      </div>

      <InspectorPanel v-if="inspecting && active" :store="store" :ids="inspecting.ids" :start="inspecting.start" @close="closeInspector" />
      <ExportModal v-if="exporting && active" :store="store" :name="name" @close="exporting = false" />
      <RenameModal v-if="renaming && active" :store="store" @close="renaming = false" />
    </template>
    <CuratePackDrawer v-if="showModels && active" :store="store" @close="showModels = false" />
  </div>
</template>

<style scoped>
.curate__notice {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin: var(--space-2) 0;
  padding: var(--space-2) var(--space-3);
}
.curate__notice p,
.curate__reconnect p,
.curate__turns p {
  flex: 1;
  margin: 0;
  overflow-wrap: anywhere;
}
.curate__notice > svg,
.curate__reconnect > svg {
  flex-shrink: 0;
}
.curate__ok {
  color: var(--semantic-ok);
}
.curate__warn {
  color: var(--semantic-warn);
}
.curate__bar {
  position: sticky;
  top: var(--header-height-desktop);
  z-index: 20;
  margin: 0 calc(-1 * var(--gutter-desktop)) var(--space-4);
  padding: var(--space-2) var(--gutter-desktop) var(--space-3);
  background-color: var(--bg-canvas);
  border-bottom: 1px solid var(--border-subtle);
}
.curate__top,
.curate__find,
.curate__reconnect,
.curate__turns {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.curate__folder {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--space-3);
}
.curate__folder h1 {
  overflow-wrap: anywhere;
}
.curate__run {
  display: grid;
  grid-template-columns: 200px auto auto;
  align-items: center;
  gap: 0 var(--space-2);
}
.curate__run-text {
  grid-area: 1 / 1;
  align-self: start;
  padding-top: 4px;
}
.curate__num {
  font-variant-numeric: tabular-nums;
}
.curate__track {
  grid-area: 1 / 1;
  align-self: end;
  height: 8px;
  margin-bottom: 8px;
  border: 1px solid var(--border-control);
  border-radius: 4px;
  background-color: var(--bg-recessed);
  overflow: hidden;
}
.curate__track .progress-fill {
  transition: width var(--motion-fast) linear;
}
.curate__reconnect {
  margin-top: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--semantic-warn);
  border-radius: var(--radius-card);
  background-color: var(--bg-warn-tint);
}
.curate__turns {
  margin-top: var(--space-2);
  padding: var(--space-2) var(--space-3);
}
.curate__turns > svg {
  flex-shrink: 0;
  color: var(--accent-primary);
}
.curate__find {
  margin-top: var(--space-2);
}
.curate__chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.curate__chip {
  padding: var(--space-1) var(--space-2) var(--space-1) var(--space-3);
  white-space: nowrap;
}
.curate__chip:hover {
  background-color: var(--bg-recessed);
}
.curate__chip.is-on {
  border: 2px solid var(--accent-primary);
  color: var(--accent-primary);
  font-weight: 700;
}
.curate__count {
  min-width: 26px;
  padding: 2px 7px;
  border: 1px solid var(--border-subtle);
  border-radius: 13px;
  background-color: var(--bg-recessed);
  color: var(--ink-primary);
  font-size: var(--text-meta);
  line-height: var(--lh-meta);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  text-align: center;
}
.curate__count--mismatch {
  border-color: var(--semantic-danger);
  color: var(--semantic-danger);
}
.curate__count--qc,
.curate__count--review {
  border-color: var(--semantic-warn);
  color: var(--semantic-warn);
}
.curate__search {
  position: relative;
  flex: 1 1 180px;
  min-width: 140px;
}
.curate__search svg {
  position: absolute;
  left: 12px;
  top: 13px;
  color: var(--ink-muted);
  pointer-events: none;
}
.curate__search input,
.curate__sort select {
  width: 100%;
  min-height: var(--touch-target);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font: 400 var(--text-control) / var(--lh-control) var(--font-sans);
}
.curate__search input {
  padding: 0 var(--space-2) 0 38px;
  text-overflow: ellipsis;
}
.curate__search input::placeholder {
  color: var(--ink-muted);
  opacity: 1;
}
.curate__sort {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.curate__sort select {
  width: auto;
  padding: 0 var(--space-2);
}
.curate__empty {
  display: grid;
  justify-items: center;
  gap: var(--space-3);
  padding: var(--space-7) var(--space-4);
  color: var(--ink-secondary);
}
.curate__empty p {
  margin: 0;
}
@media (max-width: 999px) {
  .curate__bar {
    position: static;
    margin-inline: 0;
    padding-inline: 0;
  }
  .curate__top,
  .curate__find,
  .curate__reconnect,
  .curate__turns {
    flex-wrap: wrap;
  }
  .curate__folder {
    flex-basis: calc(100% - 60px);
  }
  .curate__run {
    flex-basis: 100%;
    grid-template-columns: 1fr auto auto;
  }
}
@media (max-width: 767px) {
  .curate__chips {
    flex-wrap: nowrap;
    overflow-x: auto;
    margin-inline: calc(-1 * var(--gutter-phone));
    padding: 3px var(--gutter-phone);
  }
  .curate__chip {
    flex-shrink: 0;
  }
}
</style>
