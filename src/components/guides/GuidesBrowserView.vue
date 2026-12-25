<script setup lang="ts">
import { computed, nextTick, onActivated, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  Info,
  Loader2,
  Maximize2,
  Search,
  X,
} from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import {
  refreshPackSnapshot,
  guidesInitialSearch,
  guidesSubTab,
  isOnline,
  navigateTo,
  openLightbox,
  packManager,
  packSnapshot,
  refClient,
} from '../../lib/appState'
import { canSharePdf } from '../../lib/confirmar/exportGuidePdf'
import { loadNativeGuides, panelUrl, type NativeGuideDoc } from '../../lib/confirmar/nativeGuides'
import { countryName } from '../../lib/geo/countries'
import type { TaxonomyData } from '../../lib/inference/types'
import {
  taxonSearchLinks,
  type ExternalGuideLink,
  type ReferencePhoto,
  type ReferenceResult,
} from '../../lib/media/refPhotos'
import {
  fieldNoteForCard,
  filterConfirmarCards,
  guidesForTaxon,
  loadConfirmarFieldNotes,
  loadConfirmarTaxonomyIndex,
  type ConfirmarFieldNotesDoc,
  type ConfirmarLocale,
  type ConfirmarSurface,
  type ConfirmarTaxonomyCard,
  type ConfirmarTaxonomyIndex,
  type TaxonGuideMatch,
} from '../../lib/taxonomy/confirmarRouter'
import { foldDiacritics, loadTaxonNames } from '../../lib/taxonomy/taxonNames'
import { loadTaxonomyData, taxonLineage } from '../../lib/taxonomy/taxonomyData'
import {
  searchTaxonVocab,
  type TaxonVocabDoc,
  type VocabSearchHit,
} from '../../lib/taxonomy/taxonTree'
import ConfirmarGuideDialog from './ConfirmarGuideDialog.vue'
import GuidePreview from './GuidePreview.vue'
import GuidePdfActions from './GuidePdfActions.vue'
import ReferenceFigure from './ReferenceFigure.vue'

const { locale, t, fmtNum } = useI18n()

const baseUrl = (import.meta.env?.BASE_URL ?? './').replace(/\/?$/, '/')

// Confirmar state
const taxIndex = ref<ConfirmarTaxonomyIndex | null>(null)
/** Versions the previews, so the ones saved with the guides pack are found. */
const guideDoc = shallowRef<NativeGuideDoc | null>(null)
const shareable = canSharePdf()
const fieldNotes = ref<ConfirmarFieldNotesDoc | null>(null)
const query = ref('')
const regionFilter = ref<'all' | 'west' | 'east' | 'both'>('all')
const surfaceFilter = ref<'all' | ConfirmarSurface>('all')
const selectedSubfamily = ref<string | null>(null)
const selectedTribe = ref<string | null>(null)
const selectedGenus = ref<string | null>(null)
const expandedSubs = ref<Set<string>>(new Set())
const expandedTribes = ref<Set<string>>(new Set())
const phoneTreeOpen = ref(false)
/** Guides whose step panels are all saved. The text itself always works offline. */
const cachedGuides = ref<Set<string>>(new Set())
/** Preview URLs that failed to load; cleared to retry on reconnect or when a guide pack changes. */
const failedThumbs = ref<Set<string>>(new Set())
const openGuideId = ref<string | null>(null)

// All Taxa (15,300) state
const TAXA_PAGE = 60
const vocab = ref<TaxonVocabDoc | null>(null)
const vocabFailed = ref(false)
const taxaShown = ref(TAXA_PAGE)
const taxaQuery = ref('')
const selectedTaxonHit = ref<VocabSearchHit | null>(null)
type PhotoSource = 'field' | 'museum'
interface SourceState {
  photos: ReferencePhoto[]
  index: number
  loading: boolean
}
const emptySource = (loading = false): SourceState => ({ photos: [], index: 0, loading })
const taxonPhotos = ref<Record<PhotoSource, SourceState>>({ field: emptySource(), museum: emptySource() })
const guideLinks = ref<ExternalGuideLink[]>([])
const taxonomy = shallowRef<TaxonomyData | null>(null)

/** From 1000px the list stays beside the details; below that the details take its place. */
const wideQuery = window.matchMedia('(min-width: 1000px)')
const isWide = ref(wideQuery.matches)
const onWideChange = (e: MediaQueryListEvent) => { isWide.value = e.matches }
wideQuery.addEventListener('change', onWideChange)
onUnmounted(() => wideQuery.removeEventListener('change', onWideChange))

const taxaListRef = ref<HTMLElement | null>(null)
const taxonDetailRef = ref<HTMLElement | null>(null)
const taxonHeadingRef = ref<HTMLElement | null>(null)

async function refreshCachedCards() {
  cachedGuides.value = await packManager.guides.cachedGuideIds().catch(() => new Set<string>())
}

onActivated(() => { void refreshPackSnapshot() })

async function loadVocab() {
  if (vocab.value) return
  vocabFailed.value = false
  vocab.value = await fetch(`${baseUrl}data/taxon_vocab.json`, { credentials: 'same-origin' })
    .then((r) => r.ok ? r.json() : null)
    .catch(() => null)
  vocabFailed.value = !vocab.value
}

watch(guidesSubTab, (tab) => {
  if (tab !== 'all-taxa') return
  void loadVocab()
  void Promise.all([loadTaxonomyData(), loadTaxonNames().catch(() => false)]).then(([data]) => {
    taxonomy.value = data
  })
}, { immediate: true })

onMounted(async () => {
  const [idx, notes, native] = await Promise.all([
    loadConfirmarTaxonomyIndex().catch(() => null),
    loadConfirmarFieldNotes().catch(() => null),
    loadNativeGuides().catch(() => null),
  ])
  guideDoc.value = native
  taxIndex.value = idx
  fieldNotes.value = notes
  if (idx?.tree.length) {
    expandedSubs.value = new Set([idx.tree[0].subfamily])
    if (idx.tree[0].tribes.length) expandedTribes.value = new Set([idx.tree[0].tribes[0].tribe])
  }
  void refreshCachedCards()
})

