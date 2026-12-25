<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { AlertTriangle, ArrowLeft, Check, ChevronLeft, ChevronRight, Crosshair, Flag, Info, RotateCcw, RotateCw, Save, Undo2 } from 'lucide-vue-next'
import { useDialogLayer } from '../../lib/ui/focusTrap'
import { useCurateI18n } from '../i18n'
import { labelVerdict, openConflicts } from '../pipeline/curateBatch'
import { scaleOf } from '../pipeline/morphometrics'
import { verifiedSpecies } from '../pipeline/museumSex'
import type { CurateStore } from '../store/curateStore'
import type { ScaleCaliper, SpecimenRecord } from '../types'
import LabelCrop from './LabelCrop.vue'
import PhotoStage from './PhotoStage.vue'
import { DEFAULT_LAYERS, type StageLayers } from './stageGeometry'
import TaxonPicker from './TaxonPicker.vue'

const props = defineProps<{ store: CurateStore; ids: readonly string[]; start: string }>()
const emit = defineEmits<{ close: [id: string] }>()
const { c, m, pct, day, measured } = useCurateI18n()

/** The list as it was on opening. A decision can take a photo out of the filter without moving the view. */
const list = ref([...props.ids])
const id = ref(props.start)
const record = computed(() => props.store.byId.value.get(id.value)!)
const at = computed(() => list.value.indexOf(id.value))

const root = ref<HTMLElement | null>(null)
const backBtn = ref<HTMLElement | null>(null)
const close = () => emit('close', id.value)
const { onKeydown: trapTab } = useDialogLayer(ref(true), close, root, backBtn)

function go(step: number): void {
  const next = list.value[at.value + step]
  if (next) id.value = next
}
function jump(to: string): void {
  if (!list.value.includes(to)) list.value.splice(at.value + 1, 0, to)
  id.value = to
}

const alike = computed(() => {
  const g = record.value.duplicateGroup
  return g ? props.store.records.value.filter((r) => r.duplicateGroup === g && r.id !== id.value) : []
})
const partner = computed(() => (record.value.dvPartner ? props.store.byId.value.get(record.value.dvPartner) : undefined))
const related = computed(() => [
  ...(partner.value ? [{ r: partner.value, text: partner.value.recorded.side ? m().sideName[partner.value.recorded.side] : c('pair') }] : []),
  ...alike.value.map((r) => ({ r, text: c('alike') })),
])
/** On a wide screen the label lies next to the photo it was read from. A phone has no room there. */
const wideScreen = typeof matchMedia === 'function' ? matchMedia('(min-width: 1000px)') : null
const wide = ref(wideScreen?.matches ?? false)
const onWidth = () => { wide.value = wideScreen!.matches }
wideScreen?.addEventListener('change', onWidth)
onBeforeUnmount(() => wideScreen?.removeEventListener('change', onWidth))
const below = computed(() => related.value.length > 0 || (wide.value && record.value.ocr !== null))
watch([id, related], () => {
  for (const x of [id.value, list.value[at.value + 1], list.value[at.value - 1], ...related.value.slice(0, 8).map((r) => r.r.id)]) {
    if (x) void props.store.ensureThumb(x, () => false)
  }
}, { immediate: true })

const prediction = computed(() => {
  const ai = record.value.ai
  if (!ai) return null
  const name = ai.species ?? ai.genus
  return { name, p: ai.species ? ai.top.find((t) => t.name === ai.species)?.p ?? ai.top[0]?.p ?? 0 : ai.genusP }
})
const verdict = computed(() => {
  const v = labelVerdict(record.value, props.store.known)
  if (!v) return null
  if (v === 'disagree') return { tone: 'is-bad', card: 'card--danger', icon: AlertTriangle, text: c('disagree') }
  return v === 'agree' ? { tone: 'is-good', card: 'card--ok', icon: Check, text: c('agree') } : { tone: 'is-neutral', card: '', icon: Info, text: m().verdict[v] }
})
const disagrees = computed(() => verdict.value?.tone === 'is-bad')
const labelName = computed(() => record.value.recorded.scientificName || record.value.ocr?.scientificName?.value)
const sexOpen = computed(() => openConflicts(record.value).includes('sex'))
const options = computed(() => record.value.ai?.top.filter((t) => t.name !== prediction.value?.name && t.p >= 0.005) ?? [])
const status = computed(() => record.value.review.status)

