<script setup lang="ts">
/** Which steps a batch runs, and what the label reader looks for. */
import { computed, ref } from 'vue'
import { AlertTriangle, Download, ListPlus, RotateCcw, X } from 'lucide-vue-next'
import { useCurateI18n } from '../i18n'
import { ID_SCHEMES, parseIdLexicon, schemePattern, type IdSchemeId } from '../pipeline/idSchemes'
import type { LabelPack } from '../pipeline/labelOcr'
import type { CurateModule, CurateStore } from '../store/curateStore'

const props = defineProps<{ store: CurateStore }>()
const emit = defineEmits<{ models: []; core: [] }>()
const { c, m, n } = useCurateI18n()
const { modules, packs, ocrSettings, records, batch } = props.store

const STEPS: CurateModule[] = ['field', 'wings', 'morphometrics', 'colorCalibration', 'museumSex', 'ocr']
const SCHEMES = Object.keys(ID_SCHEMES) as IdSchemeId[]
const LABELS: LabelPack[] = ['envelope', 'pinlabel']

const ready = (s: CurateModule) => {
  if (s === 'field') return props.store.hasModel.value
  if (s === 'morphometrics' || s === 'colorCalibration') return true
  if (s === 'ocr') return packs.states[ocrSettings.pack === 'envelope' ? 'curate_ocr_envelope' : 'curate_ocr_pinlabel'].installed
  return packs.states[s === 'wings' ? 'curate_attributes' : 'curate_museum_sex'].installed
}
const schemeBad = computed(() => ocrSettings.scheme.id === 'custom' && !schemePattern(ocrSettings.scheme))
const anyRead = computed(() => records.value.some((r) => r.ocr))
const setScheme = (id: IdSchemeId) => props.store.setOcrSettings({ scheme: { ...ocrSettings.scheme, id } })
const setPattern = (pattern: string) => props.store.setOcrSettings({ scheme: { ...ocrSettings.scheme, pattern } })
const example = (id: IdSchemeId) => (ID_SCHEMES[id].example ? `${m().schemeName[id]} (${ID_SCHEMES[id].example})` : m().schemeName[id])

const listInput = ref<HTMLInputElement | null>(null)
const listBad = ref(false)
async function readList(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  const lexicon = await file.text().then(parseIdLexicon, () => [])
  input.value = ''
  listBad.value = !lexicon.length
  if (lexicon.length) props.store.setOcrSettings({ lexicon })
}
</script>

<template>
  <section class="steps fact-box" :aria-label="c('steps')">
    <div v-for="s in STEPS" :key="s" class="steps__step">
      <label><input v-model="modules[s]" type="checkbox" :data-step="s" />{{ m().stepName[s] }}</label>
      <button v-if="!ready(s)" type="button" class="steps__get" :aria-label="`${c('packInstall')}: ${m().stepName[s]}`" @click="s === 'field' ? emit('core') : emit('models')"><Download :size="14" aria-hidden="true" />{{ c('packInstall') }}</button>
    </div>
    <div v-if="modules.ocr" class="steps__labels">
      <label>{{ c('labelKind') }}
        <select :value="ocrSettings.pack" data-set="pack" @change="store.setOcrSettings({ pack: ($event.target as HTMLSelectElement).value as LabelPack })">
          <option v-for="p in LABELS" :key="p" :value="p">{{ m().labelKindName[p] }}</option>
        </select>
      </label>
      <label>{{ c('numberFormat') }}
        <select :value="ocrSettings.scheme.id" data-set="scheme" @change="setScheme(($event.target as HTMLSelectElement).value as IdSchemeId)">
          <option v-for="s in SCHEMES" :key="s" :value="s">{{ example(s) }}</option>
        </select>
      </label>
      <label v-if="ocrSettings.scheme.id === 'custom'">
        <input type="text" class="steps__pattern" spellcheck="false" :value="ocrSettings.scheme.pattern" :aria-label="c('customPattern')" :placeholder="c('customPattern')" :aria-invalid="schemeBad" @input="setPattern(($event.target as HTMLInputElement).value)" />
        <span v-if="schemeBad" class="steps__bad" role="alert"><AlertTriangle :size="14" aria-hidden="true" />{{ c('patternBad') }}</span>
      </label>
      <span v-if="ocrSettings.lexicon.length" class="badge badge--ok">{{ c('numberListCount', { n: n(ocrSettings.lexicon.length) }) }}
        <button type="button" class="steps__clear" :aria-label="c('numberListClear')" :title="c('numberListClear')" @click="store.setOcrSettings({ lexicon: [] })"><X :size="14" aria-hidden="true" /></button>
      </span>
      <button v-else type="button" class="btn" :title="c('numberListHint')" @click="listInput?.click()"><ListPlus :size="18" aria-hidden="true" />{{ c('numberList') }}</button>
      <span v-if="listBad" class="steps__bad" role="alert"><AlertTriangle :size="14" aria-hidden="true" />{{ c('numberListBad') }}</span>
      <input ref="listInput" type="file" accept=".csv,.tsv,.txt" hidden @change="readList" />
      <button v-if="anyRead" type="button" class="btn" :disabled="batch.state !== 'idle' || schemeBad || !ready('ocr')" @click="store.readLabelsAgain()"><RotateCcw :size="18" aria-hidden="true" />{{ c('readAgain') }}</button>
    </div>
  </section>
</template>

<style scoped>
.steps,
.steps__labels,
.steps__labels label,
.steps__step,
.steps__step label,
.steps__bad {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.steps {
  gap: var(--space-1) var(--space-5);
  margin-top: var(--space-2);
  padding: var(--space-2) var(--space-3);
}
.steps__step label {
  min-height: var(--touch-target);
  font-weight: 600;
  cursor: pointer;
}
.steps__step input {
  width: 20px;
  height: 20px;
  accent-color: var(--accent-primary);
}
.steps__get {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 32px;
  padding: 0 var(--space-2);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--accent-primary);
  font: 600 var(--text-meta) / var(--lh-meta) var(--font-sans);
  cursor: pointer;
}
.steps__labels {
  flex: 1 0 100%;
  gap: var(--space-2) var(--space-4);
  padding-top: var(--space-2);
  border-top: 1px solid var(--border-subtle);
}
.steps__labels select,
.steps__pattern {
  min-height: var(--touch-target);
  padding: 0 var(--space-2);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font: 400 var(--text-control) / var(--lh-control) var(--font-sans);
}
.steps__pattern {
  width: 220px;
  font-family: var(--font-mono);
}
.steps__pattern[aria-invalid='true'] {
  border-color: var(--semantic-danger);
}
.steps__bad {
  gap: 4px;
  color: var(--semantic-danger);
  font-weight: 600;
}
.steps__clear {
  display: inline-flex;
  padding: 4px;
  border: 0;
  background: none;
  color: inherit;
  cursor: pointer;
}
</style>