watch(
  () => packSnapshot.value.guides.cachedBytes,
  () => {
    void refreshCachedCards()
    failedThumbs.value = new Set()
  },
)

watch(isOnline, (online) => {
  if (!online) return
  failedThumbs.value = new Set()
  // Photos already on screen stay; only a taxon with a gap is looked up again.
  if (selectedTaxonHit.value && missingSources.value.length) loadTaxonMedia(selectedTaxonHit.value.taxon)
})

watch(
  () => guidesInitialSearch.value,
  (val) => {
    if (val) {
      query.value = val
      guidesInitialSearch.value = ''
    }
  },
  { immediate: true },
)

const filteredCards = computed<ConfirmarTaxonomyCard[]>(() => {
  if (!taxIndex.value) return []
  return filterConfirmarCards(taxIndex.value.cards, {
    query: query.value,
    region: regionFilter.value,
    surface: surfaceFilter.value,
    subfamily: selectedSubfamily.value,
    tribe: selectedTribe.value,
    genus: selectedGenus.value,
  })
})

const hasActiveFilters = computed(
  () =>
    Boolean(query.value.trim()) ||
    regionFilter.value !== 'all' ||
    surfaceFilter.value !== 'all' ||
    Boolean(selectedSubfamily.value) ||
    Boolean(selectedTribe.value) ||
    Boolean(selectedGenus.value),
)

function clearFilters() {
  query.value = ''
  regionFilter.value = 'all'
  surfaceFilter.value = 'all'
  selectedSubfamily.value = null
  selectedTribe.value = null
  selectedGenus.value = null
}

function selectBranch(sub: string | null, tribe: string | null = null, genus: string | null = null) {
  selectedSubfamily.value = sub
  selectedTribe.value = tribe
  selectedGenus.value = genus
  phoneTreeOpen.value = false
}

function toggleSub(name: string) {
  const next = new Set(expandedSubs.value)
  if (next.has(name)) next.delete(name)
  else next.add(name)
  expandedSubs.value = next
}

function toggleTribe(name: string) {
  const next = new Set(expandedTribes.value)
  if (next.has(name)) next.delete(name)
  else next.add(name)
  expandedTribes.value = next
}

function thumbUrl(card: ConfirmarTaxonomyCard): string {
  const thumb = guideDoc.value?.guides[card.cardId]?.thumb
  return thumb ? panelUrl(thumb, baseUrl) : `${baseUrl}${card.thumb}`
}

function markThumbFailed(url: string) {
  failedThumbs.value = new Set(failedThumbs.value).add(url)
}

function retryThumbs() {
  failedThumbs.value = new Set()
}

function surfaceLabel(surface: ConfirmarSurface): string {
  if (surface === 'both') return t('confirmar.surfaceBoth')
  if (surface === 'upper') return t('confirmar.surfaceUpper')
  if (surface === 'under') return t('confirmar.surfaceUnder')
  return t('confirmar.surfaceRestricted')
}

function cardFieldNote(cardId: string) {
  return fieldNoteForCard(fieldNotes.value, cardId, locale.value as ConfirmarLocale)
}

function openCard(card: ConfirmarTaxonomyCard) {
  openGuideId.value = card.cardId
}

// All Taxa browser logic
const taxaHits = computed<VocabSearchHit[]>(() =>
  searchTaxonVocab(vocab.value, taxaQuery.value, Infinity),
)
const visibleTaxa = computed(() => taxaHits.value.slice(0, taxaShown.value))
watch(taxaQuery, () => {
  taxaShown.value = TAXA_PAGE
  listScrollY = 0
  clearTaxon()
})

const matchingGuides = computed<TaxonGuideMatch[]>(() =>
  selectedTaxonHit.value && taxIndex.value
    ? guidesForTaxon(taxIndex.value.cards, selectedTaxonHit.value.taxon)
    : [],
)

const rankLabel = computed(() => {
  const rank = selectedTaxonHit.value?.rank
  if (rank === 'genus') return t('guides.rankGenus')
  return rank === 'subspecies' ? t('guides.rankSubspecies') : t('guides.rankSpecies')
})

const lineage = computed(() =>
  selectedTaxonHit.value ? taxonLineage(taxonomy.value, selectedTaxonHit.value.taxon) : [],
)

/** Where the loaded photos were taken. It says nothing about where the species lives. */
const photoLocations = computed(() => {
  const names = new Map<string, string>()
  for (const ph of [...taxonPhotos.value.field.photos, ...taxonPhotos.value.museum.photos]) {
    const name = ph.country ? countryName(ph.country, locale.value) : ph.place?.trim()
    if (name && !names.has(foldDiacritics(name))) names.set(foldDiacritics(name), name)
  }
  return [...names.values()]
})

const taxonLinks = computed<ExternalGuideLink[]>(() =>
  selectedTaxonHit.value
    ? [...taxonSearchLinks(selectedTaxonHit.value.taxon, locale.value), ...guideLinks.value]
    : [],
)

const PHOTO_SOURCES = [
  { kind: 'field', label: 'compare.sourceField', none: 'guides.noFieldPhotos' },
  { kind: 'museum', label: 'compare.sourceMuseum', none: 'guides.noMuseumPhotos' },
] as const

const shownSources = computed(() =>
  PHOTO_SOURCES.filter(({ kind }) => taxonPhotos.value[kind].loading || taxonPhotos.value[kind].photos.length > 0),
)
const missingSources = computed(() => PHOTO_SOURCES.filter((s) => !shownSources.value.includes(s)))

let taxaSeq = 0

function clearTaxon() {
  taxaSeq++
  selectedTaxonHit.value = null
}

