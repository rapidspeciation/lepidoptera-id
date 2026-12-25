<script setup lang="ts">
import { computed, defineAsyncComponent, watch, ref } from 'vue'
import { Check, ChevronDown, MapPin, Mountain, SlidersHorizontal, X } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import { countryListFromPresence, countryName } from '../../lib/geo/countries'
import { EC_REGIONS, fmtLatLon, getCountryPresence, suggestLocations } from '../../lib/geo/geoSpatial'
import type { EcRegion, LocationFilter, SideAndes } from '../../lib/inference/types'
import { useDialogLayer } from '../../lib/ui/focusTrap'

const LocationMapModal = defineAsyncComponent(() => import('./LocationMapModal.vue'))

const props = defineProps<{
  location: LocationFilter
  manualSide: SideAndes | null
  exifGps: { lat: number; lon: number; iso: string | null } | null
  rawLeaves: [string, number][] | null
  rerankDisabled?: boolean
}>()

const emit = defineEmits<{
  (e: 'update:location', loc: LocationFilter): void
  (e: 'update:manual-side', side: SideAndes | null): void
  (e: 'reprocess'): void
}>()

const { locale, t } = useI18n()

const presence = ref<Record<string, string[]> | null>(null)
const mapOpen = ref(false)
const controlsSheetOpen = ref(false)
const countrySearch = ref('')
const showAdvanced = ref(false)

const sheetRef = ref<HTMLElement | null>(null)
const sheetCloseRef = ref<HTMLButtonElement | null>(null)
const { onKeydown: onSheetKeydown } = useDialogLayer(
  controlsSheetOpen,
  () => (controlsSheetOpen.value = false),
  sheetRef,
  sheetCloseRef,
)

function loadPresence() {
  if (presence.value) return
  void getCountryPresence().then((data) => { presence.value = data }).catch(() => {})
}

watch(() => props.exifGps, (gps) => { if (gps) loadPresence() }, { immediate: true })

const allCountries = computed(() => countryListFromPresence(presence.value, locale.value))

const filteredCountries = computed(() => {
  const q = countrySearch.value.trim().toLowerCase()
  if (!q) return allCountries.value
  return allCountries.value.filter(
    (c) => c.name.toLowerCase().includes(q) || c.iso.toLowerCase().includes(q),
  )
})

const suggestedCountries = computed(() => {
  if (!props.rawLeaves?.length || !presence.value) return []
  return suggestLocations(presence.value, props.rawLeaves, 3).map((s) => ({
    iso: s.iso,
    name: countryName(s.iso, locale.value),
  }))
})

const locationSummaryText = computed(() => {
  const loc = props.location
  if (!loc) return t('location.any')
  const elevPart = Number.isFinite(loc.elev) ? ` · ${Math.round(loc.elev!)} m` : ''
  if (loc.mode === 'country') return `${countryName(loc.iso, locale.value)}${elevPart}`
  if (loc.mode === 'region') return `Ecuador · ${ecRegionShort(loc.region)}${elevPart}`
  const place = loc.iso ? `${countryName(loc.iso, locale.value)} · ` : ''
  return `${place}${fmtLatLon(loc.lat, loc.lon, 2)}${elevPart}`
})

const isEcuadorSelected = computed(() => {
  const loc = props.location
  if (!loc) return true
  if (loc.mode === 'region') return true
  if (loc.mode === 'country') return loc.iso.toUpperCase() === 'EC'
  if (loc.mode === 'coords') return !loc.iso || loc.iso.toUpperCase() === 'EC'
  return false
})

const currentElevation = computed<number | null>(() => props.location?.elev ?? null)

function ecRegionShort(r: EcRegion): string {
  if (r === 'Costa') return 'Costa'
  if (r === 'Sierra') return 'Sierra'
  if (r === 'Oriente') return 'Oriente'
  return 'Galápagos'
}

