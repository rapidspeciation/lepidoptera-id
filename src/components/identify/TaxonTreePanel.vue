<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { AlertTriangle, ChevronDown, ChevronRight, Info, Search, X } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import type { IdentifyResult } from '../../lib/inference/types'
import { formerlyText, loadTaxonNames } from '../../lib/taxonomy/taxonNames'
import {
  buildTree,
  defaultExpansion,
  expandEverything,
  extraRows,
  filterTreeRowsByQuery,
  flattenTree,
  genusOf,
  probIndex,
  speciesCandidates,
  subspeciesCandidates,
  treeKeyAction,
  type FlatTreeRow,
  type GenusNode,
  type SpeciesNode,
  type SubspeciesNode,
} from '../../lib/taxonomy/taxonTree'

const props = defineProps<{
  result: IdentifyResult
  selectedTaxon: string
}>()

const emit = defineEmits<{
  (e: 'select-taxon', taxon: string): void
}>()

const { locale, t, fmtPct } = useI18n()

const searchQuery = ref('')
const expandedGenera = ref<Set<string>>(new Set())
const expandedSpecies = ref<Set<string>>(new Set())
const allSpeciesSet = ref<Set<string>>(new Set())
const allSubspeciesSet = ref<Set<string>>(new Set())
const showAllGenera = ref(false)
const phoneExpanded = ref(false)
const phoneSearchOpen = ref(false)
const focusedKey = ref<string>('')
const openTooltipKey = ref<string | null>(null)
const treeContainerRef = ref<HTMLElement | null>(null)
const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1366)
const isPhone = computed(() => viewportWidth.value < 768)

const onResize = () => {
  viewportWidth.value = window.innerWidth
}
onMounted(() => window.addEventListener('resize', onResize))
onUnmounted(() => window.removeEventListener('resize', onResize))

void loadTaxonNames().catch(() => false)

const rawTree = computed<GenusNode[]>(() => buildTree(props.result))
const filteredTree = computed<GenusNode[]>(() =>
  searchQuery.value.trim() ? filterTreeRowsByQuery(rawTree.value, searchQuery.value) : rawTree.value,
)
const probs = computed(() => probIndex(props.result))

watch(
  () => props.result,
  (res) => {
    const tree = buildTree(res)
    const topSp = res.species[0]?.[0]
    const def = defaultExpansion(tree, { topSpecies: topSp, selected: props.selectedTaxon })
    expandedGenera.value = def.genera
    expandedSpecies.value = def.species
    allSpeciesSet.value = def.allSpecies
    allSubspeciesSet.value = def.allSubspecies
    showAllGenera.value = false
    openTooltipKey.value = null
  },
  { immediate: true },
)

const flatRows = computed<FlatTreeRow[]>(() => {
  const searching = Boolean(searchQuery.value.trim())
  const generaSet = searching ? expandEverything(filteredTree.value).genera : expandedGenera.value
  const speciesSet = searching ? expandEverything(filteredTree.value).species : expandedSpecies.value

  return flattenTree(filteredTree.value, {
    genera: generaSet,
    species: speciesSet,
    allSpecies: allSpeciesSet.value,
    allSubspecies: allSubspeciesSet.value,
    showAllGenera: searching || showAllGenera.value,
    extraSpecies: (g: GenusNode) =>
      extraRows(
        speciesCandidates(props.result, g.taxon),
        g.species.map((s) => s.taxon),
        probs.value.species,
        'species',
      ) as SpeciesNode[],
    extraSubspecies: (s: SpeciesNode) =>
      extraRows(
        subspeciesCandidates(props.result, s.taxon),
        s.subspecies.map((ss) => ss.taxon),
        probs.value.subspecies,
        'subspecies',
      ) as SubspeciesNode[],
  })
})

/**
 * Highest-ranked distinct competing alternative (different species/genus from winning top match)
 * surfaced in the collapsed phone preview so users immediately see what else to compare against.
 */