/** Each source fills in on its own, so a slow or failed one never holds back the others. */
function loadTaxonMedia(taxon: string) {
  const seq = ++taxaSeq
  taxonPhotos.value = { field: emptySource(true), museum: emptySource(true) }
  guideLinks.value = []
  const online = isOnline.value
  const fill = async (kind: PhotoSource, job: Promise<ReferenceResult>) => {
    const photos = await job.then((res) => res.photos).catch(() => [])
    if (seq === taxaSeq) taxonPhotos.value[kind] = { ...emptySource(), photos }
  }
  void fill('field', refClient.fieldReferences(taxon, { max: 6, online, locale: locale.value }))
  void fill('museum', refClient.museumReferences(taxon, { max: 6, online }))
  void refClient.externalLinksFor(taxon).then((links) => {
    if (seq === taxaSeq) guideLinks.value = links
  }, () => {})
}

/** Page scroll of the full list, restored by "Back to results". */
let listScrollY = 0

function taxonRow(taxon: string): HTMLElement | null {
  return taxaListRef.value?.querySelector<HTMLElement>(`[data-taxon="${CSS.escape(taxon)}"]`) ?? null
}

async function pickTaxon(hit: VocabSearchHit) {
  if (!selectedTaxonHit.value) listScrollY = window.scrollY
  selectedTaxonHit.value = hit
  loadTaxonMedia(hit.taxon)
  await nextTick()

  // Keep the active row in sight inside the side list, without moving the page.
  const list = taxaListRef.value
  const row = taxonRow(hit.taxon)
  if (isWide.value && list && row) {
    const listBox = list.getBoundingClientRect()
    const rowBox = row.getBoundingClientRect()
    if (rowBox.top < listBox.top || rowBox.bottom > listBox.bottom) {
      list.scrollTop += rowBox.top - listBox.top - (list.clientHeight - rowBox.height) / 2
    }
  }

  taxonHeadingRef.value?.focus({ preventScroll: true })
  const top = taxonDetailRef.value?.getBoundingClientRect().top ?? 0
  if (top < 56 || top > window.innerHeight / 2) taxonDetailRef.value?.scrollIntoView({ block: 'start' })
}

async function backToResults() {
  const taxon = selectedTaxonHit.value?.taxon
  clearTaxon()
  await nextTick()
  window.scrollTo({ top: listScrollY })
  if (taxon) taxonRow(taxon)?.focus()
}

function openTaxonPhotoLightbox(photos: ReferencePhoto[], index: number) {
  openLightbox(
    photos.map((ph) => ({
      id: ph.id,
      url: ph.url,
      alt: ph.taxon,
      title: ph.taxon,
      italicTitle: true,
      subtitle: ph.place ?? ph.viewLabel ?? undefined,
      credit: ph.source === 'museum_wings' ? t('compare.museumCredit') : ph.credit,
      license: ph.license ?? null,
      licenseUrl: ph.licenseUrl ?? null,
      sourceUrl: ph.sourceUrl ?? null,
      isMuseum: ph.source === 'museum_wings',
    })),
    index,
  )
}

const guidesCount = computed(() => taxIndex.value?.counts.cards ?? 91)
const allTaxaCount = computed(() => vocab.value?.counts.leaves ?? 15300)
const offlineCoverageText = computed(() => {
  const { cached, total } = packSnapshot.value.guides
  return t('guides.cachedCount', { cached, total })
})
</script>

