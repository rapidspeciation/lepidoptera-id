<script setup lang="ts">
import { computed } from 'vue'
import { AlertTriangle, Check, CheckCircle2, Crop } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import type { IdentifyResult } from '../../lib/inference/types'

const props = defineProps<{
  result: IdentifyResult
  selectedTaxon?: string | null
}>()

const emit = defineEmits<{
  (e: 'select-taxon', taxon: string): void
  (e: 'restore-top'): void
}>()

const { t, fmtPct } = useI18n()

const topSpecies = computed(() => props.result.species[0] ?? null)
const topGenus = computed(() => props.result.genus[0] ?? null)

const isConfident = computed(
  () => props.result.headline.kind === 'species' && !props.result.twoGeneraTie,
)

const cardToneClass = computed(() => {
  if (props.result.twoGeneraTie) return 'card--warn'
  if (props.result.headline.kind === 'species') return 'card--ok'
  return 'card--warn'
})

const headlineProb = computed<number | null>(() => {
  const h = props.result.headline
  const dc = props.result.displayConfidence
  if (h.kind === 'species') {
    if (props.result.calibrated && dc) return dc.species
    return topSpecies.value ? topSpecies.value[1] : null
  }
  if (h.kind === 'genus') {
    if (props.result.calibrated && dc && dc.genusName === h.genus) return dc.genus
    return topGenus.value ? topGenus.value[1] : null
  }
  if (h.kind === 'tribe' || h.kind === 'subfamily') return h.p
  return topSpecies.value ? topSpecies.value[1] : null
})

const headlineIsCalibrated = computed(() => {
  if (!props.result.calibrated || !props.result.displayConfidence || props.result.twoGeneraTie) {
    return false
  }
  const h = props.result.headline
  if (h.kind === 'species') return true
  if (h.kind === 'genus' && props.result.displayConfidence.genusName === h.genus) return true
  return false
})

const headlinePctText = computed(() => {
  if (headlineProb.value === null) return ''
  return fmtPct(headlineProb.value, headlineIsCalibrated.value)
})

const isComparingOther = computed(() => {
  const topName =
    props.result.headline.kind === 'species'
      ? props.result.headline.name
      : props.result.headline.kind === 'genus'
        ? props.result.headline.genus
        : topSpecies.value?.[0] ?? null
  return Boolean(props.selectedTaxon && topName && props.selectedTaxon !== topName)
})

function rungLabel(kind: 'genus' | 'tribe' | 'subfamily'): string {
  if (kind === 'tribe') return t('results.tribeRung')
  if (kind === 'subfamily') return t('results.subfamilyRung')
  return t('results.genusRung')
}

/** Abbreviate repeated genus+species in subspecies hint (e.g. "Heliconius numata bicoloratus" -> "bicoloratus"). */
const shortSubspeciesHint = computed(() => {
  const hint = props.result.subspeciesHint
  if (!hint) return null
  const headlineSp =
    props.result.headline.kind === 'species'
      ? props.result.headline.name
      : (topSpecies.value?.[0] ?? '')
  const full = hint.name.trim()
  if (headlineSp && full.toLowerCase().startsWith(`${headlineSp.toLowerCase()} `)) {
    const epithet = full.slice(headlineSp.length).trim()
    if (epithet) return epithet
  }
  const parts = full.split(/\s+/)
  return parts.length >= 3 ? parts.slice(2).join(' ') : full
})
</script>

