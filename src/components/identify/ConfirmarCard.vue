<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import {
  AlertTriangle,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Info,
  Maximize2,
} from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import { navigateTo, openGuidesBrowse } from '../../lib/appState'
import type { IdentifyResult, LocationFilter, SideAndes } from '../../lib/inference/types'
import {
  confirmarContextForLoc,
  fieldNoteForCard,
  loadConfirmarFieldNotes,
  loadConfirmarManifest,
  loadConfirmarTaxonomyIndex,
  resolveConfirmarForSide,
  type ConfirmarCardMatch,
  type ConfirmarFieldNotesDoc,
  type ConfirmarLocale,
  type ConfirmarTaxonomyCard,
  type ConfirmarTaxonomyIndex,
  type ConfirmarVisualManifest,
} from '../../lib/taxonomy/confirmarRouter'
import ConfirmarGuideDialog from '../guides/ConfirmarGuideDialog.vue'
import ConfirmarNativeGuide from '../guides/ConfirmarNativeGuide.vue'

const props = defineProps<{
  result: IdentifyResult
  selectedTaxon: string
  location: LocationFilter
  manualSide: SideAndes | null
}>()

const emit = defineEmits<{
  (e: 'update:manual-side', side: SideAndes | null): void
}>()

const { locale, t } = useI18n()

const manifest = ref<ConfirmarVisualManifest | null>(null)
const taxIndex = ref<ConfirmarTaxonomyIndex | null>(null)
const fieldNotes = ref<ConfirmarFieldNotesDoc | null>(null)

const preferredPairId = ref<string | null>(null)
const preferredCardId = ref<string | null>(null)
const expanded = ref(false)
/** Guide shown in the full dialog; region switches there stay inside it. */
const openGuideId = ref<string | null>(null)

onMounted(async () => {
  const [m, idx, notes] = await Promise.all([
    loadConfirmarManifest().catch(() => null),
    loadConfirmarTaxonomyIndex().catch(() => null),
    loadConfirmarFieldNotes().catch(() => null),
  ])
  manifest.value = m
  taxIndex.value = idx
  fieldNotes.value = notes
})

watch(
  () => [props.result, props.selectedTaxon],
  () => {
    preferredPairId.value = null
    preferredCardId.value = null
    expanded.value = false
  },
)

const locCtx = computed(() => confirmarContextForLoc(props.location, props.manualSide))
const unchosenCtx = computed(() => confirmarContextForLoc(props.location, null))

const topPredictions = computed(() =>
  props.result.species.slice(0, 6).map(([name, p, , subs]) => ({
    name,
    p,
    subspecies: subs.map(([sn, sp]) => ({ name: sn, p: sp })),
  })),
)

const match = computed<ConfirmarCardMatch | null>(() => {
  if (!manifest.value || locCtx.value.hide) return null
  return resolveConfirmarForSide(
    manifest.value,
    {
      topPredictions: topPredictions.value,
      comparedSpecies: props.selectedTaxon || null,
      sideAndes: locCtx.value.sideAndes,
      sideLean: locCtx.value.sideLean,
      locale: locale.value as ConfirmarLocale,
      preferredCardId: preferredCardId.value,
      preferredPairId: preferredPairId.value,
    },
    props.manualSide,
    unchosenCtx.value,
  )
})

const taxCard = computed<ConfirmarTaxonomyCard | null>(() => {
  if (!match.value?.cardId || !taxIndex.value) return null
  return taxIndex.value.cards.find((c) => c.cardId === match.value!.cardId) ?? null
})

const auditedNote = computed(() =>
  fieldNoteForCard(fieldNotes.value, match.value?.cardId, locale.value as ConfirmarLocale),
)

const surfaceBadgeInfo = computed<{ label: string; caution: boolean } | null>(() => {
  const card = taxCard.value
  if (!card) {
    if (!match.value?.viewBadge) return null
    return { label: match.value.viewBadge, caution: false }
  }
  if (card.surface === 'both') return { label: t('confirmar.surfaceBoth'), caution: false }
  if (card.surface === 'upper') return { label: t('confirmar.surfaceUpper'), caution: true }
  if (card.surface === 'under') return { label: t('confirmar.surfaceUnder'), caution: true }
  return { label: t('confirmar.surfaceRestricted'), caution: true }
})

function sideDisplayName(side: SideAndes): string {
  return side === 'East' ? t('guides.regionEast') : t('guides.regionWest')
}
</script>

