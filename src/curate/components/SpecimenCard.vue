<script setup lang="ts">
import { computed } from 'vue'
import { AlertTriangle, Check, Flag, FlipHorizontal2, ImageOff, Layers } from 'lucide-vue-next'
import { useCurateI18n } from '../i18n'
import { openConflicts } from '../pipeline/curateBatch'
import { toneOf } from '../store/curateStore'
import type { SpecimenRecord } from '../types'

const props = defineProps<{ record: SpecimenRecord; thumb?: string; partner?: SpecimenRecord; alike: number }>()
const emit = defineEmits<{ open: [id: string] }>()
const { c, m, pct, n } = useCurateI18n()

const tone = computed(() => toneOf(props.record))
const title = computed(() => props.record.recorded.catalogNumber || props.record.fileName)
/** The name settled on, else the label, else what the AI sees. */
const name = computed(() => {
  const r = props.record
  if (r.review.taxon) return { text: r.review.taxon, from: null }
  if (r.recorded.scientificName) return { text: r.recorded.scientificName, from: null }
  const guess = r.ai?.species ?? r.ai?.genus
  return guess ? { text: guess, from: c('ai') } : null
})
/** What still needs a decision. */
const conflicts = computed(() => openConflicts(props.record))
const names = computed(() => (conflicts.value.includes('species') ? props.record.mismatch : conflicts.value.includes('label') ? props.record.ocrMismatch : null))
const sexes = computed(() => (conflicts.value.includes('sex') ? props.record.sexMismatch : null))
const facts = computed(() => {
  const { sex, side } = props.record.recorded
  return [side && m().sideName[side], sex && m().sexName[sex]].filter(Boolean).join(' · ')
})
</script>

<template>
  <article class="spec-card action-tile" :class="tone !== 'none' && `card--${tone}`" :data-id="record.id">
    <div class="spec-card__photo">
      <img v-if="thumb" :src="thumb" :alt="record.fileName" class="spec-card__img action-tile__img" draggable="false" />
      <span v-else-if="record.problem" class="spec-card__none text-meta"><ImageOff :size="24" aria-hidden="true" />{{ c('unreadable') }}</span>
      <span v-if="record.review.status !== 'pending'" class="spec-card__done" :title="m().status[record.review.status]">
        <Check :size="16" :stroke-width="3" aria-hidden="true" /><span class="sr-only">{{ m().status[record.review.status] }}</span>
      </span>
      <span v-if="record.review.flagged" class="badge badge--warn spec-card__flag"><Flag :size="14" aria-hidden="true" />{{ c('flagged') }}</span>
    </div>
    <div class="spec-card__body">
      <button type="button" class="spec-card__open" @click="emit('open', record.id)">{{ title }}</button>
      <p v-if="!names" class="spec-card__name">
        <template v-if="name"><span v-if="name.from" class="text-meta">{{ name.from }}: </span><span class="taxon-italic">{{ name.text }}</span></template>
        <span v-else class="text-meta">{{ c('noName') }}</span>
      </p>
      <div v-if="conflicts.length" class="fact-box spec-card__clash">
        <p class="fact-box__row spec-card__why"><AlertTriangle :size="14" :stroke-width="2.5" aria-hidden="true" />{{ conflicts.map((x) => m().conflict[x]).join(' · ') }}</p>
        <dl>
          <template v-if="names">
            <div class="fact-box__row"><dt class="fact-box__label">{{ c('label') }}</dt><dd class="taxon-italic">{{ names.recorded }}</dd></div>
            <div class="fact-box__row spec-card__ai">
              <dt class="fact-box__label">{{ c('ai') }}</dt>
              <dd><span class="taxon-italic">{{ names.predicted }}</span> {{ pct(names.p, record.ai?.calibrated) }}</dd>
            </div>
          </template>
          <div v-if="sexes" class="fact-box__row spec-card__ai">
            <dt class="fact-box__label">{{ c('sex') }}</dt><dd>{{ m().sexName[sexes.recorded] }} / {{ m().sexName[sexes.predicted] }}</dd>
          </div>
        </dl>
      </div>
      <p v-if="facts" class="spec-card__facts text-meta">{{ facts }}</p>
      <div v-if="record.qc?.issues.length || alike > 1 || partner" class="spec-card__tags">
        <span v-for="issue in record.qc?.issues" :key="issue" class="badge badge--warn">{{ m().issue[issue] }}</span>
        <span v-if="alike > 1" class="badge"><Layers :size="14" aria-hidden="true" />{{ c('sameShot', { n: n(alike) }) }}</span>
        <button v-if="partner" type="button" class="badge spec-card__pair" @click="emit('open', partner.id)">
          <FlipHorizontal2 :size="14" aria-hidden="true" />{{ c('otherSide', { side: m().sideName[partner.recorded.side ?? 'ventral'].toLowerCase() }) }}
        </button>
      </div>
    </div>
  </article>
</template>

<style scoped>
.spec-card {
  position: relative;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  cursor: pointer;
}
.spec-card.card--ok {
  border: 2px solid var(--semantic-ok);
}
.spec-card.card--warn {
  border: 2px solid var(--semantic-warn);
}
.spec-card.card--danger {
  border: 2px solid var(--semantic-danger);
}
.spec-card__photo {
  position: relative;
  aspect-ratio: 4 / 3;
  display: grid;
  place-items: center;
  overflow: hidden;
  background-color: var(--bg-recessed);
  border-bottom: 1px solid var(--border-subtle);
}
.spec-card__img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.spec-card__none {
  display: grid;
  justify-items: center;
  gap: var(--space-1);
  padding: var(--space-3);
  text-align: center;
}
.spec-card__done {
  position: absolute;
  top: var(--space-2);
  right: var(--space-2);
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  background-color: var(--semantic-ok);
  color: var(--accent-primary-ink);
}
.spec-card__flag {
  position: absolute;
  top: var(--space-2);
  left: var(--space-2);
  background-color: var(--bg-surface);
}
.spec-card__body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: var(--space-2) var(--space-3) var(--space-3);
}
.spec-card__open {
  padding: 0;
  border: 0;
  background: none;
  color: var(--ink-primary);
  font: 700 var(--text-control) / var(--lh-control) var(--font-sans);
  text-align: left;
  overflow-wrap: anywhere;
  cursor: pointer;
}
/* The title's click area covers the whole card. */
.spec-card__open::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: var(--radius-card);
}
.spec-card__open:focus-visible {
  outline: none;
}
.spec-card__open:focus-visible::after {
  outline: 3px solid var(--focus-ring);
  outline-offset: -3px;
}
.spec-card__name,
.spec-card__facts {
  margin: 0;
  font-size: var(--text-control);
  line-height: var(--lh-control);
}
.spec-card__facts {
  font-size: var(--text-meta);
}
.spec-card__clash dl {
  margin: 0;
}
.spec-card__why {
  justify-content: flex-start;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--semantic-danger);
  font-size: var(--text-meta);
  line-height: var(--lh-meta);
  font-weight: 700;
}
.spec-card__clash dd {
  margin: 0;
  font-size: var(--text-control);
  line-height: var(--lh-control);
  text-align: right;
}
.spec-card__ai dd {
  color: var(--semantic-danger);
  font-weight: 600;
}
.spec-card__tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.spec-card__pair {
  position: relative;
  z-index: 1;
  min-height: 28px;
  border-color: var(--accent-primary);
  background-color: var(--bg-surface);
  color: var(--accent-primary);
  font-family: var(--font-sans);
  cursor: pointer;
}
.spec-card__pair:hover {
  background-color: var(--bg-recessed);
  text-decoration: underline;
}
</style>