<template>
  <div class="guides-view">
    <!-- Top heading + 2-segment switcher -->
    <header class="guides-header">
      <div class="guides-header__left">
        <h1 class="text-title guides-title">{{ t('guides.heading') }}</h1>
        <span class="badge mono-num">{{ offlineCoverageText }}</span>
      </div>

      <div class="mode-switch" role="tablist" :aria-label="t('guides.heading')">
        <button
          type="button"
          role="tab"
          :aria-selected="guidesSubTab === 'confirmar'"
          class="mode-switch__btn"
          :class="{ 'is-active': guidesSubTab === 'confirmar' }"
          @click="guidesSubTab = 'confirmar'"
        >
          <span class="tab-long">{{ t('guides.tabConfirmar', { count: fmtNum(guidesCount) }) }}</span>
          <span class="tab-short">{{ t('guides.tabConfirmarShort', { count: fmtNum(guidesCount) }) }}</span>
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="guidesSubTab === 'all-taxa'"
          class="mode-switch__btn"
          :class="{ 'is-active': guidesSubTab === 'all-taxa' }"
          @click="guidesSubTab = 'all-taxa'"
        >
          <span class="tab-long">{{ t('guides.tabAllTaxa', { count: fmtNum(allTaxaCount) }) }}</span>
          <span class="tab-short">{{ t('guides.tabAllTaxaShort', { count: fmtNum(allTaxaCount) }) }}</span>
        </button>
      </div>
    </header>

    <!-- MODE 1: CONFIRMAR GUIDES -->
    <template v-if="guidesSubTab === 'confirmar'">
      <!-- Search + Region + Surface filter bar -->
      <section class="filter-bar card">
        <div class="search-box">
          <Search :size="18" :stroke-width="2" class="search-box__icon" aria-hidden="true" />
          <input
            v-model="query"
            type="search"
            class="search-box__input"
            :placeholder="t('guides.searchConfirmar')"
            :aria-label="t('guides.searchConfirmar')"
          />
          <button
            v-if="query"
            type="button"
            class="icon-btn search-box__clear"
            :aria-label="t('tree.clearSearch')"
            @click="query = ''"
          >
            <X :size="16" :stroke-width="2" aria-hidden="true" />
          </button>
        </div>

        <div class="filter-pills">
          <div class="pill-group desktop-filter-pills" role="group" :aria-label="t('confirmar.regionSwitch')">
            <button
              v-for="r in [
                { id: 'all' as const, label: t('guides.regionAll') },
                { id: 'west' as const, label: t('guides.regionWest') },
                { id: 'east' as const, label: t('guides.regionEast') },
                { id: 'both' as const, label: t('guides.regionBoth') },
              ]"
              :key="r.id"
              type="button"
              class="filter-pill"
              :class="{ 'is-active': regionFilter === r.id }"
              :aria-pressed="regionFilter === r.id"
              @click="regionFilter = r.id"
            >
              {{ r.label }}
            </button>
          </div>

          <div class="pill-group desktop-filter-pills" role="group" :aria-label="t('guides.surfaceAll')">
            <button
              v-for="sf in [
                { id: 'all' as const, label: t('guides.surfaceAll') },
                { id: 'both' as const, label: t('guides.surfaceBoth') },
                { id: 'upper' as const, label: t('guides.surfaceUpper') },
                { id: 'under' as const, label: t('guides.surfaceUnder') },
                { id: 'restricted' as const, label: t('guides.surfaceRestricted') },
              ]"
              :key="sf.id"
              type="button"
              class="filter-pill"
              :class="{ 'is-active': surfaceFilter === sf.id }"
              :aria-pressed="surfaceFilter === sf.id"
              @click="surfaceFilter = sf.id"
            >
              {{ sf.label }}
            </button>
          </div>

          <!-- Compact 44px phone selects on row 1 + Taxonomy tree button on row 2 (zero clipping at 390px) -->
          <div class="phone-filter-stack">
            <div class="phone-filter-row">
              <select
                v-model="regionFilter"
                class="phone-filter-select"
                :aria-label="t('confirmar.regionSwitch')"
              >
                <option value="all">{{ t('guides.regionDefault') }}</option>
                <option value="west">{{ t('guides.regionWest') }}</option>
                <option value="east">{{ t('guides.regionEast') }}</option>
                <option value="both">{{ t('guides.regionBoth') }}</option>
              </select>
              <select
                v-model="surfaceFilter"
                class="phone-filter-select"
                :aria-label="t('guides.surfaceAll')"
              >
                <option value="all">{{ t('guides.surfaceDefault') }}</option>
                <option value="both">{{ t('guides.surfaceBoth') }}</option>
                <option value="upper">{{ t('guides.surfaceUpper') }}</option>
                <option value="under">{{ t('guides.surfaceUnder') }}</option>
                <option value="restricted">{{ t('guides.surfaceRestricted') }}</option>
              </select>
            </div>
            <button
              type="button"
              class="btn btn--subtle phone-tree-btn"
              :aria-expanded="phoneTreeOpen"
              @click="phoneTreeOpen = !phoneTreeOpen"
            >
              <span>{{ t('guides.taxonomyTree') }}</span>
              <ChevronDown :size="16" :stroke-width="2" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div v-if="hasActiveFilters" class="filter-status">
          <span class="text-meta mono-num">
            {{ filteredCards.length === 1 ? t('guides.resultsCountOne') : t('guides.resultsCount', { count: fmtNum(filteredCards.length) }) }}
          </span>
          <span v-if="selectedGenus || selectedTribe || selectedSubfamily" class="badge">
            {{ selectedGenus || selectedTribe || selectedSubfamily }}
          </span>
          <button
            type="button"
            class="btn btn--subtle clear-btn"
            @click="clearFilters"
          >
            {{ t('guides.clearFilters') }}
          </button>
        </div>
      </section>


      <!-- Taxonomy tree beside the card grid; below 1000px the tree folds into a button -->
      <div class="confirmar-layout">
        <aside
          class="tax-tree card"
          :class="{ 'is-phone-open': phoneTreeOpen }"
          :aria-label="t('guides.taxonomyTree')"
        >
          <button
            type="button"
            class="tree-branch-btn"
            :class="{ 'is-active': !selectedSubfamily && !selectedTribe && !selectedGenus }"
            @click="selectBranch(null, null, null)"
          >
            <span>{{ t('guides.allBranches') }}</span>
            <span class="mono-num text-meta">{{ guidesCount }}</span>
          </button>

          <div v-for="sub in taxIndex?.tree || []" :key="sub.subfamily" class="tree-sub">
            <div class="tree-node-row">
              <button
                type="button"
                class="tree-exp-btn"
                :aria-expanded="expandedSubs.has(sub.subfamily)"
                :aria-label="`${expandedSubs.has(sub.subfamily) ? t('tree.collapseAll') : t('tree.expandAll')}: ${sub.subfamily}`"
                @click="toggleSub(sub.subfamily)"
              >
                <ChevronDown v-if="expandedSubs.has(sub.subfamily)" :size="16" aria-hidden="true" />
                <ChevronRight v-else :size="16" aria-hidden="true" />
              </button>
              <button
                type="button"
                class="tree-branch-btn"
                :class="{ 'is-active': selectedSubfamily === sub.subfamily && !selectedTribe && !selectedGenus }"
                @click="selectBranch(sub.subfamily, null, null)"
              >
                <span>{{ sub.subfamily }}</span>
                <span class="mono-num text-meta">{{ sub.count }}</span>
              </button>
            </div>

            <div v-if="expandedSubs.has(sub.subfamily)" class="tree-children">
              <div v-for="tr in sub.tribes" :key="tr.tribe" class="tree-tribe">
                <div class="tree-node-row">
                  <button
                    type="button"
                    class="tree-exp-btn"
                    :aria-expanded="expandedTribes.has(tr.tribe)"
                    :aria-label="`${expandedTribes.has(tr.tribe) ? t('tree.collapseAll') : t('tree.expandAll')}: ${tr.tribe}`"
                    @click="toggleTribe(tr.tribe)"
                  >
                    <ChevronDown v-if="expandedTribes.has(tr.tribe)" :size="15" aria-hidden="true" />
                    <ChevronRight v-else :size="15" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    class="tree-branch-btn"
                    :class="{ 'is-active': selectedTribe === tr.tribe && !selectedGenus }"
                    @click="selectBranch(sub.subfamily, tr.tribe, null)"
                  >
                    <span>{{ tr.tribe }}</span>
                    <span class="mono-num text-meta">{{ tr.count }}</span>
                  </button>
                </div>

                <div v-if="expandedTribes.has(tr.tribe)" class="tree-genera">
                  <button
                    v-for="g in tr.genera"
                    :key="g.genus"
                    type="button"
                    class="tree-branch-btn tree-genus-btn"
                    :class="{ 'is-active': selectedGenus === g.genus }"
                    @click="selectBranch(null, null, g.genus)"
                  >
                    <span class="taxon-italic">{{ g.genus }}</span>
                    <span class="mono-num text-meta">{{ g.count }}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </aside>

        <!-- One card per plate -->
        <section class="guide-grid-wrap">
          <div v-if="filteredCards.length === 0" class="card empty-box">
            <p class="text-control" style="margin: 0 0 12px">{{ t('guides.noMatches') }}</p>
            <button type="button" class="btn btn--primary" @click="clearFilters">
              {{ t('guides.clearFilters') }}
            </button>
          </div>

          <div v-else class="guide-grid">
            <article
              v-for="card in filteredCards"
              :key="card.cardId"
              class="guide-card action-tile card--guide"
            >
              <div class="guide-card__top">
                <span
                  class="badge"
                  :class="card.surfaceCaution ? 'badge--warn' : 'badge--guide'"
                >
                  <AlertTriangle v-if="card.surfaceCaution" :size="13" :stroke-width="2" aria-hidden="true" />
                  <BookOpen v-else :size="13" :stroke-width="2" aria-hidden="true" />
                  <span>{{ surfaceLabel(card.surface) }}</span>
                </span>
                <span class="badge">{{ locale === 'es' ? card.regionEs : card.regionEn }}</span>
                <span v-if="card.crossGenus" class="badge">{{ t('guides.crossGenusBadge') }}</span>
                <span
                  v-if="cachedGuides.has(card.cardId)"
                  class="badge badge--ok cached-tag"
                >
                  <Check :size="13" :stroke-width="2.5" aria-hidden="true" />
                  <span>{{ t('guides.cachedOffline') }}</span>
                </span>
                <span class="text-meta">{{ card.tribeA }}</span>
              </div>

              <GuidePreview
                :card="card"
                :src="thumbUrl(card)"
                :failed="failedThumbs.has(thumbUrl(card))"
                :guide="guideDoc?.guides[card.cardId] ?? null"
                @open="openCard(card)"
                @failed="markThumbFailed(thumbUrl(card))"
                @retry="retryThumbs"
              />

              <div class="guide-card__body">
                <h2 class="guide-card__pair">
                  <span class="taxon-italic">{{ card.taxonA }}</span> <span class="vs-sep">vs.</span> <span class="taxon-italic">{{ card.taxonB }}</span>
                </h2>

                <p v-if="cardFieldNote(card.cardId)" class="guide-card__note text-meta" :class="{ 'guide-card__note--amber': cardFieldNote(card.cardId)!.severity === 'caution' }">
                  <AlertTriangle
                    v-if="cardFieldNote(card.cardId)!.severity === 'caution'"
                    :size="14"
                    :stroke-width="2"
                    style="color: var(--semantic-warn); flex-shrink: 0"
                    aria-hidden="true"
                  />
                  <Info
                    v-else
                    :size="14"
                    :stroke-width="2"
                    style="color: var(--semantic-guide); flex-shrink: 0"
                    aria-hidden="true"
                  />
                  <span class="guide-card__note-text">{{ cardFieldNote(card.cardId)!.text }}</span>
                </p>

                <GuidePdfActions class="guide-card__actions" :card-id="card.cardId" on-card :short="shareable" @open-packs="navigateTo('packs')">
                  <button type="button" class="btn btn--primary open-plate-btn" @click="openCard(card)">
                    <Maximize2 :size="16" :stroke-width="2" aria-hidden="true" />
                    <span>{{ t('guides.openPlate') }}</span>
                  </button>
                </GuidePdfActions>
              </div>
            </article>
          </div>
        </section>
      </div>
    </template>

    <!-- MODE 2: ALL TAXA (15,300) STANDALONE SEARCH -->
    <template v-else>
      <section v-show="isWide || !selectedTaxonHit" class="filter-bar filter-bar--taxa card">
        <div class="search-box">
          <Search :size="18" :stroke-width="2" class="search-box__icon" aria-hidden="true" />
          <input
            v-model="taxaQuery"
            type="search"
            class="search-box__input"
            :placeholder="t('guides.searchAllTaxa')"
            :aria-label="t('guides.searchAllTaxa')"
          />
          <button
            v-if="taxaQuery"
            type="button"
            class="icon-btn search-box__clear"
            :aria-label="t('tree.clearSearch')"
            @click="taxaQuery = ''"
          >
            <X :size="16" :stroke-width="2" aria-hidden="true" />
          </button>
        </div>
        <span v-if="vocab" class="text-meta mono-num" role="status">
          {{ t('guides.taxaResultsCount', { shown: fmtNum(visibleTaxa.length), total: fmtNum(taxaHits.length) }) }}
        </span>
      </section>

      <div class="taxa-layout" :class="{ 'has-selection': selectedTaxonHit }">
        <!-- Search results: full width until a taxon is picked, then a side list (or hidden on small screens) -->
        <section
          v-show="isWide || !selectedTaxonHit"
          ref="taxaListRef"
          class="taxa-list card"
          :aria-label="t('guides.tabAllTaxa', { count: fmtNum(allTaxaCount) })"
        >
          <div v-if="vocabFailed" class="taxa-state" role="alert">
            <p class="text-control">{{ t('guides.taxaLoadFailed') }}</p>
            <button type="button" class="btn btn--primary" @click="loadVocab">{{ t('packs.retry') }}</button>
          </div>
          <div v-else-if="!vocab" class="taxa-state" role="status">
            <Loader2 :size="22" :stroke-width="2" class="taxa-spin" aria-hidden="true" />
            <span class="text-meta">{{ t('guides.taxaLoading') }}</span>
          </div>
          <p v-else-if="taxaHits.length === 0" class="taxa-state text-meta">
            {{ t('guides.noTaxaMatches') }}
          </p>
          <button
            v-for="hit in visibleTaxa"
            :key="hit.taxon"
            type="button"
            class="taxa-row"
            :class="{ 'is-selected': selectedTaxonHit?.taxon === hit.taxon }"
            :aria-current="selectedTaxonHit?.taxon === hit.taxon ? 'true' : undefined"
            :data-taxon="hit.taxon"
            @click="pickTaxon(hit)"
          >
            <span class="taxon-italic taxa-row__name">{{ hit.taxon }}</span>
            <span v-if="hit.matchedAlias" class="text-meta">
              ({{ t('tree.formerly', { names: hit.matchedAlias }) }})
            </span>
          </button>
          <button
            v-if="visibleTaxa.length < taxaHits.length"
            type="button"
            class="btn btn--subtle taxa-more"
            @click="taxaShown += TAXA_PAGE"
          >
            <ChevronDown :size="16" :stroke-width="2" aria-hidden="true" />
            <span>{{ t('guides.showMore') }}</span>
          </button>
        </section>

        <!-- Selected taxon -->
        <section v-if="selectedTaxonHit" ref="taxonDetailRef" class="taxa-detail card" aria-labelledby="taxon-heading">
          <button v-if="!isWide" type="button" class="btn btn--subtle taxa-back" @click="backToResults">
            <ArrowLeft :size="18" :stroke-width="2" aria-hidden="true" />
            <span>{{ t('guides.backToResults') }}</span>
          </button>

          <header class="taxon-head" :class="{ 'has-many-links': taxonLinks.length > 3 }">
            <div class="taxon-head__identity">
              <div class="taxon-head__title">
                <h2 id="taxon-heading" ref="taxonHeadingRef" tabindex="-1" class="taxon-head__name taxon-italic">
                  {{ selectedTaxonHit.taxon }}
                </h2>
                <span class="badge">{{ rankLabel }}</span>
              </div>
              <p v-if="selectedTaxonHit.matchedAlias" class="taxon-head__line">
                {{ t('tree.formerly', { names: selectedTaxonHit.matchedAlias }) }}
              </p>
              <p v-if="lineage.length" class="taxon-head__line taxon-head__lineage">
                <span class="sr-only">{{ t('guides.classification') }}:</span>
                <template v-for="(step, i) in lineage" :key="step.rank">
                  <ChevronRight v-if="i > 0" :size="14" :stroke-width="2" aria-hidden="true" />
                  <span>{{ step.name }}</span>
                </template>
              </p>
              <p v-if="photoLocations.length" class="taxon-head__line">
                {{ t('guides.photoLocations') }}: {{ photoLocations.join(' · ') }}
              </p>
            </div>

            <div v-if="isWide" class="taxon-head__links">
              <a
                v-for="lnk in taxonLinks"
                :key="lnk.site"
                :href="lnk.url"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn--subtle taxon-head__link"
              >
                <span>{{ lnk.label }}</span>
                <ExternalLink :size="14" :stroke-width="2" aria-hidden="true" />
              </a>
            </div>

            <button
              v-if="isWide"
              type="button"
              class="icon-btn taxon-head__close"
              :aria-label="t('guides.closePanel')"
              :title="t('guides.closePanel')"
              @click="backToResults"
            >
              <X :size="18" :stroke-width="2" aria-hidden="true" />
            </button>
          </header>

          <!-- Field and museum photos, one figure each -->
          <div v-if="shownSources.length" class="ref-grid" :class="{ 'ref-grid--single': shownSources.length === 1 }">
            <ReferenceFigure
              v-for="{ kind, label } in shownSources"
              :key="kind"
              v-model:index="taxonPhotos[kind].index"
              :label="t(label)"
              :photos="taxonPhotos[kind].photos"
              :loading="taxonPhotos[kind].loading"
              :taxon="selectedTaxonHit.taxon"
              @open="(index) => openTaxonPhotoLightbox(taxonPhotos[kind].photos, index)"
            />
          </div>
          <p v-if="missingSources.length === 1" class="text-meta taxa-note">{{ t(missingSources[0].none) }}</p>
          <div v-else-if="missingSources.length === 2" class="fact-box no-photos">
            <span class="text-control">{{ isOnline ? t('guides.noPhotosOnline') : t('guides.noPhotosOffline') }}</span>
            <button type="button" class="btn btn--subtle" @click="navigateTo('packs')">
              <Download :size="16" :stroke-width="2" aria-hidden="true" />
              <span>{{ t('packs.heading') }}</span>
            </button>
          </div>

          <!-- Small screens: the photos come first -->
          <div v-if="!isWide" class="taxon-head__links">
            <a
              v-for="lnk in taxonLinks"
              :key="lnk.site"
              :href="lnk.url"
              target="_blank"
              rel="noopener noreferrer"
              class="btn btn--subtle taxon-head__link"
            >
              <span>{{ lnk.label }}</span>
              <ExternalLink :size="14" :stroke-width="2" aria-hidden="true" />
            </a>
          </div>

          <!-- Matching Confirmar guides -->
          <section class="match-section" aria-labelledby="match-heading">
            <h3 id="match-heading" class="match-section__heading">{{ t('guides.matchingGuides') }}</h3>
            <div
              v-if="matchingGuides.length"
              class="match-grid"
              :class="{ 'match-grid--single': matchingGuides.length === 1 }"
            >
              <article v-for="{ card, scope } in matchingGuides" :key="card.cardId" class="match-card action-tile card--guide">
                <GuidePreview
                  :card="card"
                  :src="thumbUrl(card)"
                  :failed="failedThumbs.has(thumbUrl(card))"
                  :guide="guideDoc?.guides[card.cardId] ?? null"
                  @open="openCard(card)"
                  @failed="markThumbFailed(thumbUrl(card))"
                  @retry="retryThumbs"
                />
                <div class="match-card__body">
                  <div class="match-card__badges">
                    <span class="badge" :class="card.surfaceCaution ? 'badge--warn' : 'badge--guide'">
                      <AlertTriangle v-if="card.surfaceCaution" :size="13" :stroke-width="2" aria-hidden="true" />
                      <BookOpen v-else :size="13" :stroke-width="2" aria-hidden="true" />
                      <span>{{ surfaceLabel(card.surface) }}</span>
                    </span>
                    <span class="badge">{{ locale === 'es' ? card.regionEs : card.regionEn }}</span>
                    <span v-if="scope === 'species'" class="badge">{{ t('guides.sameSpecies') }}</span>
                  </div>
                  <h4 class="guide-card__pair">
                    <span class="taxon-italic">{{ card.taxonA }}</span> <span class="vs-sep">vs.</span> <span class="taxon-italic">{{ card.taxonB }}</span>
                  </h4>
                  <GuidePdfActions class="match-card__actions" :card-id="card.cardId" on-card short @open-packs="navigateTo('packs')">
                    <button type="button" class="btn btn--primary open-plate-btn" :aria-label="t('guides.openPlate')" @click="openCard(card)">
                      <Maximize2 :size="16" :stroke-width="2" aria-hidden="true" />
                      <span>{{ t('guides.openShort') }}</span>
                    </button>
                  </GuidePdfActions>
                </div>
              </article>
            </div>
            <p v-else class="text-meta taxa-note">{{ t('guides.noMatchingGuides') }}</p>
          </section>
        </section>
      </div>
    </template>

    <ConfirmarGuideDialog v-model:card-id="openGuideId" />
  </div>