const keep = () => props.store.keepLabel(id.value)
const accept = () => props.store.acceptAi(id.value)
const flag = () => props.store.toggleFlag(id.value)
function choose(taxon: string): void {
  props.store.setTaxon(id.value, taxon)
  void nextTick(() => root.value?.focus())
}

// ---- turns ----
const turnBy = (deg: number) => props.store.rotate(id.value, deg)
const proposed = computed(() => (record.value.rotation ? 0 : record.value.suggestedTurn?.turn ?? 0))
const changeNote = ref('')
watch(id, () => { changeNote.value = '' })
async function saveTurn(): Promise<void> {
  changeNote.value = ''
  const out = await props.store.applyRotations([id.value]).catch(() => null)
  if (out === 'denied') changeNote.value = c('changeDenied')
  else if (!out || (typeof out === 'object' && 'failed' in out && (out.failed as unknown[]).length)) changeNote.value = c('changeFailed')
}
const canWrite = computed(() => props.store.session.value?.mode === 'handle')

// ---- sex ----
const verified = computed(() => Boolean(verifiedSpecies(record.value)))
const sexNote = computed(() => {
  const s = record.value.museumSex
  if (s?.tier === 'Estimated' && s.sex) return `${m().sexName[s.sex]} ${pct(s.confidence ?? 0)}`
  return s?.reason && s.reason !== 'unverified' ? c('noEstimate') : ''
})

// ---- measures ----
/** Stays as chosen while going from photo to photo. */
const layers = reactive<StageLayers>({ ...DEFAULT_LAYERS })
const scale = computed(() => scaleOf(record.value))
const areas = computed(() => measured.areas(record.value))
/** A photo with both says whether a tick of 1 mm fits the card, which is what the curator has to decide. */
const both = computed(() => Boolean(record.value.morphometrics?.ruler && record.value.colorCard))
const othersConfirmed = computed(() => props.store.records.value.some((r) => r.scaleConfirmed && r.id !== id.value))
const LENGTHS = [10, 20]
const mm = ref(10)
watch(id, () => { mm.value = record.value.scaleCaliper?.mm ?? mm.value }, { immediate: true })
const setLine = (line: ScaleCaliper | null) => props.store.setCaliper(id.value, line)
function setLength(value: number): void {
  if (!(value > 0 && value <= 10_000)) return
  mm.value = value
  if (record.value.scaleCaliper) setLine({ ...record.value.scaleCaliper, mm: value })
}
const measures = computed(() => ({
  transparency: measured.transparency(record.value), colorError: measured.colorError(record.value), ring: measured.ring(record.value), rings: measured.rings(record.value),
  burnt: Boolean(record.value.colorCard && record.value.colorCard.highlightClipped),
}))
const hasScaleRow = computed(() => scale.value.method !== null || (areas.value.length > 0 && !layers.caliper))
const hasMeasures = computed(() => Boolean(areas.value.length || scale.value.method || layers.caliper || Object.values(measures.value).some(Boolean)))

const editing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
function onKey(e: KeyboardEvent): void {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat && !e.key.startsWith('Arrow') || editing(e.target)) return
  const act = { r: () => turnBy(e.shiftKey ? -90 : 90), a: accept, k: keep, f: flag,
    m: () => { layers.masks = !layers.masks }, c: () => { layers.colors = !layers.colors }, arrowleft: () => go(-1), arrowright: () => go(1) }[e.key.toLowerCase()]
  if (!act) return
  e.preventDefault()
  act()
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