<template>
  <section
    class="top-match card"
    :class="cardToneClass"
    aria-live="polite"
    :aria-label="t('results.topMatch')"
  >
    <!-- Two-genera tie state -->
    <template v-if="result.twoGeneraTie">
      <div class="top-match__row">
        <div class="top-match__lead">
          <AlertTriangle :size="20" :stroke-width="2" class="icon-warn" aria-hidden="true" />
          <div class="top-match__titles">
            <h2 class="top-match__title">
              <button
                type="button"
                class="tie-link taxon-italic"
                @click="emit('select-taxon', result.twoGeneraTie[0].genus)"
              >
                {{ result.twoGeneraTie[0].genus }}
              </button>
              {{ ' ' }}
              <span class="tie-sep">{{ t('results.twoGeneraTie', { a: '', b: '' }).trim() || 'or' }}</span>
              {{ ' ' }}
              <button
                type="button"
                class="tie-link taxon-italic"
                @click="emit('select-taxon', result.twoGeneraTie[1].genus)"
              >
                {{ result.twoGeneraTie[1].genus }}
              </button>
            </h2>
          </div>
        </div>
        <div class="top-match__score mono-num" :title="t('tree.rawShareTip')">
          <span>{{ fmtPct(result.twoGeneraTie[0].p, false) }}</span>
          <span class="score-slash">/</span>
          <span>{{ fmtPct(result.twoGeneraTie[1].p, false) }}</span>
        </div>
      </div>
    </template>

    <!-- Standard headline (species / genus / tribe / subfamily / unsure) -->
    <template v-else>
      <div class="top-match__row">
        <div class="top-match__lead">
          <CheckCircle2 v-if="isConfident" :size="20" :stroke-width="2" class="icon-ok" aria-hidden="true" />
          <AlertTriangle v-else :size="20" :stroke-width="2" class="icon-warn" aria-hidden="true" />
          <div class="top-match__titles">
            <h2 class="top-match__title">
              <span v-if="result.headline.kind === 'species'" class="taxon-italic">
                {{ result.headline.name }}
              </span>
              <span v-else-if="result.headline.kind === 'genus'">
                <span class="taxon-italic">{{ result.headline.genus }}</span>
                <span class="upright-sp"> sp.</span>
              </span>
              <span v-else-if="result.headline.kind === 'tribe' || result.headline.kind === 'subfamily'">
                {{ rungLabel(result.headline.kind) }}: {{ result.headline.name }}
              </span>
              <span v-else>
                {{ t('results.uncertain') }}
                <template v-if="topSpecies">
                  · <span class="taxon-italic">{{ topSpecies[0] }}</span>
                </template>
              </span>
            </h2>
          </div>
        </div>

        <div
          v-if="headlinePctText"
          class="top-match__score mono-num"
          :title="headlineIsCalibrated ? t('results.calibratedScore') : result.calibrated ? t('tree.rawShareTip') : t('results.fastModelNote')"
        >
          {{ headlinePctText }}
        </div>
      </div>
    </template>

    <!-- Compact single fact row -->
    <div class="top-match__facts">
      <span v-if="result.modelBadge === 'fast_model'" class="badge" :title="t('results.fastModelNote')">
        {{ t('results.fastModelBadge') }}
      </span>
      <span v-else-if="isConfident" class="badge badge--ok">
        <Check :size="13" :stroke-width="2" aria-hidden="true" />
        <span>{{ t('results.confident') }}</span>
      </span>
      <span v-else class="badge badge--warn">
        <AlertTriangle :size="13" :stroke-width="2" aria-hidden="true" />
        <span>{{ t('results.tentative') }}</span>
      </span>

      <span v-if="topSpecies && topSpecies[2] === 1" class="badge badge--warn" :title="result.oorTitle">
        <AlertTriangle :size="13" :stroke-width="2" aria-hidden="true" />
        <span>{{ t('location.outsideRegion') }}</span>
      </span>

      <span
        v-if="result.subspeciesHint"
        class="fact-inline"
        :title="result.subspeciesHint.name"
      >
        <span class="text-meta fact-label-full">{{ result.subspeciesHint.only ? t('results.subspeciesOnly') : t('results.subspeciesHintShort') }}:</span>
        <span class="text-meta fact-label-compact">{{ t('results.subspeciesCompact') }}:</span>
        {{ ' ' }}
        <span class="taxon-italic fact-inline__val">{{ shortSubspeciesHint }}</span>
      </span>

      <template v-if="result.rungs.length">
        <span
          v-for="rung in result.rungs"
          :key="`${rung.kind}-${rung.name}`"
          class="fact-inline"
        >
          <span class="text-meta">{{ rungLabel(rung.kind) }}:</span>
          {{ ' ' }}
          <span :class="{ 'taxon-italic': rung.kind === 'genus' }" class="fact-inline__val">{{ rung.name }}</span>
          <span class="mono-num text-meta"> ({{ fmtPct(rung.p, false) }})</span>
        </span>
      </template>

      <span
        v-if="result.attnRecrop"
        class="badge badge--guide"
        :title="t('results.attentionRecropTip')"
      >
        <Crop :size="14" :stroke-width="2" aria-hidden="true" />
        <span>{{ t('results.attentionRecropTip') }}</span>
      </span>

      <button
        v-if="isComparingOther"
        type="button"
        class="restore-btn"
        @click="emit('restore-top')"
      >
        {{ t('results.restoreTopMatch') }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.top-match {
  padding: 6px var(--space-3);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.top-match__row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-3);
}

.top-match__lead {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}

.top-match__titles {
  min-width: 0;
}

.top-match__title {
  margin: 0;
  font-size: var(--text-section);
  line-height: var(--lh-section);
  font-weight: 700;
  color: var(--ink-primary);
  overflow-wrap: break-word;
}

@media (min-width: 1000px) {
  .top-match__title {
    font-size: 1.5rem;
    line-height: 1.875rem;
  }
}

.upright-sp {
  font-style: normal;
  font-weight: 500;
  color: var(--ink-secondary);
}

.tie-link {
  display: inline-flex;
  align-items: center;
  min-width: var(--touch-target);
  min-height: var(--touch-target);
  margin-block: -9px;
  border: 0;
  background: transparent;
  padding: 2px 4px;
  font: inherit;
  color: var(--ink-primary);
  text-decoration: underline;
  text-underline-offset: 3px;
  cursor: pointer;
  border-radius: var(--radius-tag);
}

.tie-sep {
  margin: 0 4px;
  font-weight: 500;
  color: var(--ink-secondary);
}

.top-match__score {
  font-size: var(--text-section);
  line-height: var(--lh-section);
  font-weight: 700;
  color: var(--ink-primary);
  white-space: nowrap;
  flex-shrink: 0;
}

.score-slash {
  color: var(--ink-muted);
  margin: 0 2px;
}

.icon-ok {
  color: var(--semantic-ok);
  flex-shrink: 0;
}

.icon-warn {
  color: var(--semantic-warn);
  flex-shrink: 0;
}

.top-match__facts {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px var(--space-2);
  min-height: 24px;
}

.fact-inline {
  font-size: var(--text-meta);
  line-height: var(--lh-meta);
  color: var(--ink-secondary);
}

.fact-inline__val {
  color: var(--ink-primary);
  font-weight: 600;
}

.restore-btn {
  margin-left: auto;
  min-height: var(--touch-target);
  padding: 4px var(--space-3);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-recessed);
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: var(--text-meta);
  font-weight: 600;
  cursor: pointer;
}

.fact-label-compact {
  display: none;
}

@media (max-width: 767px) {
  .top-match {
    padding: 5px 10px;
    gap: 3px;
  }

  .top-match__facts {
    flex-wrap: wrap;
    gap: 4px 8px;
    min-height: 22px;
  }

  .fact-inline {
    white-space: normal;
    overflow-wrap: break-word;
    min-width: 0;
  }
}

@media (max-width: 380px) {
  .fact-label-full {
    display: none;
  }

  .fact-label-compact {
    display: inline;
  }
}
</style>