const phoneCompetingRow = computed<FlatTreeRow | null>(() => {
  const res = props.result
  const winSp = res.headline.kind === 'species' ? res.headline.name : (res.species[0]?.[0] ?? '')
  const winGenus = res.headline.kind === 'genus' ? res.headline.genus : genusOf(winSp)

  // Prefer the highest-ranked competing species (e.g. Melinaea menophilus when Heliconius numata won)
  const diffGenusSp = res.species.find(([sp]) => sp !== winSp && genusOf(sp) !== winGenus)
  const anyOtherSp = res.species.find(([sp]) => sp !== winSp)
  const chosenSp = anyOtherSp && (!diffGenusSp || anyOtherSp[1] >= diffGenusSp[1]) ? anyOtherSp : diffGenusSp
  if (chosenSp) {
    return {
      key: `alt:s:${chosenSp[0]}`,
      kind: 'species',
      level: 1,
      taxon: chosenSp[0],
      rank: 'species',
      prob: chosenSp[1],
      oor: Boolean(chosenSp[2]),
      parent: null,
      expandable: false,
      open: false,
    }
  }
  const otherGenus = res.genus.find(([g]) => g !== winGenus)
  if (otherGenus) {
    return {
      key: `alt:g:${otherGenus[0]}`,
      kind: 'genus',
      level: 1,
      taxon: otherGenus[0],
      rank: 'genus',
      prob: otherGenus[1],
      oor: Boolean(otherGenus[2]),
      parent: null,
      expandable: false,
      open: false,
    }
  }
  return null
})

const isPhoneCollapsed = computed(
  () => isPhone.value && !phoneExpanded.value && !searchQuery.value.trim(),
)

const displayedRows = computed<FlatTreeRow[]>(() => {
  if (isPhoneCollapsed.value && phoneCompetingRow.value) {
    return [phoneCompetingRow.value]
  }
  return flatRows.value
})

watch(
  displayedRows,
  (rows) => {
    if (!rows.length) {
      focusedKey.value = ''
    } else if (!rows.some((r) => r.key === focusedKey.value)) {
      focusedKey.value = rows[0].key
    }
  },
  { immediate: true },
)

function toggleRow(row: FlatTreeRow) {
  if (row.kind === 'genus') {
    const next = new Set(expandedGenera.value)
    if (next.has(row.taxon)) next.delete(row.taxon)
    else next.add(row.taxon)
    expandedGenera.value = next
  } else if (row.kind === 'species') {
    const next = new Set(expandedSpecies.value)
    if (next.has(row.taxon)) next.delete(row.taxon)
    else next.add(row.taxon)
    expandedSpecies.value = next
  } else if (row.kind === 'all-species') {
    const next = new Set(allSpeciesSet.value)
    if (next.has(row.taxon)) next.delete(row.taxon)
    else next.add(row.taxon)
    allSpeciesSet.value = next
  } else if (row.kind === 'all-subspecies') {
    const next = new Set(allSubspeciesSet.value)
    if (next.has(row.taxon)) next.delete(row.taxon)
    else next.add(row.taxon)
    allSubspeciesSet.value = next
  } else if (row.kind === 'more-genera') {
    showAllGenera.value = !showAllGenera.value
  }
}

function activateRow(row: FlatTreeRow) {
  focusedKey.value = row.key
  if (row.kind === 'all-species' || row.kind === 'all-subspecies' || row.kind === 'more-genera') {
    toggleRow(row)
    return
  }
  emit('select-taxon', row.taxon)
}

function onRowKeydown(e: KeyboardEvent, row: FlatTreeRow) {
  const act = treeKeyAction(displayedRows.value, row.key, e.key)
  if (!act) return
  e.preventDefault()
  if ('focus' in act) {
    focusedKey.value = act.focus
    void nextTick(() => {
      const el = treeContainerRef.value?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(act.focus)}"]`)
      el?.focus()
    })
  } else if ('toggle' in act) {
    toggleRow(row)
  } else if ('select' in act) {
    activateRow(row)
  }
}