const problems = (r: SpecimenRecord) => [...(r.problem ? [c('unreadable')] : []), ...(r.qc?.issues.filter((i) => i !== 'cardClipped').map((i) => m().issue[i]) ?? [])]
const facts = computed(() => {
  const { recorded: r, exif } = record.value
  const camera = exif && (exif.model.startsWith(exif.make) ? exif.model : `${exif.make} ${exif.model}`).trim()
  return [
    [c('sex'), r.sex && m().sexName[r.sex]],
    [c('side'), r.side && m().sideName[r.side]],
    [c('locality'), r.locality],
    [c('collector'), r.recordedBy],
    [c('collected'), r.eventDate && day(r.eventDate)],
    [c('taken'), exif?.takenAt && day(exif.takenAt)],
    [c('camera'), camera],
    [c('gps'), exif?.gps && `${exif.gps.lat.toFixed(4)}, ${exif.gps.lon.toFixed(4)}`],
  ].filter((f): f is [string, string] => Boolean(f[1]))
})
/** The table above already names the species of this decision, and marks it. */
const named = computed(() => record.value.review.taxon === (status.value === 'accepted_ai' ? prediction.value?.name : status.value === 'kept_label' && labelName.value))
const title = computed(() => record.value.recorded.catalogNumber || record.value.fileName)
</script>