</template>

<style scoped>
.guides-view {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.guides-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.guides-header__left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.guides-title {
  font-size: var(--text-section);
}

@media (min-width: 1000px) {
  .guides-title {
    font-size: var(--text-title);
  }
}

.mode-switch {
  display: inline-grid;
  grid-template-columns: 1fr 1fr;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  overflow: hidden;
  background-color: var(--bg-surface);
}

.mode-switch__btn {
  min-height: var(--touch-target);
  padding: var(--space-2) var(--space-4);
  border: 0;
  background: transparent;
  color: var(--ink-secondary);
  font-family: var(--font-sans);
  font-size: var(--text-control);
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.tab-short {
  display: none;
}

@media (max-width: 479px) {
  .tab-long {
    display: none;
  }

  .tab-short {
    display: inline;
  }

  .mode-switch__btn {
    padding: var(--space-2);
  }
}

.mode-switch__btn + .mode-switch__btn {
  border-left: 1px solid var(--border-subtle);
}

.mode-switch__btn.is-active {
  background-color: var(--bg-recessed);
  color: var(--accent-primary);
  box-shadow: var(--selected-bar);
}

.filter-bar {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
}

.filter-bar--taxa {
  flex-direction: row;
  align-items: center;
  flex-wrap: wrap;
}

.filter-bar--taxa .search-box {
  flex: 1 1 260px;
}

.search-box {
  position: relative;
  display: flex;
  align-items: center;
}

.search-box__icon {
  position: absolute;
  left: 12px;
  color: var(--ink-muted);
  pointer-events: none;
}

.search-box__input {
  width: 100%;
  min-height: var(--touch-target);
  padding: var(--space-2) 44px var(--space-2) 38px;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: var(--text-body);
}

.search-box__clear {
  position: absolute;
  right: 0;
  border: 0;
  background: transparent;
}

.filter-pills {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.pill-group {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.filter-pill {
  min-height: var(--touch-target);
  min-width: var(--touch-target);
  padding: 6px 12px;
  border-radius: var(--radius-control);
  border: 1px solid var(--border-subtle);
  background-color: var(--bg-surface);
  color: var(--ink-secondary);
  font-family: var(--font-sans);
  font-size: var(--text-meta);
  font-weight: 600;
  cursor: pointer;
}

.filter-pill.is-active {
  background-color: var(--bg-recessed);
  color: var(--accent-primary);
  border-color: var(--border-control);
  box-shadow: var(--selected-bar);
}

.phone-filter-stack {
  display: none;
  width: 100%;
  flex-direction: column;
  gap: 6px;
}

.phone-filter-row {
  display: flex;
  width: 100%;
  gap: 6px;
}

.phone-filter-select {
  min-height: var(--touch-target);
  min-width: 0;
  flex: 1 1 0;
  padding: 6px 10px;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: var(--text-meta);
  font-weight: 600;
}

.phone-tree-btn {
  display: inline-flex;
  width: 100%;
  justify-content: space-between;
  padding: 6px 12px;
  font-size: var(--text-meta);
}

.filter-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.clear-btn {
  min-height: var(--touch-target);
  padding: 4px 12px;
  font-size: var(--text-meta);
  margin-left: auto;
}

/* Tree beside a card grid that fits as many 320px columns as the width allows */
.confirmar-layout {
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  gap: var(--space-4);
  align-items: start;
}

@media (min-width: 1200px) {
  .confirmar-layout {
    grid-template-columns: 256px minmax(0, 1fr);
  }
}

.confirmar-layout > *,
.taxa-layout > *,
.guide-grid > *,
.match-grid > * {
  min-inline-size: 0;
}

.tax-tree {
  padding: var(--space-2);
  display: flex;
  flex-direction: column;
  gap: 2px;
  position: sticky;
  top: 64px;
  max-height: calc(100dvh - 84px);
  overflow-y: auto;
}

.tree-node-row {
  display: flex;
  align-items: center;
  gap: 2px;
}

.tree-exp-btn {
  min-width: var(--touch-target);
  min-height: var(--touch-target);
  border: 0;
  background: transparent;
  color: var(--ink-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  border-radius: var(--radius-tag);
}

.tree-branch-btn {
  flex: 1;
  min-width: 0;
  min-height: var(--touch-target);
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: var(--text-control);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  cursor: pointer;
  text-align: left;
}

.tree-branch-btn:hover {
  background-color: var(--bg-recessed);
}

.tree-branch-btn.is-active {
  background-color: var(--bg-recessed);
  border-color: var(--accent-primary);
  border-left: 4px solid var(--accent-primary);
  font-weight: 700;
}

.tree-children {
  padding-left: 8px;
}

.tree-genera {
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tree-genus-btn {
  font-size: var(--text-meta);
}

.guide-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr));
  gap: var(--space-4);
}

.guide-card {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-left: 4px solid var(--semantic-guide);
  border-color: var(--semantic-guide);
}

.guide-card__top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
}

.cached-tag {
  white-space: nowrap;
}

.guide-card__body {
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  flex: 1;
}

.guide-card__pair {
  margin: 0;
  font-size: var(--text-body);
  line-height: var(--lh-body);
  font-weight: 700;
  color: var(--ink-primary);
}

.vs-sep {
  font-weight: 500;
  color: var(--ink-muted);
}

.guide-card__note {
  margin: 0;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 6px 8px;
  border-radius: var(--radius-control);
  background-color: var(--bg-recessed);
  color: var(--ink-primary);
}

.guide-card__note--amber {
  background-color: var(--bg-warn-tint);
}

/* Two lines on the card; the open guide has the whole note */
.guide-card__note-text {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.guide-card__actions,
.match-card__actions {
  margin-top: auto;
}

.open-plate-btn {
  flex: 1 1 auto;
}

.empty-box {
  text-align: center;
  padding: var(--space-5);
}

/* All Taxa: full-width list, then a side list with the details beside it */
.taxa-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-4);
  align-items: start;
}

.taxa-list {
  padding: var(--space-2);
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr));
  gap: var(--space-2);
}

