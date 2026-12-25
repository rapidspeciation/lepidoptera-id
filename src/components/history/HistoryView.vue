<script setup lang="ts">
import { computed, onActivated, onDeactivated, onUnmounted, ref } from 'vue'
import {
  AlertTriangle,
  Download,
  ExternalLink,
  Info,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import {
  currentRouteDecision,
  navigateTo,
  openHistoryEntry,
} from '../../lib/appState'
import { SMALL_W2, PUBLIC_FUSION_FILES } from '../../lib/inference/publicModels'
import { countryName } from '../../lib/geo/countries'
import { fmtLatLon } from '../../lib/geo/geoSpatial'
import type { LocationFilter } from '../../lib/inference/types'
import {
  getHistoryStore,
  HISTORY_MAX,
  isReprocessable,
  summarizeHistoryResult,
  type HistoryEntry,
} from '../../lib/storage/historyStore'

const { locale, t, fmtPct } = useI18n()

const entries = ref<HistoryEntry[]>([])
const urls = ref<Map<string, string>>(new Map())
const degradedToMemory = ref(false)
const confirmingDeleteId = ref<string | null>(null)
const loading = ref(true)

const currentAvailableModel = computed(() => {
  const route = currentRouteDecision.value
  // The server reports its version only after inference. Avoid promising a newer date.
  if (route.kind === 'server') return { modelKind: route.kind, modelVersion: '' }
  if (route.kind === 'local') {
    const file = route.model === 'small' ? SMALL_W2 : PUBLIC_FUSION_FILES.find((f) => f.role === 'fusion-v2-head-meta')
    return { modelKind: route.model, modelVersion: file?.version ?? '' }
  }
  return null
})

function revokeAllUrls() {
  for (const u of urls.value.values()) URL.revokeObjectURL(u)
  urls.value = new Map()
}

let request = 0
async function loadEntries() {
  const id = ++request
  loading.value = true
  try {
    const store = await getHistoryStore()
    degradedToMemory.value = store.degradedToMemory
    const list = await store.list()
    if (id !== request) return
    revokeAllUrls()
    const nextUrls = new Map<string, string>()
    for (const item of list) {
      nextUrls.set(item.id, URL.createObjectURL(item.photo))
    }
    urls.value = nextUrls
    entries.value = list
  } finally {
    if (id === request) loading.value = false
  }
}

onActivated(() => { void loadEntries() })
function releaseEntries() {
  request++
  revokeAllUrls()
}
onDeactivated(releaseEntries)
onUnmounted(releaseEntries)

function historyDisplay(entry: HistoryEntry) {
  const s = summarizeHistoryResult(entry.result)
  const text = s.title ?? (s.titleKey ? t(s.titleKey) : t('results.uncertain'))
  const pct = s.tieProbs
    ? `${fmtPct(s.tieProbs[0], s.calibrated)} / ${fmtPct(s.tieProbs[1], s.calibrated)}`
    : s.prob !== null
      ? fmtPct(s.prob, s.calibrated)
      : ''
  const stageLabel =
    s.stageBadge === 'larva'
      ? t('immature.larva')
      : s.stageBadge === 'pupa'
        ? t('immature.pupa')
        : s.stageBadge === 'egg'
          ? t('immature.egg')
          : null
  return { text, italic: s.italic, pct, stageLabel, stageBadge: s.stageBadge }
}

function locationLabel(loc: LocationFilter): string {
  if (!loc) return t('location.any')
  if (loc.mode === 'country') return countryName(loc.iso, locale.value)
  if (loc.mode === 'region') return `Ecuador · ${loc.region}`
  return loc.iso ? countryName(loc.iso, locale.value) : fmtLatLon(loc.lat, loc.lon, 1)
}

function modelLabel(kind: HistoryEntry['modelKind']): string {
  if (kind === 'small') return t('status.modelFast')
  if (kind === 'full') return t('status.modelFull')
  return t('status.modeServer')
}

function formatDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat(locale.value === 'es' ? 'es-EC' : 'en-US', {
      dateStyle: 'medium',
    }).format(new Date(iso))
  } catch {
    return iso.slice(0, 10)
  }
}