<template>
  <!-- Non-trapping side_empty notice -->
  <section
    v-if="match && match.displayKind === 'side_empty'"
    class="confirmar-card card card--guide"
    :aria-label="t('confirmar.heading')"
  >
    <div class="confirmar-row">
      <div class="confirmar-lead">
        <BookOpen :size="20" :stroke-width="2" class="icon-guide" aria-hidden="true" />
        <span class="text-control">
          {{ t('confirmar.sideEmpty', { side: match.chosenSide ? sideDisplayName(match.chosenSide) : '' }) }}
        </span>
      </div>
      <div class="confirmar-actions">
        <button
          v-if="match.alternateSide"
          type="button"
          class="btn btn--primary"
          @click="emit('update:manual-side', match.alternateSide)"
        >
          {{ t('confirmar.switchToSide', { side: sideDisplayName(match.alternateSide) }) }}
        </button>
        <button type="button" class="btn btn--subtle" @click="openGuidesBrowse()">
          {{ t('confirmar.browseGuides') }}
        </button>
      </div>
    </div>
  </section>

  <!-- Honest note amber info state ("not reliably separable in photos") -->
  <section
    v-else-if="match && match.displayKind === 'honest_note'"
    class="confirmar-card card card--warn"
    :aria-label="t('confirmar.heading')"
  >
    <div class="confirmar-row">
      <div class="confirmar-lead">
        <Info :size="20" :stroke-width="2" class="icon-warn" aria-hidden="true" />
        <div class="confirmar-text">
          <div class="confirmar-pair">
            <span class="taxon-italic">{{ match.taxonA }}</span> <span class="vs-sep">vs.</span> <span class="taxon-italic">{{ match.taxonB }}</span>
          </div>
          <p class="text-meta" style="margin: 2px 0 0">{{ match.honestNote }}</p>
        </div>
      </div>
      <div class="confirmar-actions">
        <button type="button" class="btn btn--subtle" @click="openGuidesBrowse(match.taxonA)">
          {{ t('confirmar.browseGuides') }}
        </button>
      </div>
    </div>
  </section>

  <!-- Active Confirmar visual guide card (preserve cobalt blue guide frame even when surface badge is amber!) -->
  <section
    v-else-if="match && match.displayKind === 'card'"
    class="confirmar-card card card--guide"
    :aria-label="t('confirmar.heading')"
  >
    <div class="confirmar-row">
      <div class="confirmar-lead">
        <BookOpen :size="20" :stroke-width="2" class="icon-guide" aria-hidden="true" />
        <div class="confirmar-text">
          <div class="confirmar-badges">
            <span class="text-meta" style="font-weight: 700; color: var(--semantic-guide)">
              {{ t('confirmar.heading') }}
            </span>
            <span v-if="match.regionBadge" class="badge">
              {{ match.regionBadge }}
            </span>
            <span
              v-if="surfaceBadgeInfo"
              class="badge"
              :class="surfaceBadgeInfo.caution ? 'badge--warn' : 'badge--guide'"
            >
              <AlertTriangle v-if="surfaceBadgeInfo.caution" :size="13" :stroke-width="2" aria-hidden="true" />
              <BookOpen v-else :size="13" :stroke-width="2" aria-hidden="true" />
              <span>{{ surfaceBadgeInfo.label }}</span>
            </span>
          </div>

          <div class="confirmar-pair">
            <span class="taxon-italic">{{ match.taxonA }}</span> <span class="vs-sep">vs.</span> <span class="taxon-italic">{{ match.taxonB }}</span>
          </div>
        </div>
      </div>

      <div class="confirmar-actions">
        <button
          type="button"
          class="btn btn--primary"
          :aria-expanded="expanded"
          @click="expanded = !expanded"
        >
          <span>{{ expanded ? t('confirmar.closeGuide') : t('confirmar.openGuide') }}</span>
          <ChevronUp v-if="expanded" :size="18" :stroke-width="2" aria-hidden="true" />
          <ChevronDown v-else :size="18" :stroke-width="2" aria-hidden="true" />
        </button>
        <button type="button" class="btn btn--subtle" @click="openGuidesBrowse(match.taxonA)">
          {{ t('confirmar.browseGuides') }}
        </button>
      </div>
    </div>

    <!-- Partial subspecies region hint -->
    <p v-if="match.regionFallback && match.canSwitchRegion" class="text-meta" style="margin: 0">
      {{ t('confirmar.partialSspHint') }}
    </p>

    <!-- Audited PILOT10 field note (strictly only for matching audited cards) -->
    <!-- The open guide shows the same note itself -->
    <div v-if="auditedNote && !expanded" class="field-audit-note fact-box">
      <AlertTriangle
        v-if="auditedNote.severity === 'caution'"
        :size="16"
        :stroke-width="2"
        class="icon-warn"
        aria-hidden="true"
      />
      <Info v-else :size="16" :stroke-width="2" class="icon-guide" aria-hidden="true" />
      <span class="text-meta" style="color: var(--ink-primary)">{{ auditedNote.text }}</span>
    </div>

    <!-- Pair & Region switchers -->
    <div v-if="(match.guideOptions && match.guideOptions.length > 1) || match.alternateCards.length > 1" class="switch-row">
      <div v-if="match.guideOptions && match.guideOptions.length > 1" class="switch-group">
        <span class="text-meta">{{ t('confirmar.pairSwitch') }}:</span>
        <button
          v-for="opt in match.guideOptions"
          :key="opt.pairId"
          type="button"
          class="switch-pill"
          :class="{ 'is-active': match.pairId === opt.pairId }"
          @click="preferredPairId = opt.pairId; preferredCardId = null"
        >
          <span class="taxon-italic">{{ opt.label }}</span>
        </button>
      </div>

      <div v-if="match.alternateCards.length > 1" class="switch-group">
        <span class="text-meta">{{ t('confirmar.regionSwitch') }}:</span>
        <button
          v-for="alt in match.alternateCards"
          :key="alt.cardId"
          type="button"
          class="switch-pill"
          :class="{ 'is-active': match.cardId === alt.cardId }"
          @click="preferredCardId = alt.cardId"
        >
          {{ alt.regionBadge }}
        </button>
      </div>
    </div>

    <!-- Expandable guide, with its own PDF actions -->
    <div v-if="expanded && match.cardId" class="plate-panel">
      <button type="button" class="btn btn--subtle open-full-guide" @click="openGuideId = match.cardId">
        <Maximize2 :size="16" :stroke-width="2" aria-hidden="true" />
        <span>{{ t('nativeGuide.openFull') }}</span>
      </button>
      <ConfirmarNativeGuide :card-id="match.cardId" :has-region-switcher="match.alternateCards.length > 1" @open-packs="navigateTo('packs')" />
    </div>
    <ConfirmarGuideDialog v-model:card-id="openGuideId" />
  </section>

  <!-- Quiet fallback when no pair matches -->
  <section v-else-if="manifest && !locCtx.hide" class="confirmar-card card" :aria-label="t('confirmar.heading')">
    <div class="confirmar-row">
      <div class="confirmar-lead">
        <BookOpen :size="20" :stroke-width="2" class="icon-guide" aria-hidden="true" />
        <span class="text-meta">{{ t('guides.noMatchingGuides') }}</span>
      </div>
      <button type="button" class="btn btn--subtle" @click="openGuidesBrowse()">
        {{ t('confirmar.browseGuides') }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.confirmar-card {
  padding: var(--space-2) var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.confirmar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.confirmar-lead {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  flex: 1 1 280px;
}

.confirmar-text {
  min-width: 0;
}

.confirmar-badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.confirmar-pair {
  font-size: var(--text-body);
  font-weight: 700;
  color: var(--ink-primary);
  margin-top: 2px;
}

.vs-sep {
  font-weight: 500;
  color: var(--ink-muted);
}

.confirmar-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.field-audit-note {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
}

.switch-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-4);
}

.switch-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.switch-pill {
  min-height: var(--touch-target);
  padding: 6px 12px;
  border-radius: var(--radius-control);
  border: 1px solid var(--border-subtle);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: var(--text-meta);
  cursor: pointer;
}

.switch-pill.is-active {
  background-color: var(--bg-recessed);
  color: var(--accent-primary);
  border-color: var(--border-control);
  box-shadow: var(--selected-bar);
  font-weight: 600;
}

.plate-panel {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--space-2);
}

.plate-panel > .native-guide,
.plate-panel > .native-guide__failed {
  align-self: stretch;
}

.icon-guide {
  color: var(--semantic-guide);
  flex-shrink: 0;
}

.icon-warn {
  color: var(--semantic-warn);
  flex-shrink: 0;
}
</style>