function ecRegionLabel(r: EcRegion): string {
  if (r === 'Costa') return t('location.costa')
  if (r === 'Sierra') return t('location.sierra')
  if (r === 'Oriente') return t('location.oriente')
  return t('location.galapagos')
}

function selectAny() {
  emit('update:location', null)
  emit('update:manual-side', null)
}

function selectCountry(iso: string) {
  if (!iso) {
    selectAny()
    return
  }
  emit('update:location', {
    mode: 'country',
    iso: iso.toUpperCase(),
    name: countryName(iso, locale.value),
    elev: currentElevation.value,
  })
}

function selectEcRegion(region: EcRegion) {
  emit('update:location', {
    mode: 'region',
    region,
    elev: currentElevation.value,
  })
}

function setElevation(val: number | null) {
  const clean = val !== null && Number.isFinite(val) ? Math.max(0, Math.min(5000, Math.round(val))) : null
  if (!props.location) {
    if (clean === null) return
    emit('update:location', { mode: 'country', iso: 'EC', name: countryName('EC', locale.value), elev: clean })
    return
  }
  emit('update:location', { ...props.location, elev: clean })
}

function onElevInput(e: Event) {
  const raw = (e.target as HTMLInputElement).value.trim()
  if (raw === '') {
    setElevation(null)
    return
  }
  const n = Number(raw)
  if (Number.isFinite(n)) setElevation(n)
}

function onMapApply(payload: { lat: number; lon: number; iso: string | null }) {
  mapOpen.value = false
  emit('update:location', {
    mode: 'coords',
    lat: payload.lat,
    lon: payload.lon,
    iso: payload.iso,
    source: 'map',
    elev: currentElevation.value,
  })
}
</script>