function downloadPhoto(entry: HistoryEntry) {
  const u = urls.value.get(entry.id)
  if (!u) return
  const a = document.createElement('a')
  a.href = u
  a.download = entry.filename || 'lepidoptera.jpg'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

async function confirmDelete(id: string) {
  const currentRequest = request
  const store = await getHistoryStore()
  await store.remove(id)
  if (currentRequest !== request) return
  confirmingDeleteId.value = null
  await loadEntries()
}
</script>

<template>
  <div class="history-view">
    <header class="history-head">
      <div>
        <h1 class="text-title history-title">{{ t('history.heading') }}</h1>
        <p class="text-meta" style="margin: 2px 0 0">
          {{ t('history.countOfMax', { count: entries.length, max: HISTORY_MAX }) }}
        </p>
      </div>
    </header>

    <div v-if="degradedToMemory" class="card card--warn notice-row" role="status">
      <AlertTriangle :size="18" :stroke-width="2" style="color: var(--semantic-warn); flex-shrink: 0" aria-hidden="true" />
      <span class="text-meta">{{ t('history.storageFailed') }}</span>
    </div>

    <div v-if="entries.length >= HISTORY_MAX" class="card card--guide notice-row" role="status">
      <span class="text-meta">{{ t('history.evictionNote', { max: HISTORY_MAX }) }}</span>
    </div>

    <!-- Empty state -->
    <section v-if="!loading && entries.length === 0" class="card empty-history">
      <h2 class="text-section">{{ t('history.emptyTitle') }}</h2>
      <p class="text-control empty-history__body">{{ t('history.emptyBody') }}</p>
      <button type="button" class="btn btn--primary" @click="navigateTo('identify')">
        <Search :size="18" :stroke-width="2" aria-hidden="true" />
        <span>{{ t('history.goToIdentify') }}</span>
      </button>
    </section>

    <!-- One to three records are centered and larger; from four on, the grid fills the width -->
    <div v-else class="history-grid" :class="entries.length <= 3 && `history-grid--${entries.length}`">
      <article
        v-for="entry in entries"
        :key="entry.id"
        class="history-card action-tile"
      >
        <button
          type="button"
          class="history-card__img-btn"
          :aria-label="`${t('history.open')}: ${historyDisplay(entry).text}`"
          @click="openHistoryEntry(entry, false)"
        >
          <img
            v-if="urls.get(entry.id)"
            :src="urls.get(entry.id)"
            :alt="historyDisplay(entry).text"
            class="history-card__img action-tile__img"
            loading="lazy"
          />
        </button>

        <div class="history-card__body">
          <div v-if="historyDisplay(entry).stageLabel" class="history-card__stage">
            <span
              class="badge"
              :class="historyDisplay(entry).stageBadge === 'egg' ? 'badge--warn' : 'badge--guide'"
            >
              <AlertTriangle
                v-if="historyDisplay(entry).stageBadge === 'egg'"
                :size="13"
                :stroke-width="2"
                aria-hidden="true"
              />
              <Info v-else :size="13" :stroke-width="2" aria-hidden="true" />
              <span>{{ historyDisplay(entry).stageLabel }}</span>
            </span>
          </div>
          <div class="history-card__title-row">
            <h2
              class="history-card__name"
              :class="{ 'taxon-italic': historyDisplay(entry).italic }"
            >
              {{ historyDisplay(entry).text }}
            </h2>
            <span v-if="historyDisplay(entry).pct" class="mono-num text-control" style="font-weight: 700">
              {{ historyDisplay(entry).pct }}
            </span>
          </div>

          <dl class="fact-box history-facts">
            <div class="fact-box__row">
              <dt class="fact-box__label">{{ formatDate(entry.takenAt || entry.at) }}</dt>
              <dd class="fact-box__value" style="margin: 0">{{ locationLabel(entry.location) }}</dd>
            </div>
            <div class="fact-box__row">
              <dt class="fact-box__label">{{ t('status.modeLabel') }}</dt>
              <dd class="fact-box__value" style="margin: 0">{{ modelLabel(entry.modelKind) }}</dd>
            </div>
          </dl>

          <!-- Inline delete confirmation -->
          <div v-if="confirmingDeleteId === entry.id" class="confirm-delete fact-box">
            <p class="text-meta" style="margin: 0 0 8px">{{ t('history.confirmDelete') }}</p>
            <div class="confirm-delete__btns">
              <button type="button" class="btn btn--danger" @click="confirmDelete(entry.id)">
                {{ t('history.delete') }}
              </button>
              <button type="button" class="btn btn--subtle" @click="confirmingDeleteId = null">
                {{ t('packs.keepAction') }}
              </button>
            </div>
          </div>

          <!-- Card actions -->
          <div v-else class="history-card__actions">
            <button
              type="button"
              class="btn btn--primary history-open-btn"
              @click="openHistoryEntry(entry, false)"
            >
              <ExternalLink :size="16" :stroke-width="2" aria-hidden="true" />
              <span>{{ t('history.open') }}</span>
            </button>

            <button
              v-if="isReprocessable(entry, currentAvailableModel)"
              type="button"
              class="icon-btn"
              :title="t('history.reprocessTitle')"
              :aria-label="t('history.reprocess')"
              @click="openHistoryEntry(entry, true)"
            >
              <RefreshCw :size="18" :stroke-width="2" aria-hidden="true" />
            </button>

            <button
              type="button"
              class="icon-btn"
              :title="t('history.downloadPhoto')"
              :aria-label="t('history.downloadPhoto')"
              @click="downloadPhoto(entry)"
            >
              <Download :size="18" :stroke-width="2" aria-hidden="true" />
            </button>

            <button
              type="button"
              class="icon-btn btn--danger"
              :title="t('history.delete')"
              :aria-label="t('history.delete')"
              @click="confirmingDeleteId = entry.id"
            >
              <Trash2 :size="18" :stroke-width="2" aria-hidden="true" />
            </button>
          </div>
        </div>
      </article>
    </div>
  </div>
</template>

<style scoped>
.history-view {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.history-title {
  font-size: var(--text-section);
}

@media (min-width: 1000px) {
  .history-title {
    font-size: var(--text-title);
  }
}

.notice-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
}

.empty-history {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: var(--space-3);
  padding: var(--space-6) var(--space-4);
}

.empty-history__body {
  margin: 0;
  max-width: 440px;
  color: var(--ink-secondary);
}

.history-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr));
  gap: var(--space-4);
}