@media (min-width: 1000px) {
  .taxa-layout.has-selection {
    grid-template-columns: 280px minmax(0, 1fr);
  }

  .has-selection .taxa-list {
    grid-template-columns: minmax(0, 1fr);
    position: sticky;
    top: 64px;
    max-height: calc(100dvh - 84px);
    overflow-y: auto;
  }
}

@media (min-width: 1200px) {
  .taxa-layout.has-selection {
    grid-template-columns: 320px minmax(0, 1fr);
  }
}

.taxa-state {
  grid-column: 1 / -1;
  margin: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-5) var(--space-3);
  text-align: center;
}

.taxa-state p {
  margin: 0;
}

.taxa-spin {
  color: var(--accent-primary);
  animation: taxa-spin 1s linear infinite;
}

@keyframes taxa-spin {
  to {
    transform: rotate(360deg);
  }
}

.taxa-more {
  grid-column: 1 / -1;
}

.taxa-row {
  min-height: var(--touch-target);
  min-inline-size: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: var(--text-control);
  line-height: var(--lh-control);
  text-align: left;
  cursor: pointer;
  scroll-margin-block: 72px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.taxa-row:hover {
  background-color: var(--bg-recessed);
}

.taxa-row.is-selected {
  background-color: var(--bg-recessed);
  border-color: var(--accent-primary);
  border-left: 4px solid var(--accent-primary);
  font-weight: 700;
}

.taxa-note {
  margin: 0;
}

.taxa-detail {
  --ref-photo-h: 220px;
  container: taxon / inline-size;
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  scroll-margin-top: 64px;
}

.taxa-back {
  align-self: flex-start;
}

.taxon-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  grid-template-areas: 'identity close' 'links links';
  align-items: start;
  gap: var(--space-3);
  padding-block-end: var(--space-3);
  border-block-end: 1px solid var(--border-subtle);
}