<template>
  <Teleport to="body">
    <section ref="root" class="insp" :class="{ 'has-below': below }" role="dialog" aria-modal="true" tabindex="-1" :aria-label="title" @keydown="trapTab">
      <header class="insp__head">
        <button ref="backBtn" type="button" class="btn" @click="close"><ArrowLeft :size="18" aria-hidden="true" /><span class="insp__back">{{ c('back') }}</span></button>
        <div class="insp__title">
          <h2 class="text-section">{{ title }}</h2>
          <span v-if="title !== record.fileName || record.companions.length" class="text-meta">
            {{ title !== record.fileName ? record.fileName : '' }} {{ record.companions.length ? c('withRaw') : '' }}
          </span>
        </div>
        <button type="button" class="btn insp__nav" :disabled="at <= 0" :aria-label="c('previous')" :title="c('previous')" @click="go(-1)">
          <ChevronLeft :size="20" aria-hidden="true" /><kbd>←</kbd>
        </button>
        <button type="button" class="btn insp__nav" :disabled="at >= list.length - 1" :aria-label="c('next')" :title="c('next')" @click="go(1)">
          <kbd>→</kbd><ChevronRight :size="20" aria-hidden="true" />
        </button>
      </header>

      <PhotoStage class="insp__photo" :layers="layers" :record="record" :file="store.fileOf(id)" :thumb="store.thumbUrls.get(id)" :mm="mm" @update:layers="Object.assign(layers, $event)" @caliper="setLine" />
      <div v-if="below" class="insp__below">
        <div v-if="related.length" class="insp__related">
          <button v-for="x in related" :key="x.r.id" type="button" class="insp__thumb action-tile" :title="x.r.fileName" @click="jump(x.r.id)">
            <span class="insp__thumb-photo"><img v-if="store.thumbUrls.get(x.r.id)" :src="store.thumbUrls.get(x.r.id)" alt="" class="action-tile__img" /></span>
            <span class="insp__thumb-text">{{ x.text }}</span>
          </button>
        </div>
        <LabelCrop v-if="record.ocr && wide" class="insp__label" :record="record" :file="store.fileOf(id)" />
      </div>

      <div class="insp__panel">
        <div class="card insp__verdict" :class="verdict?.card">
          <p v-if="verdict" class="insp__verdict-line" :class="verdict.tone">
            <component :is="verdict.icon" :size="18" :stroke-width="2.5" aria-hidden="true" />{{ verdict.text }}
          </p>
          <table class="insp__compare">
            <thead><tr><th scope="col">{{ c('recorded') }}</th><th scope="col">{{ c('predicted') }}</th></tr></thead>
            <tbody>
              <tr>
                <td :class="{ 'is-pick': status === 'kept_label' }">
                  <span v-if="record.recorded.scientificName" class="taxon-italic insp__name">{{ record.recorded.scientificName }}</span>
                  <template v-else-if="record.ocr?.scientificName">
                    <span class="taxon-italic insp__name" :class="{ 'is-bad': record.ocrMismatch }">{{ record.ocr.scientificName.value }}</span><span class="text-meta">{{ c('onLabel') }}</span>
                  </template>
                  <span v-else class="text-meta">{{ c('noLabel') }}</span>
                </td>
                <td :class="{ 'is-pick': status === 'accepted_ai', 'is-bad': disagrees }">
                  <template v-if="prediction?.name">
                    <span class="taxon-italic insp__name insp__name--ai">{{ prediction.name }}</span>
                    <span class="insp__pct">{{ pct(prediction.p, record.ai?.calibrated) }}</span>
                    <span v-if="record.ai?.lifeStage" class="text-meta">{{ m().immature[record.ai.lifeStage] }}</span>
                  </template>
                  <span v-else class="text-meta">{{ prediction ? c('notSure') : store.hasModel.value || record.problem ? c('notChecked') : c('noModel') }}</span>
                </td>
              </tr>
              <tr class="insp__actions">
                <td><button type="button" class="btn" :class="{ 'is-chosen': status === 'kept_label' }" :aria-pressed="status === 'kept_label'" :disabled="!labelName" @click="keep"><kbd>K</kbd>{{ c('keepLabel') }}</button></td>
                <td><button type="button" class="btn" :class="status === 'accepted_ai' ? 'is-chosen' : prediction?.name && status === 'pending' && 'btn--primary'" :aria-pressed="status === 'accepted_ai'" :disabled="!prediction?.name" @click="accept"><kbd>A</kbd>{{ c('acceptAi') }}</button></td>
              </tr>
            </tbody>
          </table>
          <div v-if="options.length" class="insp__options">
            <span class="fact-box__label">{{ c('alternatives') }}</span>
            <div>
              <button v-for="o in options" :key="o.name" type="button" class="insp__option" @click="choose(o.name)">
                <span class="taxon-italic">{{ o.name }}</span><span>{{ pct(o.p, record.ai?.calibrated) }}</span>
              </button>
            </div>
          </div>
        </div>

        <div class="insp__row">
          <TaxonPicker :key="id" class="insp__picker" :vocab="store.vocab.value" @pick="choose" />
          <button type="button" class="btn" :class="{ 'insp__flagged': record.review.flagged }" :aria-pressed="record.review.flagged" :title="record.review.flagged ? c('unflag') : c('flag')" @click="flag">
            <kbd>F</kbd><Flag :size="18" :fill="record.review.flagged ? 'currentColor' : 'none'" aria-hidden="true" />{{ record.review.flagged ? c('flagged') : c('flag') }}
          </button>
        </div>

        <div class="insp__row">
          <div class="insp__decision" :class="{ 'is-done': status !== 'pending' }" role="status">
            <Check v-if="status !== 'pending'" :size="18" :stroke-width="3" aria-hidden="true" />
            <span class="insp__decided">{{ m().status[status] }}<template v-if="record.review.taxon && !named">: <span class="taxon-italic">{{ record.review.taxon }}</span></template></span>
            <button v-if="status !== 'pending'" type="button" class="insp__undo" @click="store.undoDecision(id)"><Undo2 :size="16" aria-hidden="true" />{{ c('undo') }}</button>
          </div>
          <button type="button" class="btn" :title="`${c('turnLeft')} (Shift+R)`" :aria-label="c('turnLeft')" @click="turnBy(-90)"><RotateCcw :size="18" aria-hidden="true" /></button>
          <button type="button" class="btn" :title="`${c('turnRight')} (R)`" :aria-label="c('turnRight')" @click="turnBy(90)"><kbd>R</kbd><RotateCw :size="18" aria-hidden="true" /></button>
        </div>
        <div v-if="proposed || record.rotation || changeNote" class="insp__row insp__turn" role="group" :aria-label="c('turn')">
          <button v-if="proposed" type="button" class="btn insp__upright" @click="turnBy(proposed)">{{ c('turnUpright', { deg: proposed }) }}</button>
          <template v-else-if="record.rotation">
            <span v-if="record.exportOnlyRotation || !canWrite" class="badge badge--warn">{{ c('turnExportOnly') }}</span>
            <button v-else type="button" class="btn" :disabled="store.changing.value !== null" @click="saveTurn"><Save :size="18" aria-hidden="true" />{{ c('turnSave', { deg: record.rotation }) }}</button>
          </template>
          <span v-if="changeNote" class="text-meta is-bad" role="status">{{ changeNote }}</span>
        </div>

        <label v-if="status === 'accepted_ai'" class="insp__verify">
          <input type="checkbox" :checked="Boolean(record.review.verified)" @change="store.setVerified(id, ($event.target as HTMLInputElement).checked)" />
          <span><strong>{{ c('verified') }}</strong><span v-if="store.packs.states.curate_museum_sex.installed && !verified" class="text-meta">{{ c('verifiedHint') }}</span></span>
        </label>

        <LabelCrop v-if="record.ocr && !wide" :record="record" :file="store.fileOf(id)" />

        <div class="fact-box">
          <div v-if="record.sexMismatch" class="fact-box__row">
            <span class="fact-box__label">{{ c('sex') }}</span>
            <span class="insp__set">
              <span class="badge" :class="sexOpen && 'badge--danger'"><AlertTriangle v-if="sexOpen" :size="14" aria-hidden="true" />{{ c('sexDisagree', { a: m().sexName[record.sexMismatch.recorded], b: m().sexName[record.sexMismatch.predicted] }) }}</span>
              <button type="button" class="btn insp__small" :aria-label="sexOpen ? c('dismissMismatch') : undefined" :title="sexOpen ? c('dismissMismatch') : undefined" @click="store.dismissSexMismatch(id, sexOpen)"><component :is="sexOpen ? Check : Undo2" :size="16" aria-hidden="true" />{{ c(sexOpen ? 'dismissIt' : 'undo') }}</button>
            </span>
          </div>
          <div v-if="sexNote" class="fact-box__row">
            <span class="fact-box__label">{{ c('sexEstimate') }}</span>
            <span class="insp__issues"><span class="fact-box__value">{{ sexNote }}</span><span v-if="record.museumSex?.tier === 'Estimated'" class="badge badge--warn">{{ c('provisional') }}</span></span>
          </div>
          <div v-if="record.attributes && record.attributes.side !== 'unsure' && !record.recorded.side" class="fact-box__row">
            <span class="fact-box__label">{{ c('sideSeen') }}</span><span class="fact-box__value insp__fact">{{ record.attributes.side === 'mixed' ? c('sideMixed') : m().sideName[record.attributes.side] }}</span>
          </div>
          <div v-if="problems(record).length || !record.qc?.issues.length" class="fact-box__row">
            <span class="fact-box__label">{{ c('checks') }}</span>
            <span class="insp__issues">
              <span v-for="p in problems(record)" :key="p" class="badge badge--warn">{{ p }}</span>
              <span v-if="record.qc && !record.problem && !record.qc.issues.length" class="badge badge--ok"><Check :size="14" aria-hidden="true" />{{ c('goodPhoto') }}</span>
              <span v-if="!record.qc && !record.problem" class="text-meta">{{ c('notChecked') }}</span>
            </span>
          </div>
          <dl v-if="facts.length" class="insp__facts">
            <div v-for="[k, v] in facts" :key="k"><dt class="fact-box__label">{{ k }}</dt><dd class="fact-box__value">{{ v }}</dd></div>
          </dl>
        </div>

        <div v-if="hasMeasures" class="fact-box insp__measures">
          <ul v-if="areas.length" class="insp__areas" :aria-label="c('wingAreas')">
            <li v-for="a in areas" :key="a.key" :title="a.name"><span class="fact-box__label"><i :style="{ backgroundColor: a.color }" />{{ a.code }}</span><span class="fact-box__value">{{ a.text }}</span></li>
          </ul>
          <div v-if="hasScaleRow" class="fact-box__row" data-measure="scale">
            <span class="fact-box__label">{{ c('scale') }}<span v-if="both && scale.status === 'unit_unverified'" class="insp__agree" :class="scale.agree ? 'is-good' : 'is-warn'"><component :is="scale.agree ? Check : AlertTriangle" :size="14" :stroke-width="2.5" aria-hidden="true" />{{ c(scale.agree ? 'scaleAgrees' : 'scaleDiffers') }}</span></span>
            <span v-if="scale.status === 'metric'" class="insp__set">
              <span class="fact-box__value">{{ measured.scale(record) }}</span>
              <button v-if="scale.method === 'caliper'" type="button" class="btn insp__small" @click="setLine(null)"><Undo2 :size="16" aria-hidden="true" />{{ c('undo') }}</button>
              <template v-else>
                <button type="button" class="btn insp__small" @click="store.confirmMetricRuler(id, { value: false })"><Undo2 :size="16" aria-hidden="true" />{{ c('undo') }}</button>
                <button v-if="othersConfirmed" type="button" class="btn insp__small" @click="store.confirmMetricRuler(id, { all: true, value: false })">{{ c('undoAll') }}</button>
              </template>
            </span>
            <span v-else-if="scale.status === 'unit_unverified'" class="insp__set" role="group" :aria-label="c(scale.method === 'ruler' ? 'tickIsMm' : 'cardIsStandard')">
              <strong>{{ c(scale.method === 'ruler' ? 'tickIsMm' : 'cardIsStandard') }}</strong>
              <button type="button" class="btn insp__small" @click="store.confirmMetricRuler(id)">{{ c('confirmOne') }}</button>
              <button type="button" class="btn insp__small" @click="store.confirmMetricRuler(id, { all: true })">{{ c('confirmAll') }}</button>
            </span>
            <button v-else type="button" class="btn insp__small" @click="layers.caliper = true"><Crosshair :size="16" aria-hidden="true" />{{ c('layerCaliperHint') }}</button>
          </div>
          <div v-if="layers.caliper" class="fact-box__row" data-measure="length">
            <span class="fact-box__label">{{ c('knownLength') }}</span>
            <span class="insp__set">
              <button v-for="x in LENGTHS" :key="x" type="button" class="btn insp__small" :class="{ 'is-chosen': mm === x }" :aria-pressed="mm === x" @click="setLength(x)">{{ x }} mm</button>
              <input class="insp__mm" type="number" min="0.1" step="any" :value="mm" :aria-label="c('otherLength')" @input="setLength(($event.target as HTMLInputElement).valueAsNumber)" /><span class="text-meta">mm</span>
            </span>
          </div>
          <div v-if="measures.transparency" class="fact-box__row" data-measure="transparency">
            <span class="fact-box__label">{{ c('transparency') }}</span><span :class="record.morphometrics?.transparency.status === 'ok' ? 'fact-box__value' : 'text-meta'">{{ measures.transparency }}</span>
          </div>
          <div v-if="measures.colorError || measures.burnt" class="fact-box__row" data-measure="color">
            <span class="fact-box__label">{{ c('colorError') }}</span>
            <span class="insp__issues"><span class="fact-box__value">{{ measures.colorError }}</span><span v-if="measures.burnt" class="badge badge--warn"><AlertTriangle :size="14" aria-hidden="true" />{{ c('whiteBurnt') }}</span></span>
          </div>
          <div v-if="measures.ring" class="fact-box__row" data-measure="ring">
            <span class="fact-box__label">{{ c('mimicryRing') }}</span><span class="fact-box__value insp__fact" :class="{ 'is-warn': record.mimicry?.status === 'polymorphic' }">{{ measures.ring }}<span v-if="measures.rings" class="text-meta insp__rings">{{ measures.rings }}</span></span>
          </div>
        </div>
      </div>
    </section>
  </Teleport>