.history-grid > * {
  min-inline-size: 0;
}

.history-grid--1 {
  grid-template-columns: minmax(0, 1fr);
}

@media (min-width: 768px) {
  .history-grid--1,
  .history-grid--2 {
    width: 100%;
    margin-inline: auto;
  }

  .history-grid--1 {
    max-width: 800px;
  }

  .history-grid--1 .history-card {
    display: grid;
    grid-template-columns: minmax(260px, 42%) minmax(0, 1fr);
  }

  .history-grid--1 .history-card__img-btn {
    position: relative;
    aspect-ratio: auto;
    max-height: none;
    min-height: 240px;
  }

  .history-grid--1 .history-card__img {
    position: absolute;
    inset: 0;
  }

  .history-grid--2 {
    max-width: 896px;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (min-width: 1000px) {
  .history-grid--3 {
    width: 100%;
    max-width: 1200px;
    margin-inline: auto;
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

.history-card {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.history-card__img-btn {
  border: 0;
  padding: 0;
  width: 100%;
  aspect-ratio: 3 / 2;
  max-height: 260px;
  background-color: var(--bg-recessed);
  overflow: hidden;
  cursor: pointer;
}

.history-card__img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}

.history-card__body {
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  flex: 1;
}

.history-card__title-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.history-card__name {
  margin: 0;
  font-size: var(--text-body);
  font-weight: 700;
  color: var(--ink-primary);
  overflow-wrap: anywhere;
  min-width: 0;
}

.history-facts {
  font-size: var(--text-meta);
}

.history-card__actions {
  margin-top: auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.history-open-btn {
  flex: 1;
}

.confirm-delete__btns {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>
