<script setup lang="ts">
import { computed, ref } from 'vue'
import { AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronUp, Info } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import { immatureCard } from '../../lib/inference/immature'
import type { ImmatureIdResult } from '../../lib/inference/types'

const props = defineProps<{
  immatureId: ImmatureIdResult
}>()

const emit = defineEmits<{
  (e: 'select-taxon', taxon: string): void
  (e: 'toggle-adult-alternatives', open: boolean): void
}>()

const { t, fmtPct } = useI18n()
const adultExpanded = ref(false)

const view = computed(() => immatureCard(props.immatureId))

function stageLabel(stage: 'larva' | 'pupa' | 'egg'): string {
  if (stage === 'larva') return t('immature.larva')
  if (stage === 'pupa') return t('immature.pupa')
  return t('immature.egg')
}

function toggleAdult() {
  adultExpanded.value = !adultExpanded.value
  emit('toggle-adult-alternatives', adultExpanded.value)
}
</script>

<template>
  <section v-if="view" class="immature-card card" :class="{
    'card--guide': view.kind === 'egg',
    'card--warn': view.kind === 'abstain',
    'card--ok': view.kind === 'taxon',
  }" aria-live="polite">
    <!-- Egg stage cobalt notice -->
    <template v-if="view.kind === 'egg'">
      <div class="immature-head">
        <Info :size="20" :stroke-width="2" class="icon-guide" aria-hidden="true" />
        <h2 class="text-section">{{ stageLabel('egg') }}</h2>
      </div>
      <p class="text-control immature-note">{{ t('immature.eggNotice') }}</p>
    </template>

    <!-- Larva/pupa abstain -->
    <template v-else-if="view.kind === 'abstain'">
      <div class="immature-head">
        <AlertTriangle :size="20" :stroke-width="2" class="icon-warn" aria-hidden="true" />
        <div>
          <span class="badge badge--warn">
            <AlertTriangle :size="13" :stroke-width="2" aria-hidden="true" />
            <span>{{ stageLabel(view.stage) }}</span>
          </span>
          <h2 class="text-section" style="margin-top: 4px">{{ t('immature.noReliableMatch') }}</h2>
        </div>
      </div>
      <p class="text-meta immature-note">{{ t('immature.abstainNote') }}</p>
    </template>

    <!-- Confirmed larva/pupa deepest supported rank -->
    <template v-else>
      <div class="immature-row">
        <div class="immature-head">
          <CheckCircle2 :size="20" :stroke-width="2" class="icon-ok" aria-hidden="true" />
          <div>
            <div class="immature-badges">
              <span class="badge badge--ok">
                <Check :size="13" :stroke-width="2" aria-hidden="true" />
                <span>{{ stageLabel(view.stage) }}</span>
              </span>
              <span v-for="step in view.path" :key="step.rank" class="text-meta">
                <span :class="{ 'taxon-italic': step.italic }">{{ step.name }}</span> ›
              </span>
            </div>
            <h2 class="text-section immature-title">
              <span :class="{ 'taxon-italic': view.italic }">{{ view.name }}</span>
            </h2>
          </div>
        </div>
        <span class="mono-num immature-pct">{{ fmtPct(view.p, true) }}</span>
      </div>

      <div v-if="view.alternatives.length" class="fact-box immature-alts">
        <div class="text-meta" style="font-weight: 600; margin-bottom: 4px">
          {{ view.altLabel === 'likely' ? t('immature.likelyGenera') : t('immature.otherGenera') }}
        </div>
        <div class="alt-chips">
          <button
            v-for="alt in view.alternatives"
            :key="alt.name"
            type="button"
            class="btn btn--subtle alt-chip"
            @click="emit('select-taxon', alt.name)"
          >
            <span class="taxon-italic">{{ alt.name }}</span>
            <span v-if="alt.family" class="text-meta">({{ alt.family }})</span>
            <span class="mono-num text-meta">{{ fmtPct(alt.p, true) }}</span>
          </button>
        </div>
      </div>
    </template>

    <!-- Folded adult-wing alternatives disclosure -->
    <div class="immature-foot">
      <button
        type="button"
        class="btn btn--subtle adult-toggle"
        :aria-expanded="adultExpanded"
        @click="toggleAdult"
      >
        <span>{{ adultExpanded ? t('immature.hideAdultAlternatives') : t('immature.showAdultAlternatives') }}</span>
        <ChevronUp v-if="adultExpanded" :size="18" :stroke-width="2" aria-hidden="true" />
        <ChevronDown v-else :size="18" :stroke-width="2" aria-hidden="true" />
      </button>
    </div>
  </section>
</template>

<style scoped>
.immature-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
}

.immature-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
}

.immature-head {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  min-width: 0;
}

.immature-badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.immature-title {
  margin-top: 2px;
}

.immature-pct {
  font-size: var(--text-section);
  font-weight: 700;
  color: var(--ink-primary);
  white-space: nowrap;
}

.immature-note {
  margin: 0;
  color: var(--ink-secondary);
}

.immature-alts {
  margin-top: 2px;
}

.alt-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.alt-chip {
  padding: var(--space-1) var(--space-3);
}

.immature-foot {
  display: flex;
  justify-content: flex-start;
}

.adult-toggle {
  font-size: var(--text-meta);
}

.icon-ok {
  color: var(--semantic-ok);
  flex-shrink: 0;
  margin-top: 2px;
}

.icon-warn {
  color: var(--semantic-warn);
  flex-shrink: 0;
  margin-top: 2px;
}

.icon-guide {
  color: var(--semantic-guide);
  flex-shrink: 0;
  margin-top: 2px;
}
</style>