</template>

<style scoped>
.insp__verify {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-tag);
  cursor: pointer;
}
.insp__verify input {
  width: 20px;
  height: 20px;
  margin: 1px 0 0;
  accent-color: var(--accent-primary);
}
.insp__verify span {
  display: block;
}
.insp__turn {
  flex-wrap: wrap;
}
.insp__upright {
  border-color: var(--semantic-warn);
  color: var(--semantic-warn);
}
.insp {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: grid;
  grid-template: 'head head' auto 'photo panel' minmax(0, 1fr) / minmax(0, 1fr) 440px;
  gap: var(--space-3) var(--space-4);
  padding: var(--space-3) var(--space-4) var(--space-4);
  background-color: var(--bg-canvas);
  outline: none;
}
.insp.has-below {
  grid-template: 'head head' auto 'photo panel' minmax(0, 1fr) 'below panel' auto / minmax(0, 1fr) 440px;
}
.insp__photo {
  grid-area: photo;
}
.insp__head {
  grid-area: head;
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.insp__title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--space-3);
  padding-left: var(--space-2);
}
.insp__title h2 {
  overflow-wrap: anywhere;
}
kbd {
  display: inline-grid;
  place-items: center;
  min-width: 22px;
  height: 22px;
  padding: 0 5px;
  border: 1px solid currentColor;
  border-radius: var(--radius-tag);
  font: 600 var(--text-meta) / 1 var(--font-mono);
}
.insp__panel {
  grid-area: panel;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-height: 0;
  overflow-y: auto;
  /* Room for focus rings and the lift of the small photos. */
  margin: -5px;
  padding: 5px;
}
.insp__panel > * {
  flex-shrink: 0;
}
.insp__verdict {
  padding: var(--space-3);
}
.insp__verdict-line {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0 0 var(--space-2);
  font-weight: 700;
}
.is-bad {
  color: var(--semantic-danger);
}
.is-good {
  color: var(--semantic-ok);
}
.is-warn {
  color: var(--semantic-warn);
}
.is-neutral {
  color: var(--ink-secondary);
}
.insp__areas {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: var(--space-1);
  margin: 0;
  padding: 0 0 var(--space-1);
  border-bottom: 1px solid var(--border-subtle);
  list-style: none;
}
.insp__areas span {
  display: block;
  white-space: nowrap;
}
.insp__areas i {
  display: inline-block;
  width: 10px;
  height: 10px;
  margin-right: 5px;
  border: 1px solid var(--ink-primary);
  border-radius: 2px;
}
.insp__rings {
  display: block;
  font-weight: 400;
}
.insp__measures [data-measure='length'] .insp__set {
  flex-shrink: 0;
  flex-wrap: nowrap;
}
.insp__measures .fact-box__row {
  align-items: center;
  min-height: 30px;
  padding: 1px 0;
}
.insp__set {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 2px 6px;
  font-size: var(--text-control);
}
.insp__set strong {
  font-size: var(--text-meta);
}
.insp__small {
  min-width: 0;
  min-height: 28px;
  padding: 2px 8px;
  gap: 5px;
  white-space: nowrap;
  font-size: var(--text-meta);
}
.insp__agree {
  white-space: nowrap;
  display: flex;
  align-items: center;
  gap: 4px;
  font-weight: 600;
}
.insp__mm {
  width: 68px;
  height: 28px;
  padding: 0 6px;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font: 500 var(--text-control) / 1 var(--font-sans);
  text-align: right;
}
.insp__compare {
  width: 100%;
  table-layout: fixed;
  border-collapse: separate;
  border-spacing: 0;
}
.insp__compare th {
  padding: 0 var(--space-2) var(--space-1);
  font-size: var(--text-meta);
  line-height: var(--lh-meta);
  font-weight: 600;
  text-align: left;
  color: var(--ink-secondary);
}
.insp__compare td {
  padding: var(--space-2);
  vertical-align: top;
  background-color: var(--bg-recessed);
  border: 1px solid var(--border-subtle);
}
.insp__compare tr:first-child td {
  border-radius: var(--radius-control) 0 0 var(--radius-control);
}
.insp__compare tr:first-child td + td {
  border-left: 0;
  border-radius: 0 var(--radius-control) var(--radius-control) 0;
}
.insp__compare td.is-pick {
  box-shadow: inset 0 0 0 2px var(--semantic-ok);
}
.insp__name {
  display: block;
  font-weight: 600;
}
.insp__name--ai {
  display: inline;
  margin-right: 6px;
}
.insp__pct {
  font-weight: 600;
}
.insp__compare .insp__actions td {
  padding: var(--space-2) 0 0;
  background: none;
  border: 0;
}
.insp__actions td + td {
  padding-left: var(--space-2) !important;
}
.insp__actions .btn {
  width: 100%;
}
.insp__options {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 0 var(--space-4);
  margin-top: var(--space-3);
  border-top: 1px solid var(--border-subtle);
}
.insp__options > .fact-box__label {
  padding: 7px 0 0 var(--space-2);
}

