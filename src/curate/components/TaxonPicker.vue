<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { PencilLine } from 'lucide-vue-next'
import { canonical } from '../../lib/taxonomy/taxonNames'
import { searchTaxonVocab, speciesOf, type TaxonVocabDoc } from '../../lib/taxonomy/taxonTree'
import { useCurateI18n } from '../i18n'

const props = defineProps<{ vocab: TaxonVocabDoc | null }>()
const emit = defineEmits<{ pick: [taxon: string] }>()
const { c } = useCurateI18n()

const text = ref('')
const open = ref(false)
const active = ref(0)
const listEl = ref<HTMLElement | null>(null)
const inputEl = ref<HTMLInputElement | null>(null)

const options = computed(() => {
  const typed = text.value.trim().replace(/\s+/g, ' ')
  if (typed.length < 2) return []
  // The list names many species only through their subspecies. The species itself comes first.
  const found = searchTaxonVocab(props.vocab, typed, 40)
  const full = new Map(found.filter((h) => h.rank !== 'subspecies').map((h) => [h.taxon, h.matchedAlias]))
  for (const h of found) if (h.rank === 'subspecies' && !full.has(speciesOf(h.taxon))) full.set(speciesOf(h.taxon), null)
  for (const h of found) if (h.rank === 'subspecies') full.set(h.taxon, h.matchedAlias)
  const hits = [...full].map(([taxon, note]) => ({ taxon, note, typed: false }))
  // Names the AI does not know can still be the right ones.
  const own = canonical(typed.charAt(0).toUpperCase() + typed.slice(1))
  if (!hits.some((h) => h.taxon === own) && /^[A-Z][a-z-]+( [a-z-]+){0,2}$/.test(own)) hits.push({ taxon: own, note: null, typed: true })
  return hits
})
watch(options, () => { active.value = 0 })

function pick(taxon: string): void {
  emit('pick', taxon)
  text.value = ''
  open.value = false
  // Gives the keyboard back to the photo shortcuts.
  inputEl.value?.blur()
}
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape' && open.value && options.value.length) {
    e.stopPropagation()
    open.value = false
  } else if (e.key === 'Enter' && open.value && options.value[active.value]) {
    e.preventDefault()
    pick(options.value[active.value].taxon)
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!options.value.length) return
    e.preventDefault()
    open.value = true
    active.value = (active.value + (e.key === 'ArrowDown' ? 1 : -1) + options.value.length) % options.value.length
    void nextTick(() => listEl.value?.children[active.value]?.scrollIntoView?.({ block: 'nearest' }))
  }
}
</script>

<template>
  <div class="picker">
    <PencilLine :size="18" class="picker__icon" aria-hidden="true" />
    <input
      ref="inputEl"
      v-model="text"
      type="text"
      class="picker__input"
      role="combobox"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
      aria-autocomplete="list"
      aria-controls="curate-taxa"
      :aria-expanded="open && options.length > 0"
      :aria-activedescendant="open && options.length ? `curate-taxon-${active}` : undefined"
      :aria-label="c('otherName')"
      :placeholder="`${c('otherName')}…`"
      :title="c('otherNameHint')"
      @focus="open = true"
      @input="open = true"
      @blur="open = false"
      @keydown="onKey"
    />
    <ul v-show="open && options.length" id="curate-taxa" ref="listEl" class="picker__list" role="listbox" :aria-label="c('otherName')">
      <li
        v-for="(o, i) in options"
        :id="`curate-taxon-${i}`"
        :key="`${o.taxon}${o.typed}`"
        role="option"
        class="picker__option"
        :class="{ 'is-active': i === active }"
        :aria-selected="i === active"
        @pointerdown.prevent
        @pointermove="active = i"
        @click="pick(o.taxon)"
      >
        <span v-if="o.typed">{{ c('useTyped', { name: o.taxon }) }}</span>
        <template v-else>
          <span class="taxon-italic">{{ o.taxon }}</span>
          <span v-if="o.note" class="taxon-italic text-meta">{{ o.note }}</span>
        </template>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.picker {
  position: relative;
}
.picker__icon {
  position: absolute;
  left: 12px;
  top: 13px;
  color: var(--ink-muted);
  pointer-events: none;
}
.picker__input {
  width: 100%;
  min-height: var(--touch-target);
  padding: 0 var(--space-3) 0 38px;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font: 500 var(--text-body) / var(--lh-control) var(--font-sans);
}
.picker__input::placeholder {
  color: var(--ink-muted);
  opacity: 1;
}
.picker__list {
  position: absolute;
  z-index: 5;
  left: 0;
  right: 0;
  top: calc(100% + 4px);
  max-height: 260px;
  margin: 0;
  padding: var(--space-1);
  overflow-y: auto;
  list-style: none;
  background-color: var(--bg-surface);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-card);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
}
.picker__option {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0 var(--space-3);
  padding: 9px var(--space-2);
  border-radius: var(--radius-tag);
  cursor: pointer;
}
.picker__option.is-active {
  background-color: var(--bg-recessed);
  box-shadow: inset 3px 0 0 0 var(--accent-primary);
}
</style>
