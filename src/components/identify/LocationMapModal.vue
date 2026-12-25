<script setup lang="ts">
import 'leaflet/dist/leaflet.css'
import L from 'leaflet'
import { computed, nextTick, onMounted, onUnmounted, ref, toRef, watch } from 'vue'
import { MapPin, WifiOff, X } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import { isOnline, resolvedTheme } from '../../lib/appState'
import { countryIn, countryName, loadCountryShapes, type CountryShapes } from '../../lib/geo/countries'
import { useDialogLayer } from '../../lib/ui/focusTrap'

const props = defineProps<{
  open: boolean
  initialLat: number | null
  initialLon: number | null
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'apply', payload: { lat: number; lon: number; iso: string | null }): void
}>()

const { locale, t } = useI18n()

const dialogRef = ref<HTMLElement | null>(null)
const closeBtnRef = ref<HTMLButtonElement | null>(null)
const mapElRef = ref<HTMLElement | null>(null)

const lat = ref<number>(props.initialLat ?? -1.0)
const lon = ref<number>(props.initialLon ?? -78.0)
const hasPin = ref<boolean>(props.initialLat !== null && props.initialLon !== null)
const shapes = ref<CountryShapes | null>(null)
let backdropDown = false

let map: L.Map | null = null
let tileLayer: L.TileLayer | null = null
let marker: L.Marker | null = null

const { onKeydown } = useDialogLayer(toRef(props, 'open'), () => emit('close'), dialogRef, closeBtnRef)

const detectedIso = computed<string | null>(() => {
  if (!hasPin.value || !shapes.value) return null
  return countryIn(shapes.value, lat.value, lon.value)
})

const detectedCountryLabel = computed(() =>
  detectedIso.value ? countryName(detectedIso.value, locale.value) : t('location.noneSelected'),
)

function createRustPinIcon() {
  return L.divIcon({
    className: 'lep-rust-pin',
    html: '<span class="lep-rust-pin__dot"></span>',
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  })
}

function updateTileLayer() {
  if (!map) return
  if (tileLayer) {
    map.removeLayer(tileLayer)
    tileLayer = null
  }
  if (!isOnline.value) return
  if (resolvedTheme.value === 'dark') {
    tileLayer = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      {
        maxZoom: 16,
        attribution: 'Esri, HERE, Garmin',
      },
    ).addTo(map)
  } else {
    tileLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map)
  }
}

function syncMarker() {
  if (!map || !hasPin.value) return
  const ll: L.LatLngExpression = [lat.value, lon.value]
  if (!marker) {
    marker = L.marker(ll, { icon: createRustPinIcon(), draggable: true }).addTo(map)
    marker.on('dragend', () => {
      const pos = marker!.getLatLng()
      lat.value = Number(pos.lat.toFixed(4))
      lon.value = Number(pos.lng.toFixed(4))
    })
  } else {
    marker.setLatLng(ll)
  }
}

function initMap() {
  if (!mapElRef.value || map) return
  map = L.map(mapElRef.value, {
    center: [lat.value, lon.value],
    zoom: hasPin.value ? 7 : 4,
    zoomControl: true,
  })
  updateTileLayer()
  if (hasPin.value) syncMarker()
  map.on('click', (ev: L.LeafletMouseEvent) => {
    lat.value = Number(ev.latlng.lat.toFixed(4))
    lon.value = Number(ev.latlng.lng.toFixed(4))
    hasPin.value = true
    syncMarker()
  })
}

function onCoordManualInput() {
  if (Number.isFinite(lat.value) && Number.isFinite(lon.value)) {
    hasPin.value = true
    syncMarker()
    map?.setView([lat.value, lon.value], Math.max(map.getZoom(), 6))
  }
}

function applyPin() {
  if (!Number.isFinite(lat.value) || !Number.isFinite(lon.value)) return
  emit('apply', {
    lat: lat.value,
    lon: lon.value,
    iso: detectedIso.value,
  })
}

function onBackdropDown(e: PointerEvent) {
  backdropDown = e.target === e.currentTarget
}
function onBackdropUp(e: PointerEvent) {
  if (backdropDown && e.target === e.currentTarget) emit('close')
  backdropDown = false
}

watch([resolvedTheme, isOnline], () => {
  updateTileLayer()
})

onMounted(async () => {
  shapes.value = await loadCountryShapes().catch(() => null)
  await nextTick()
  initMap()
})