<template>
  <section class="loc-bar card" @focusin="loadPresence" @click="loadPresence" :aria-label="t('location.label')">
    <!-- Compact single row (desktop & phone summary) -->
    <div class="loc-bar__row">
      <div class="loc-bar__summary">
        <MapPin :size="18" :stroke-width="2" class="loc-pin-icon" aria-hidden="true" />
        <span class="loc-bar__label text-meta">{{ t('location.label') }}:</span>
        <span class="loc-bar__value text-control">{{ locationSummaryText }}</span>
        <span
          v-if="location?.mode === 'coords' && location.source === 'exif'"
          class="badge badge--ok"
        >
          <Check :size="13" :stroke-width="2" aria-hidden="true" />
          <span>{{ t('location.detectedGps') }}</span>
        </span>
      </div>

      <!-- Legacy history entries lacking raw full_leaves cannot re-rank without reprocessing -->
      <div v-if="rerankDisabled" class="loc-bar__disabled">
        <span class="text-meta loc-bar__disabled-hint">{{ t('location.reprocessToChange') }}</span>
        <button
          type="button"
          class="btn btn--subtle loc-btn"
          :title="t('location.reprocessToChange')"
          @click="emit('reprocess')"
        >
          {{ t('history.reprocess') }}
        </button>
      </div>

      <!-- Desktop inline quick chips -->
      <div v-else class="loc-bar__desktop-controls">
        <button
          type="button"
          class="loc-chip"
          :class="{ 'is-active': !location }"
          :aria-pressed="!location"
          @click="selectAny"
        >
          {{ t('location.any') }}
        </button>

        <button
          v-for="s in suggestedCountries"
          :key="s.iso"
          type="button"
          class="loc-chip"
          :class="{ 'is-active': location?.mode === 'country' && location.iso === s.iso }"
          @click="selectCountry(s.iso)"
        >
          {{ s.name }}
        </button>

        <button
          type="button"
          class="btn btn--subtle loc-btn"
          @click="mapOpen = true"
        >
          <MapPin :size="16" :stroke-width="2" aria-hidden="true" />
          <span>{{ t('location.pickOnMap') }}</span>
        </button>

        <button
          type="button"
          class="btn btn--subtle loc-btn"
          :aria-expanded="showAdvanced"
          @click="showAdvanced = !showAdvanced"
        >
          <SlidersHorizontal :size="16" :stroke-width="2" aria-hidden="true" />
          <span>{{ t('location.edit') }}</span>
          <ChevronDown :size="15" :stroke-width="2" aria-hidden="true" />
        </button>

        <button
          v-if="location"
          type="button"
          class="icon-btn"
          :aria-label="t('location.clear')"
          :title="t('location.clear')"
          @click="selectAny"
        >
          <X :size="18" :stroke-width="2" aria-hidden="true" />
        </button>
      </div>

      <!-- Phone compact controls -->
      <div v-if="!rerankDisabled" class="loc-bar__phone-controls">
        <button
          type="button"
          class="btn btn--subtle loc-btn"
          @click="controlsSheetOpen = true"
        >
          <span>{{ t('location.edit') }}</span>
        </button>
        <button
          v-if="location"
          type="button"
          class="icon-btn"
          :aria-label="t('location.clear')"
          @click="selectAny"
        >
          <X :size="18" :stroke-width="2" aria-hidden="true" />
        </button>
      </div>
    </div>

    <!-- Desktop expandable detail controls (country search, Ecuador regions, Andes side, elevation) -->
    <div v-if="showAdvanced" class="loc-advanced fact-box">
      <div class="loc-adv-grid">
        <!-- Searchable country picker -->
        <div class="loc-field">
          <label class="text-meta" for="loc-country-search">{{ t('location.allCountries') }}</label>
          <input
            id="loc-country-search"
            v-model="countrySearch"
            type="search"
            class="loc-input"
            :placeholder="t('location.countrySearch')"
          />
          <select
            class="loc-input"
            :aria-label="t('location.allCountries')"
            :value="location?.mode === 'country' ? location.iso : ''"
            @change="selectCountry(($event.target as HTMLSelectElement).value)"
          >
            <option value="">{{ t('location.any') }}</option>
            <option v-for="c in filteredCountries" :key="c.iso" :value="c.iso">
              {{ c.name }}
            </option>
          </select>
        </div>

        <!-- Ecuador regions -->
        <div class="loc-field">
          <span class="text-meta">{{ t('location.ecuadorRegions') }}</span>
          <div class="chip-wrap">
            <button
              v-for="r in EC_REGIONS"
              :key="r"
              type="button"
              class="loc-chip"
              :class="{ 'is-active': location?.mode === 'region' && location.region === r }"
              :title="ecRegionLabel(r)"
              @click="selectEcRegion(r)"
            >
              {{ ecRegionShort(r) }}
            </button>
          </div>
        </div>

        <!-- Manual East/West of Andes override -->
        <div v-if="isEcuadorSelected" class="loc-field">
          <span class="text-meta">{{ t('location.andesSide') }}</span>
          <div class="chip-wrap" role="radiogroup" :aria-label="t('location.andesSide')">
            <button
              type="button"
              role="radio"
              :aria-checked="manualSide === null"
              class="loc-chip"
              :class="{ 'is-active': manualSide === null }"
              @click="emit('update:manual-side', null)"
            >
              {{ t('location.autoAndes') }}
            </button>
            <button
              type="button"
              role="radio"
              :aria-checked="manualSide === 'West'"
              class="loc-chip"
              :class="{ 'is-active': manualSide === 'West' }"
              @click="emit('update:manual-side', 'West')"
            >
              {{ t('location.west') }}
            </button>
            <button
              type="button"
              role="radio"
              :aria-checked="manualSide === 'East'"
              class="loc-chip"
              :class="{ 'is-active': manualSide === 'East' }"
              @click="emit('update:manual-side', 'East')"
            >
              {{ t('location.east') }}
            </button>
          </div>
        </div>

        <!-- Elevation slider + synchronized numeric meters input -->
        <div class="loc-field">
          <label class="text-meta" for="loc-elev-num">
            <Mountain :size="14" :stroke-width="2" style="vertical-align: -2px" aria-hidden="true" />
            {{ t('location.elevation') }}
          </label>
          <div class="elev-row">
            <input
              type="range"
              min="0"
              max="4500"
              step="50"
              class="elev-slider"
              :aria-label="t('location.elevation')"
              :value="currentElevation ?? 0"
              @input="setElevation(Number(($event.target as HTMLInputElement).value))"
            />
            <input
              id="loc-elev-num"
              type="number"
              min="0"
              max="5000"
              step="50"
              class="loc-input elev-num mono-num"
              :placeholder="t('location.elevationUnknown')"
              :value="currentElevation ?? ''"
              @input="onElevInput"
            />
            <button
              v-if="currentElevation !== null"
              type="button"
              class="icon-btn"
              :aria-label="t('location.elevationUnknown')"
              @click="setElevation(null)"
            >
              <X :size="16" :stroke-width="2" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Phone location options sheet -->
    <Teleport to="body">
      <div
        v-if="controlsSheetOpen"
        class="sheet-backdrop"
        @click.self="controlsSheetOpen = false"
        @keydown="onSheetKeydown"
      >
        <div
          ref="sheetRef"
          class="loc-sheet card"
          role="dialog"
          aria-modal="true"
          :aria-label="t('location.edit')"
        >
          <div class="loc-sheet__head">
            <h3 class="text-section">{{ t('location.label') }}</h3>
            <button
              ref="sheetCloseRef"
              type="button"
              class="icon-btn"
              :aria-label="t('install.close')"
              @click="controlsSheetOpen = false"
            >
              <X :size="20" :stroke-width="2" aria-hidden="true" />
            </button>
          </div>

          <div class="loc-sheet__body">
            <div class="chip-wrap">
              <button
                type="button"
                class="btn"
                :class="{ 'is-chosen': !location }"
                @click="selectAny(); controlsSheetOpen = false"
              >
                {{ t('location.any') }}
              </button>
              <button
                type="button"
                class="btn"
                @click="controlsSheetOpen = false; mapOpen = true"
              >
                <MapPin :size="18" :stroke-width="2" aria-hidden="true" />
                <span>{{ t('location.pickOnMap') }}</span>
              </button>
            </div>

            <div class="loc-field">
              <label class="text-meta" for="phone-country-select">{{ t('location.allCountries') }}</label>
              <select
                id="phone-country-select"
                class="loc-input"
                :value="location?.mode === 'country' ? location.iso : ''"
                @change="selectCountry(($event.target as HTMLSelectElement).value)"
              >
                <option value="">{{ t('location.any') }}</option>
                <option v-for="c in allCountries" :key="c.iso" :value="c.iso">
                  {{ c.name }}
                </option>
              </select>
            </div>

            <div class="loc-field">
              <span class="text-meta">{{ t('location.ecuadorRegions') }}</span>
              <div class="chip-wrap">
                <button
                  v-for="r in EC_REGIONS"
                  :key="r"
                  type="button"
                  class="btn btn--subtle"
                  :class="{ 'is-chosen': location?.mode === 'region' && location.region === r }"
                  @click="selectEcRegion(r)"
                >
                  {{ ecRegionShort(r) }}
                </button>
              </div>
            </div>

            <div v-if="isEcuadorSelected" class="loc-field">
              <span class="text-meta">{{ t('location.andesSide') }}</span>
              <div class="chip-wrap">
                <button
                  type="button"
                  class="btn btn--subtle"
                  :class="{ 'is-chosen': manualSide === null }"
                  @click="emit('update:manual-side', null)"
                >
                  {{ t('location.autoAndes') }}
                </button>
                <button
                  type="button"
                  class="btn btn--subtle"
                  :class="{ 'is-chosen': manualSide === 'West' }"
                  @click="emit('update:manual-side', 'West')"
                >
                  {{ t('location.west') }}
                </button>
                <button
                  type="button"
                  class="btn btn--subtle"
                  :class="{ 'is-chosen': manualSide === 'East' }"
                  @click="emit('update:manual-side', 'East')"
                >
                  {{ t('location.east') }}
                </button>
              </div>
            </div>

            <div class="loc-field">
              <label class="text-meta" for="phone-elev-num">{{ t('location.elevation') }}</label>
              <div class="elev-row">
                <input
                  type="range"
                  min="0"
                  max="4500"
                  step="50"
                  class="elev-slider"
                  :aria-label="t('location.elevation')"
                  :value="currentElevation ?? 0"
                  @input="setElevation(Number(($event.target as HTMLInputElement).value))"
                />
                <input
                  id="phone-elev-num"
                  type="number"
                  min="0"
                  max="5000"
                  step="50"
                  class="loc-input elev-num mono-num"
                  :value="currentElevation ?? ''"
                  @input="onElevInput"
                />
              </div>
            </div>

            <button
              type="button"
              class="btn btn--primary"
              style="width: 100%"
              @click="controlsSheetOpen = false"
            >
              {{ t('location.applyLocation') }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- Lazy-loaded Leaflet Map Dialog -->
    <LocationMapModal
      v-if="mapOpen"
      :open="mapOpen"
      :initial-lat="location?.mode === 'coords' ? location.lat : null"
      :initial-lon="location?.mode === 'coords' ? location.lon : null"
      @close="mapOpen = false"
      @apply="onMapApply"
    />
  </section>
</template>

<style scoped>
.loc-bar {
  padding: 0 var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.loc-bar__row {
  min-height: var(--touch-target);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.loc-bar__summary {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.loc-pin-icon {
  color: var(--accent-warm);
  flex-shrink: 0;
}

.loc-bar__label {
  flex-shrink: 0;
}

.loc-bar__value {
  font-weight: 600;
  color: var(--ink-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.loc-bar__desktop-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.loc-bar__disabled {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  flex-wrap: wrap;
}

.loc-bar__phone-controls {
  display: none;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.loc-chip {
  min-height: var(--touch-target);
  min-width: 44px;
  padding: 4px 10px;
  border-radius: var(--radius-control);
  border: 1px solid var(--border-subtle);
  background-color: var(--bg-surface);
  color: var(--ink-secondary);
  font-family: var(--font-sans);
  font-size: var(--text-meta);
  font-weight: 600;
  cursor: pointer;
}

.loc-chip.is-active {
  background-color: var(--bg-recessed);
  color: var(--accent-primary);
  border-color: var(--border-control);
  box-shadow: var(--selected-bar);
}

.loc-btn {
  min-height: var(--touch-target);
  padding: 4px 10px;
  font-size: var(--text-meta);
}

@media (max-width: 999px) {
  .loc-bar {
    padding: var(--space-1) var(--space-2);
  }

  .loc-bar__summary {
    gap: var(--space-2);
  }

  .loc-btn,
  .loc-chip {
    min-height: var(--touch-target);
    padding: 6px 12px;
  }
}

.loc-advanced {
  margin-bottom: var(--space-2);
}

.loc-adv-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: var(--space-3);
}

.loc-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.loc-input {
  min-height: var(--touch-target);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: var(--text-control);
}

.chip-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.elev-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.elev-slider {
  flex: 1;
  min-width: 80px;
  min-height: var(--touch-target);
  accent-color: var(--accent-primary);
}

.elev-num {
  width: 96px;
}

.sheet-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  background-color: var(--scrim);
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: var(--space-3);
}

.loc-sheet {
  width: 100%;
  max-width: 440px;
  max-height: 85dvh;
  overflow-y: auto;
  border-radius: var(--radius-dialog);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-bottom: calc(var(--space-4) + env(safe-area-inset-bottom, 0px));
}

.loc-sheet__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.loc-sheet__body {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

@media (max-width: 999px) {
  .loc-bar__desktop-controls,
  .loc-bar__label,
  .loc-bar__disabled-hint,
  .loc-advanced {
    display: none;
  }

  .loc-bar__phone-controls {
    display: flex;
  }
}
</style>