.taxon-head__identity {
  grid-area: identity;
}

.taxon-head__links {
  grid-area: links;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.taxon-head__link {
  padding-inline: 10px;
  font-size: var(--text-meta);
}

.taxon-head__close {
  grid-area: close;
}

.taxon-head__title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
}

.taxon-head__name {
  margin: 0;
  font-size: 1.375rem;
  line-height: 1.6875rem;
  font-weight: 700;
  outline-offset: 4px;
}

.taxon-head__line {
  max-inline-size: 68ch;
  margin: var(--space-1) 0 0;
  font-size: 0.875rem;
  line-height: 1.25rem;
  color: var(--ink-secondary);
  overflow-wrap: anywhere;
}

.taxon-head__lineage {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0 var(--space-1);
}

@container taxon (min-width: 800px) {
  .taxon-head:not(.has-many-links) {
    grid-template-columns: minmax(0, 1fr) auto 44px;
    grid-template-areas: 'identity links close';
  }
}

.ref-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
  gap: var(--space-3);
  align-items: start;
}

@media (min-width: 768px) {
  .taxa-detail {
    --ref-photo-h: 240px;
  }
}

@media (min-width: 1000px) {
  .taxa-detail {
    --ref-photo-h: 220px;
  }
}

@media (min-width: 1200px) {
  .taxa-detail {
    --ref-photo-h: 256px;
  }
}