.fact-box__row:has(.badge) {
  align-items: center;
}
.insp__facts {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px var(--space-3);
  margin: 0;
  padding: 2px 0 0;
}
.insp__facts dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.insp__option {
  display: flex;
  justify-content: space-between;
  gap: var(--space-3);
  width: 100%;
  min-height: 32px;
  align-items: center;
  padding: 2px var(--space-2);
  border: 0;
  background: none;
  color: var(--ink-primary);
  font: 400 var(--text-control) / var(--lh-control) var(--font-sans);
  text-align: left;
  cursor: pointer;
}
.insp__option + .insp__option {
  border-top: 1px solid var(--border-subtle);
}
.insp__option:hover {
  background-color: var(--bg-recessed);
  color: var(--accent-primary);
}
.insp__row {
  display: flex;
  gap: var(--space-2);
}
.insp__picker {
  flex: 1;
  min-width: 0;
}
.insp__flagged {
  border-color: var(--semantic-warn);
  background-color: var(--bg-warn-tint);
  color: var(--semantic-warn);
}
.insp__decision {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 44px;
  padding: var(--space-1) var(--space-3);
  border: 1px dashed var(--border-subtle);
  border-radius: var(--radius-control);
  color: var(--ink-muted);
}
.insp__decision.is-done {
  border: 1px solid var(--semantic-ok);
  color: var(--semantic-ok);
  font-weight: 600;
}
.insp__decided {
  flex: 1;
  min-width: 0;
}
.insp__undo {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 34px;
  padding: 0 var(--space-2);
  border: 0;
  background: none;
  color: var(--ink-primary);
  font: 600 var(--text-control) / 1 var(--font-sans);
  cursor: pointer;
}
.insp__undo:hover {
  text-decoration: underline;
}
.insp__issues {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}
.insp__fact {
  text-align: right;
  overflow-wrap: anywhere;
}
/* With the photo it belongs to, and never below the fold. */
.insp__below {
  grid-area: below;
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  min-width: 0;
}
.insp__label {
  flex: 1;
  min-width: 0;
}
.insp__related {
  display: flex;
  gap: var(--space-2);
  min-width: 0;
  overflow-x: auto;
  /* Room for the lift and the focus ring. */
  margin: -5px;
  padding: 5px;
}
.insp__thumb {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 56px;
  padding: 0 var(--space-3) 0 0;
  overflow: hidden;
  cursor: pointer;
  color: var(--ink-primary);
  font: 600 var(--text-control) / var(--lh-control) var(--font-sans);
}
.insp__thumb-photo {
  flex: none;
  display: block;
  width: 80px;
  height: 54px;
  overflow: hidden;
  background-color: var(--bg-recessed);
}
.insp__thumb-photo img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}
/* A laptop screen shows every fact without scrolling. */
@media (min-width: 1000px) and (max-height: 960px) {
  .insp__panel {
    gap: var(--space-2);
  }
  .insp__verdict {
    padding: var(--space-2) var(--space-3);
  }
  .insp__verdict-line {
    margin-bottom: var(--space-1);
  }
  .insp__options {
    margin-top: var(--space-2);
  }
  .insp__related:not(:last-child) {
    max-width: 40%;
  }
}
@media (min-width: 1000px) and (max-height: 820px) {
  .insp__panel {
    gap: 6px;
  }
  .insp__panel .btn:not(.insp__small),
  .insp__panel :deep(.picker__input),
  .insp__decision {
    min-height: 38px;
    padding-block: 4px;
  }
  .insp__verify {
    padding-block: 5px;
  }
  .insp__verify > span {
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
  }
  .insp__panel .fact-box {
    padding-block: 5px;
  }
  .insp__panel .fact-box__row {
    min-height: 0;
    padding: 2px 0;
  }
  .insp__measures .fact-box__row {
    min-height: 27px;
  }
  .insp__small {
    min-height: 26px;
  }
}
@media (max-width: 999px) {
  .insp {
    grid-template: 'head' auto 'photo' minmax(200px, 42dvh) 'panel' minmax(0, 1fr) / minmax(0, 1fr);
    gap: var(--space-2);
    padding: var(--space-2) var(--gutter-phone) env(safe-area-inset-bottom, 0);
  }
  .insp.has-below {
    grid-template: 'head' auto 'photo' minmax(200px, 42dvh) 'below' auto 'panel' minmax(0, 1fr) / minmax(0, 1fr);
  }
  .insp__thumb {
    min-height: var(--touch-target);
  }
  .insp__thumb-photo {
    width: 64px;
    height: 44px;
  }
  .insp__areas {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .insp__back,
  kbd {
    display: none;
  }
  .insp__panel {
    padding-bottom: var(--space-4);
  }
  .insp__small,
  .insp__mm {
    min-height: var(--touch-target);
  }
}
</style>