function expandAllToggle() {
  const allOpen =
    rawTree.value.length > 0 && rawTree.value.every((g) => expandedGenera.value.has(g.taxon))
  if (allOpen) {
    const def = defaultExpansion(rawTree.value, {
      topSpecies: props.result.species[0]?.[0],
      selected: props.selectedTaxon,
    })
    expandedGenera.value = def.genera
    expandedSpecies.value = def.species
  } else {
    const exp = expandEverything(rawTree.value)
    expandedGenera.value = exp.genera
    expandedSpecies.value = exp.species
    showAllGenera.value = true
  }
}

function rowFormerNote(taxon: string): string {
  return formerlyText(taxon, locale.value)
}

/** Every row shows the model's raw share, so a parent is never below its child. Confidence stays in TopMatchCard. */
const hasShare = (row: FlatTreeRow) => row.prob !== null && row.prob !== undefined && row.prob >= 0

function rowBarWidth(prob: number | null | undefined): string {
  if (prob === null || prob === undefined || prob < 0) return '0%'
  return `${Math.max(2, Math.min(100, Math.round(prob * 100)))}%`
}

function toggleFormerTooltip(key: string) {
  openTooltipKey.value = openTooltipKey.value === key ? null : key
}
</script>

<template>
  <aside
    class="tree-panel card"
    :class="{ 'is-collapsed': isPhoneCollapsed }"
    :aria-label="t('tree.heading')"
  >
    <header class="tree-head">
      <div class="tree-head__titles">
        <h2 class="text-section tree-head__title">{{ t('tree.heading') }}</h2>
        <p class="tree-head__note text-meta">{{ t('tree.scoreNote') }}</p>
      </div>
      <div class="tree-head__actions">
        <button
          type="button"
          class="icon-btn phone-search-btn"
          :aria-expanded="phoneSearchOpen || Boolean(searchQuery)"
          :aria-label="t('tree.searchPlaceholder')"
          :title="t('tree.searchPlaceholder')"
          @click="phoneSearchOpen = !phoneSearchOpen"
        >
          <Search :size="18" :stroke-width="2" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="btn btn--subtle tree-action-btn"
          @click="expandAllToggle"
        >
          {{ showAllGenera ? t('tree.collapseAll') : t('tree.expandAll') }}
        </button>
        <button
          type="button"
          class="btn btn--subtle tree-action-btn phone-expand-btn"
          :aria-expanded="phoneExpanded"
          :aria-label="phoneExpanded ? t('tree.collapseAll') : t('tree.showFullTree')"
          @click="phoneExpanded = !phoneExpanded"
        >
          <span class="tree-label-full">{{ phoneExpanded ? t('tree.collapseAll') : t('tree.showFullTree') }}</span>
          <span class="tree-label-compact">{{ phoneExpanded ? t('tree.collapseAll') : t('tree.showFullTreeCompact') }}</span>
        </button>
      </div>
    </header>

    <div class="tree-search" :class="{ 'is-phone-open': phoneSearchOpen || Boolean(searchQuery) }">
      <Search :size="16" :stroke-width="2" class="tree-search__icon" aria-hidden="true" />
      <input
        v-model="searchQuery"
        type="search"
        class="tree-search__input"
        :placeholder="t('tree.searchPlaceholder')"
        :aria-label="t('tree.searchPlaceholder')"
      />
      <button
        v-if="searchQuery"
        type="button"
        class="icon-btn tree-search__clear"
        :aria-label="t('tree.clearSearch')"
        @click="searchQuery = ''"
      >
        <X :size="16" :stroke-width="2" aria-hidden="true" />
      </button>
    </div>

    <div
      ref="treeContainerRef"
      class="tree-list"
      :class="{ 'is-phone-expanded': phoneExpanded }"
      role="tree"
      :aria-label="t('tree.heading')"
    >
      <div
        v-for="row in displayedRows"
        :key="row.key"
        role="treeitem"
        :data-row-key="row.key"
        :data-competing-alt="isPhoneCollapsed && row.key.startsWith('alt:') ? 'true' : undefined"
        :tabindex="focusedKey === row.key ? 0 : -1"
        :aria-level="row.level"
        :aria-expanded="row.expandable ? Boolean(row.open) : undefined"
        :aria-selected="row.taxon ? row.taxon === selectedTaxon : undefined"
        class="tree-row"
        :class="[
          `tree-row--lvl-${row.level}`,
          {
            'is-selected': Boolean(row.taxon) && row.taxon === selectedTaxon,
            'is-action':
              row.kind === 'all-species' ||
              row.kind === 'all-subspecies' ||
              row.kind === 'more-genera',
          },
        ]"
        @click="activateRow(row)"
        @keydown="onRowKeydown($event, row)"
      >
        <!-- Action rows (+ All species / + All subspecies / More genera) -->
        <template v-if="row.kind === 'all-species'">
          <span class="tree-row__action-label">
            {{ t('tree.allSpecies', { count: row.count ?? 0, genus: row.taxon }) }}
          </span>
        </template>
        <template v-else-if="row.kind === 'all-subspecies'">
          <span class="tree-row__action-label">
            {{ t('tree.allSubspecies', { count: row.count ?? 0 }) }}
          </span>
        </template>
        <template v-else-if="row.kind === 'more-genera'">
          <span class="tree-row__action-label">
            {{ row.open ? t('tree.fewerGenera') : t('tree.moreGenera', { count: row.count ?? 0 }) }}
          </span>
        </template>

        <!-- Taxon rows -->
        <template v-else>
          <button
            v-if="row.expandable"
            type="button"
            class="tree-chevron"
            tabindex="-1"
            :aria-label="row.open ? t('tree.collapseAll') : t('tree.expandAll')"
            @click.stop="toggleRow(row)"
          >
            <ChevronDown v-if="row.open" :size="16" :stroke-width="2" aria-hidden="true" />
            <ChevronRight v-else :size="16" :stroke-width="2" aria-hidden="true" />
          </button>
          <span v-else class="tree-chevron-spacer" aria-hidden="true" />

          <div class="tree-row__main">
            <div class="tree-row__top">
              <span class="taxon-italic tree-row__name">{{ row.taxon }}</span>

              <button
                v-if="rowFormerNote(row.taxon)"
                type="button"
                class="former-btn"
                :aria-label="rowFormerNote(row.taxon)"
                :title="rowFormerNote(row.taxon)"
                @click.stop="toggleFormerTooltip(row.key)"
              >
                <Info :size="14" :stroke-width="2" aria-hidden="true" />
              </button>

              <span v-if="row.oor" class="badge badge--warn oor-pill" :title="result.oorTitle">
                <AlertTriangle :size="12" :stroke-width="2" aria-hidden="true" />
                <span>{{ t('location.outsideRegion') }}</span>
              </span>

              <span
                v-if="hasShare(row)"
                class="mono-num tree-row__pct"
                :title="t('tree.rawShareTip')"
              >
                {{ fmtPct(row.prob!, false) }}
              </span>
            </div>

            <div
              v-if="openTooltipKey === row.key && rowFormerNote(row.taxon)"
              class="former-inline text-meta"
            >
              {{ rowFormerNote(row.taxon) }}
            </div>

            <div v-if="hasShare(row)" class="prob-track" aria-hidden="true">
              <div
                class="prob-fill"
                :class="{ 'is-oor': row.oor }"
                :style="{ width: rowBarWidth(row.prob) }"
              />
            </div>
          </div>
        </template>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.tree-panel {
  padding: var(--space-2) var(--space-3);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.tree-head__titles {
  min-width: 0;
}

.tree-head__note {
  margin: 0;
}

.tree-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.tree-head__title {
  font-size: var(--text-section);
}

.tree-head__actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.tree-action-btn {
  min-height: var(--touch-target);
  padding: 4px 10px;
  font-size: var(--text-meta);
}

.phone-expand-btn,
.phone-search-btn {
  display: none;
}

.tree-search {
  position: relative;
  display: flex;
  align-items: center;
}

.tree-search__icon {
  position: absolute;
  left: 10px;
  color: var(--ink-muted);
  pointer-events: none;
}

.tree-search__input {
  width: 100%;
  min-height: var(--touch-target);
  padding: var(--space-2) 44px var(--space-2) 34px;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: var(--text-control);
}

.tree-search__clear {
  position: absolute;
  right: 0;
  border: 0;
  background: transparent;
}

.tree-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 294px;
  overflow-y: auto;
  padding-right: 2px;
}