@media (min-width: 1440px) {
  .taxa-detail {
    --ref-photo-h: 280px;
  }
}

/* A lone photo has the whole row, so it may also be taller */
@media (min-width: 768px) {
  .ref-grid--single {
    --ref-photo-h: 320px;
  }
}

.no-photos {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
}

.match-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.match-section__heading {
  margin: 0;
  font-size: var(--text-body);
  line-height: var(--lh-body);
  font-weight: 700;
}

.match-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
  gap: var(--space-3);
}

.match-card {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-color: var(--semantic-guide);
  border-left: 4px solid var(--semantic-guide);
}

.match-card__body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
}

.match-card__badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

/* A single plate lies on its side: preview left, facts right */
@container taxon (min-width: 520px) {
  .match-grid--single .match-card {
    display: grid;
    grid-template-columns: minmax(0, 350px) minmax(0, 1fr);
    align-items: start;
  }

  .match-grid--single .open-plate-btn {
    flex: 0 0 auto;
  }
}

@media (max-width: 767px) {
  .taxa-detail {
    padding: var(--space-3);
  }
}

@media (max-width: 999px) {
  .confirmar-layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .desktop-filter-pills {
    display: none;
  }

  .phone-filter-stack {
    display: flex;
  }

  .tax-tree {
    display: none;
    position: static;
    max-height: 55dvh;
  }

  .tax-tree.is-phone-open {
    display: flex;
  }

  .mode-switch {
    width: 100%;
  }

  .mode-switch__btn {
    padding: var(--space-2);
    font-size: var(--text-meta);
  }
}
</style>