onUnmounted(() => {
  map?.remove()
  map = null
  tileLayer = null
  marker = null
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="modal-backdrop"
      @pointerdown="onBackdropDown"
      @pointerup="onBackdropUp"
      @keydown="onKeydown"
    >
      <div
        ref="dialogRef"
        class="map-dialog card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="map-dialog-title"
      >
        <header class="map-dialog__head">
          <div class="map-dialog__title-row">
            <MapPin :size="20" :stroke-width="2" style="color: var(--accent-warm)" aria-hidden="true" />
            <h2 id="map-dialog-title" class="text-section">{{ t('location.mapTitle') }}</h2>
          </div>
          <button
            ref="closeBtnRef"
            type="button"
            class="icon-btn"
            :aria-label="t('install.close')"
            @click="emit('close')"
          >
            <X :size="20" :stroke-width="2" aria-hidden="true" />
          </button>
        </header>

        <div class="map-dialog__grid">
          <div class="map-stage">
            <div v-if="!isOnline" class="offline-banner card card--warn">
              <WifiOff :size="16" :stroke-width="2" aria-hidden="true" />
              <span class="text-meta">{{ t('location.offlineMapNote') }}</span>
            </div>
            <div ref="mapElRef" class="leaflet-canvas" />
          </div>

          <aside class="map-sidebar">
            <div class="fact-box">
              <div class="fact-box__row">
                <span class="fact-box__label">{{ t('location.mapLegendTitle') }}</span>
                <span class="fact-box__value">{{ detectedCountryLabel }}</span>
              </div>
              <p class="text-meta" style="margin: 6px 0 0">{{ t('location.mapLegendBody') }}</p>
            </div>

            <div class="coord-inputs">
              <label class="coord-field">
                <span class="text-meta">{{ t('location.latLabel') }}</span>
                <input
                  v-model.number="lat"
                  type="number"
                  step="0.01"
                  min="-90"
                  max="90"
                  class="coord-input mono-num"
                  @change="onCoordManualInput"
                />
              </label>
              <label class="coord-field">
                <span class="text-meta">{{ t('location.lonLabel') }}</span>
                <input
                  v-model.number="lon"
                  type="number"
                  step="0.01"
                  min="-180"
                  max="180"
                  class="coord-input mono-num"
                  @change="onCoordManualInput"
                />
              </label>
            </div>

            <div class="map-sidebar__foot">
              <button
                type="button"
                class="btn btn--primary"
                style="width: 100%"
                @click="applyPin"
              >
                {{ t('location.applyLocation') }}
              </button>
            </div>
          </aside>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 85;
  background-color: var(--scrim);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
}

.map-dialog {
  width: 100%;
  max-width: 960px;
  height: min(600px, 90dvh);
  border-radius: var(--radius-dialog);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  overflow: hidden;
}

.map-dialog__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  flex-shrink: 0;
}

.map-dialog__title-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.map-dialog__grid {
  display: grid;
  grid-template-columns: 1fr 260px;
  gap: var(--space-4);
  flex: 1;
  min-height: 0;
}

.map-stage {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-height: 0;
}

.offline-banner {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2);
}

.leaflet-canvas {
  flex: 1;
  min-height: 240px;
  border-radius: var(--radius-control);
  border: 1px solid var(--border-control);
  background-color: var(--bg-recessed);
}

.map-sidebar {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  justify-content: space-between;
}

.coord-inputs {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.coord-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.coord-input {
  min-height: var(--touch-target);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font-size: var(--text-control);
}

.map-sidebar__foot {
  margin-top: auto;
}

@media (max-width: 767px) {
  .modal-backdrop {
    padding: 0;
  }

  .map-dialog {
    height: 100dvh;
    max-width: none;
    border-radius: 0;
    padding-bottom: calc(var(--space-4) + env(safe-area-inset-bottom, 0px));
  }

  .map-dialog__grid {
    grid-template-columns: 1fr;
    grid-template-rows: 1fr auto;
    gap: var(--space-3);
  }

  .coord-inputs {
    flex-direction: row;
  }

  .coord-field {
    flex: 1;
  }
}

:deep(.lep-rust-pin) {
  background: transparent;
  border: 0;
}

:deep(.lep-rust-pin__dot) {
  display: block;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background-color: var(--accent-warm);
  border: 3px solid #ffffff;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.55);
}

:deep(.leaflet-control-zoom a) {
  min-width: 44px;
  min-height: 44px;
  line-height: 42px;
}
</style>