.tree-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: var(--touch-target);
  padding: 4px var(--space-2);
  border-radius: var(--radius-control);
  border: 1px solid transparent;
  cursor: pointer;
}

.tree-row:hover {
  background-color: var(--bg-recessed);
}

.tree-row.is-selected {
  background-color: var(--bg-recessed);
  border-color: var(--accent-primary);
  border-left: 4px solid var(--accent-primary);
}

.tree-row--lvl-2 {
  padding-left: var(--space-4);
}

.tree-row--lvl-3 {
  padding-left: var(--space-6);
}

.tree-row.is-action {
  color: var(--semantic-guide);
  font-size: var(--text-meta);
  font-weight: 600;
}

.tree-chevron {
  width: var(--touch-target);
  height: var(--touch-target);
  border: 0;
  background: transparent;
  color: var(--ink-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  border-radius: var(--radius-tag);
}

.tree-chevron-spacer {
  width: 24px;
  flex-shrink: 0;
}

.tree-row__main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.tree-row__top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.tree-row__name {
  font-size: var(--text-control);
  color: var(--ink-primary);
  font-weight: 500;
  overflow-wrap: anywhere;
  min-width: 0;
  flex: 1;
}

.tree-row.is-selected .tree-row__name {
  font-weight: 700;
}

.tree-row__pct {
  font-size: var(--text-meta);
  font-weight: 600;
  color: var(--ink-secondary);
  flex-shrink: 0;
}

.former-btn {
  min-width: var(--touch-target);
  min-height: var(--touch-target);
  border: 0;
  background: transparent;
  color: var(--ink-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  border-radius: var(--radius-tag);
}

.former-inline {
  font-style: italic;
}

.oor-pill {
  font-size: 0.7rem;
  padding: 1px 5px;
  flex-shrink: 0;
}

.prob-track {
  height: 4px;
  background-color: var(--bg-recessed);
  border-radius: 2px;
  overflow: hidden;
}

.tree-row.is-selected .prob-track {
  background-color: var(--bg-surface);
}

.prob-fill {
  height: 100%;
  background-color: var(--accent-primary);
  border-radius: 2px;
}

.prob-fill.is-oor {
  background-color: var(--semantic-warn);
}

.tree-label-compact {
  display: none;
}

@media (max-width: 999px) {
  .tree-action-btn:not(.phone-expand-btn) {
    display: none;
  }

  .phone-expand-btn,
  .phone-search-btn {
    display: inline-flex;
  }

  .tree-search:not(.is-phone-open) {
    display: none;
  }

  .tree-list {
    max-height: 156px;
  }

  .tree-list.is-phone-expanded {
    max-height: none;
  }
}

/* Short phones: one 44px header line keeps the first candidate above the bottom bar. The note returns when open. */
@media (max-width: 767px) and (max-height: 700px) {
  .tree-panel {
    padding-block: 4px;
    gap: 4px;
  }

  .tree-panel.is-collapsed .tree-head__note {
    display: none;
  }
}

/* The short button label keeps the header note on one line */
@media (max-width: 420px) {
  .tree-label-full {
    display: none;
  }

  .tree-label-compact {
    display: inline;
  }

  .phone-expand-btn {
    white-space: nowrap;
    padding: 4px 10px;
  }
}
</style>
