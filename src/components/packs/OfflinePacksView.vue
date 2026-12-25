<script setup lang="ts">
import { computed, onActivated, onMounted, ref } from 'vue'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  HardDrive,
  Lock,
  Pause,
  Play,
  Server,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-vue-next'
import InstallBanner from '../InstallBanner.vue'
import { useI18n } from '../../i18n'
import {
  activeLocalModel,
  activeServerHost,
  cancelPackTransfer,
  deletePackById,
  endpointRevision,
  isOnline,
  packManager,
  packSnapshot,
  packTransfers,
  pausePackTransfer,
  refreshPackSnapshot,
  setActiveLocalModel,
  startPackTransfer,
} from '../../lib/appState'
import { calculateMissingModelBytes, type MissingModelBytes } from '../../lib/inference/publicModels'
import {
  createServerClient,
  isValidHttpsEndpoint,
  loadEndpointConfig,
  restoreDefaultEndpoints,
  saveEndpointConfig,
} from '../../lib/inference/serverClient'
import {
  checkSpaceForBytes,
  getStorageSummary,
  isDesktopRecommendedForFull,
  type PackId,
  type StorageSummary,
} from '../../lib/packs/packManager'
import { useInstallPrompt } from '../../lib/pwa/useInstallPrompt'

const props = defineProps<{
  installPrompt: ReturnType<typeof useInstallPrompt>
}>()

const { locale, t, fmtMb, fmtNum } = useI18n()

const storage = ref<StorageSummary>({
  usageBytes: null,
  quotaBytes: null,
  remainingBytes: null,
  persistence: 'unknown',
})
const defaultHasWebGpu = typeof navigator !== 'undefined' && 'gpu' in navigator
const smallMissing = ref<MissingModelBytes | null>(
  calculateMissingModelBytes('small', null, new Set(), { hasWebGpu: defaultHasWebGpu }),
)
const fullMissing = ref<MissingModelBytes | null>(
  calculateMissingModelBytes('full', null, new Set(), { hasWebGpu: defaultHasWebGpu }),
)
const spaceError = ref<string | null>(null)
const confirmDeleteId = ref<PackId | null>(null)
const confirmCancelId = ref<PackId | null>(null)

const desktopRecommended = isDesktopRecommendedForFull()

// Endpoint settings state
const editingEndpoint = ref(false)
const primaryUrlInput = ref('')
const fallbackUrlInput = ref('')
const endpointError = ref<string | null>(null)
const endpointTestMsg = ref<string | null>(null)
const endpointTesting = ref(false)

async function refreshAll(inventory = true) {
  const [st, sm, fl] = await Promise.all([
    getStorageSummary(),
    packManager.engine.getMissingBytes('small').catch(() => null),
    packManager.engine.getMissingBytes('full').catch(() => null),
    inventory ? refreshPackSnapshot() : null,
  ])
  storage.value = st
  smallMissing.value = sm
  fullMissing.value = fl
}

function syncEndpointInputs() {
  const cfg = loadEndpointConfig()
  primaryUrlInput.value = cfg.primary
  fallbackUrlInput.value = cfg.fallback
  endpointError.value = null
}

onMounted(syncEndpointInputs)

onActivated(() => {
  void refreshAll()
})

const storagePercent = computed(() => {
  if (storage.value.usageBytes === null || !storage.value.quotaBytes) return 0
  return Math.min(100, Math.round((storage.value.usageBytes / storage.value.quotaBytes) * 100))
})

const persistenceLabel = computed(() => {
  if (storage.value.persistence === 'protected') return t('packs.persistenceProtected')
  if (storage.value.persistence === 'may_clear') return t('packs.persistenceMayClear')
  return t('packs.persistenceUnknown')
})

const bothModelsInstalled = computed(
  () => packSnapshot.value.models.small && packSnapshot.value.models.full,
)

const activeModelReadiness = computed(() => {
  const m = packSnapshot.value.models
  if (m.full && m.small) {
    return activeLocalModel.value === 'full' ? t('status.modelFull') : t('status.modelFast')
  }
  if (m.full) return t('status.modelFull')
  if (m.small) return t('status.modelFast')
  return t('packs.notInstalled')
})

const mediaSections = [
  { title: 'packs.sectionThumbs', rows: [
    { id: 'museum_wings', key: 'museum', desc: 'packs.museumWingsDesc' },
    { id: 'field_thumbs', key: 'field', desc: 'packs.fieldThumbsDesc' },
  ] },
  { title: 'packs.sectionGuides', rows: [
    { id: 'guides', key: 'guides', desc: 'packs.guidesDesc' },
  ] },
] as const

function transferLabel(id: PackId) {
  const tr = packTransfers[id]
  const format = new Intl.NumberFormat(locale.value === 'es' ? 'es-EC' : 'en-US', {
    minimumFractionDigits: 1, maximumFractionDigits: 1,
  })
  const mb = (n: number) => format.format(n / 1_000_000)
  const phase = tr.phase === 'paused' ? t('packs.pausedManual')
    : tr.phase === 'waiting' ? t('packs.pausedOffline')
    : tr.phase === 'verifying' ? t('packs.verifying') : ''
  const total = tr.totalBytes || packSize(id)
  return [phase, mb(tr.doneBytes) + ' / ' + (id === 'field_thumbs' ? '≈' : '') + mb(total) + ' MB']
    .filter(Boolean).join(' · ')
}

function transferError(id: PackId) {
  switch (packTransfers[id].error) {
    case 'quota': return t('packs.quotaError')
    case 'network': return t('packs.errorNetwork')
    case 'corrupt': return t('packs.errorCorrupt')
    case 'busy': return t('packs.errorBusy')
    case 'incomplete': return t('packs.errorIncomplete')
    case 'server': return t('packs.errorServer')
    default: return t('packs.errorGeneric')
  }
}

// The two models share files, so neither can be deleted while the other one is being written.
const siblingBusy = (id: 'model_small' | 'model_full') =>
  packTransfers[id === 'model_small' ? 'model_full' : 'model_small'].active

function packDisplayName(id: PackId): string {
  switch (id) {
    case 'model_small':
      return t('packs.fastModelName')
    case 'model_full':
      return t('packs.fullModelName')
    case 'museum_wings':
      return t('packs.museumWingsName')
    case 'field_thumbs':
      return t('packs.fieldThumbsName', { count: fmtNum(packSnapshot.value.field.total) })
    case 'guides':
      return t('packs.guidesName', { count: fmtNum(packSnapshot.value.guides.total) })
  }
}

function requiredBytesFor(id: PackId): number {
  for (const section of mediaSections) {
    for (const row of section.rows) {
      if (row.id === id) return Math.max(0, packSize(id) - (packSnapshot.value[row.key].cachedBytes ?? 0))
    }
  }
  return packSize(id)
}

function packSize(id: PackId): number {
  if (id === 'model_small') return smallMissing.value?.missingBytes ?? 83_900_000
  if (id === 'model_full') return fullMissing.value?.missingBytes ?? 790_600_000
  if (id === 'museum_wings') return packSnapshot.value.museum.totalBytes
  if (id === 'field_thumbs') return packSnapshot.value.field.estimatedBytes
  return packSnapshot.value.guides.totalBytes
}

// A cancel during a storage estimate must also invalidate the pending resume.
const estimates = new Map<PackId, symbol>()
async function beginDownload(id: PackId) {
  const token = Symbol()
  estimates.set(id, token)
  spaceError.value = null
  if (packTransfers[id].phase === 'paused' && !id.startsWith('model_')) await refreshPackSnapshot()
  const st = await getStorageSummary()
  if (estimates.get(id) !== token) return
  estimates.delete(id)
  storage.value = st
  const check = checkSpaceForBytes(st, requiredBytesFor(id))
  if (!check.ok) {
    spaceError.value = t('packs.insufficientSpace', { needed: fmtMb(check.shortfallBytes) })
    return
  }
  await startPackTransfer(id)
  await refreshAll(false)
}

async function confirmDeletePack(id: PackId) {
  estimates.delete(id)
  confirmDeleteId.value = null
  await deletePackById(id)
  await refreshAll(false)
}

async function confirmCancelTransfer(id: PackId) {
  estimates.delete(id)
  confirmCancelId.value = null
  await cancelPackTransfer(id)
  await refreshAll(false)
}

function transferPct(id: PackId): number {
  const tr = packTransfers[id]
  if (!tr.totalBytes) return 0
  return Math.min(100, Math.round((tr.doneBytes / tr.totalBytes) * 100))
}

function isQueued(id: PackId): boolean {
  return packSnapshot.value.queuedPacks.includes(id)
}

async function testEndpointConnection() {
  endpointError.value = null
  endpointTestMsg.value = null
  if (!isValidHttpsEndpoint(primaryUrlInput.value)) {
    endpointError.value = t('packs.endpointInvalidUrl')
    return
  }
  if (fallbackUrlInput.value.trim() && !isValidHttpsEndpoint(fallbackUrlInput.value)) {
    endpointError.value = t('packs.endpointInvalidUrl')
    return
  }
  endpointTesting.value = true
  try {
    const probeClient = createServerClient({
      endpoints: {
        primary: primaryUrlInput.value.trim().replace(/\/+$/, ''),
        fallback: fallbackUrlInput.value.trim().replace(/\/+$/, ''),
      },
      onStateChange: () => {
        endpointRevision.value++
      },
    })
    const res = await probeClient.testConnection()
    endpointRevision.value++
    if (res.ok && !res.usedFallback) {
      endpointTestMsg.value = t('packs.endpointTestOk', { host: res.host, ms: res.ms })
    } else if (res.ok && res.usedFallback) {
      endpointTestMsg.value = t('packs.endpointTestFallback', { host: res.host, ms: res.ms })
    } else {
      endpointTestMsg.value = t('packs.endpointTestFail')
    }
  } finally {
    endpointTesting.value = false
  }
}

function saveEndpoints() {
  endpointError.value = null
  if (!isValidHttpsEndpoint(primaryUrlInput.value)) {
    endpointError.value = t('packs.endpointInvalidUrl')
    return
  }
  if (fallbackUrlInput.value.trim() && !isValidHttpsEndpoint(fallbackUrlInput.value)) {
    endpointError.value = t('packs.endpointInvalidUrl')
    return
  }
  saveEndpointConfig({
    primary: primaryUrlInput.value,
    fallback: fallbackUrlInput.value,
  })
  endpointRevision.value++
  editingEndpoint.value = false
}

function restoreEndpoints() {
  restoreDefaultEndpoints()
  syncEndpointInputs()
  endpointRevision.value++
  endpointTestMsg.value = null
}
</script>

<template>
  <div class="packs-view">
    <header class="packs-head">
      <h1 class="text-title packs-title">{{ t('packs.heading') }}</h1>
    </header>

    <!-- Storage: heading, meter and figures on one line across the top -->
    <section class="card storage-card">
      <div class="storage-card__top">
        <div class="storage-card__lead">
          <HardDrive :size="20" :stroke-width="2" aria-hidden="true" />
          <h2 class="text-section">{{ t('packs.storageHeading') }}</h2>
        </div>
        <span
          class="badge"
          :class="storage.persistence === 'protected' ? 'badge--ok' : 'badge--warn'"
        >
          <Lock v-if="storage.persistence === 'protected'" :size="13" aria-hidden="true" />
          <ShieldAlert v-else :size="13" aria-hidden="true" />
          <span>{{ persistenceLabel }}</span>
        </span>
      </div>

      <template v-if="storage.usageBytes !== null && storage.quotaBytes !== null">
        <div
          class="storage-meter"
          role="progressbar"
          :aria-valuenow="storagePercent"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-label="t('packs.storageHeading')"
        >
          <div class="storage-meter__fill" :style="{ width: `${storagePercent}%` }" />
        </div>
        <div class="storage-figures">
          <span class="text-meta">
            {{ t('packs.storageUsed') }}:
            <strong class="mono-num">{{ fmtMb(storage.usageBytes) }}</strong>
          </span>
          <span class="text-meta">
            {{ t('packs.storageQuota') }}:
            <strong class="mono-num">{{ fmtMb(storage.remainingBytes ?? 0) }}</strong>
          </span>
        </div>
      </template>
      <p v-else class="text-meta" style="margin: 0">{{ t('packs.storageUnavailable') }}</p>

      <p v-if="spaceError" class="text-meta" style="color: var(--semantic-danger); margin: 0" role="alert">
        {{ spaceError }}
      </p>

      <!-- Manual Install App trigger inside Packs (hidden in standalone) -->
      <InstallBanner
        v-if="props.installPrompt.canInstallManually.value"
        :show="true"
        :compact="true"
        @install="props.installPrompt.triggerInstall()"
        @dismiss="props.installPrompt.dismissFor14Days()"
      />
    </section>

    <!-- Three equal columns; the readiness facts sit under the guides in the third -->
    <div class="packs-columns">
      <!-- SECTION 1: LOCAL AI MODELS -->
      <section class="card pack-section">
        <h2 class="text-section pack-section__title">{{ t('packs.sectionModels') }}</h2>

        <!-- Active model radio selector when both Fast and Full + Immature are installed -->
        <div v-if="bothModelsInstalled" class="fact-box active-model-switch">
          <span class="text-meta" style="font-weight: 600">{{ t('status.activeModelLabel') }}</span>
          <div class="active-model-radios" role="radiogroup" :aria-label="t('status.activeModelLabel')">
            <button
              type="button"
              role="radio"
              :aria-checked="activeLocalModel === 'small'"
              class="btn seg-radio"
              :class="{ 'is-chosen': activeLocalModel === 'small' }"
              @click="setActiveLocalModel('small')"
            >
              <Check v-if="activeLocalModel === 'small'" :size="15" aria-hidden="true" />
              <span>{{ t('packs.fastModelName') }}</span>
            </button>
            <button
              type="button"
              role="radio"
              :aria-checked="activeLocalModel === 'full'"
              class="btn seg-radio"
              :class="{ 'is-chosen': activeLocalModel === 'full' }"
              @click="setActiveLocalModel('full')"
            >
              <Check v-if="activeLocalModel === 'full'" :size="15" aria-hidden="true" />
              <span>{{ t('packs.fullModelName') }}</span>
            </button>
          </div>
        </div>

        <!-- Fast Model Row -->
        <div class="pack-row">
          <div class="pack-row__head">
            <span class="pack-row__name">{{ t('packs.fastModelName') }}</span>
            <span class="badge mono-num">
              {{ fmtMb(smallMissing ? (packSnapshot.models.small ? smallMissing.totalPackBytes : smallMissing.missingBytes) : 83_900_000) }}
            </span>
          </div>
          <p class="text-meta pack-row__desc">{{ t('packs.fastModelDesc') }}</p>

          <!-- Progress or actions -->
          <div v-if="packTransfers.model_small.active || packTransfers.model_small.phase === 'paused'" class="pack-progress">
            <div class="progress-track">
              <div class="progress-fill" :style="{ width: `${transferPct('model_small')}%` }" />
            </div>
            <div class="progress-meta text-meta mono-num" role="status" aria-atomic="true">
              <span>{{ transferLabel('model_small') }}</span>
              <span>{{ transferPct('model_small') }}%</span>
            </div>
            <div v-if="confirmCancelId === 'model_small'" class="confirm-box fact-box">
              <span class="text-meta">{{ t('packs.confirmCancelTransfer') }}</span>
              <div class="pack-actions">
                <button type="button" class="btn btn--danger" @click="confirmCancelTransfer('model_small')">
                  {{ t('packs.cancel') }}
                </button>
                <button type="button" class="btn btn--subtle" @click="confirmCancelId = null">
                  {{ t('packs.keepAction') }}
                </button>
              </div>
            </div>
            <div v-else class="pack-actions">
              <button
                v-if="packTransfers.model_small.active"
                type="button"
                class="btn btn--subtle"
                @click="pausePackTransfer('model_small')"
              >
                <Pause :size="16" aria-hidden="true" />
                <span>{{ t('packs.pause') }}</span>
              </button>
              <button
                v-else
                type="button"
                class="btn btn--primary"
                :disabled="packTransfers.model_full.active"
                @click="beginDownload('model_small')"
              >
                <Play :size="16" aria-hidden="true" />
                <span>{{ t('packs.resume') }}</span>
              </button>
              <button type="button" class="btn btn--danger" @click="confirmCancelId = 'model_small'">
                <X :size="16" aria-hidden="true" />
                <span>{{ t('packs.cancel') }}</span>
              </button>
            </div>
          </div>

          <div v-else-if="confirmDeleteId === 'model_small'" class="confirm-box fact-box">
            <p class="text-meta" style="margin: 0 0 8px">
              {{ t('packs.confirmDeletePack', { name: packDisplayName('model_small') }) }}
            </p>
            <div class="pack-actions">
              <button type="button" class="btn btn--danger" :disabled="siblingBusy('model_small')" @click="confirmDeletePack('model_small')">
                {{ t('packs.delete') }}
              </button>
              <button type="button" class="btn btn--subtle" @click="confirmDeleteId = null">
                {{ t('packs.keepAction') }}
              </button>
            </div>
          </div>

          <div v-else class="pack-actions">
            <span v-if="packSnapshot.models.small" class="badge badge--ok">
              <Check :size="13" aria-hidden="true" />
              <span>{{ t('packs.ready') }}</span>
            </span>
            <span v-else-if="isQueued('model_small')" class="badge badge--warn">
              <Clock :size="13" aria-hidden="true" />
              <span>{{ t('packs.queuedOffline') }}</span>
            </span>
            <button
              v-if="isQueued('model_small')" type="button" class="btn"
              @click="confirmCancelTransfer('model_small')"
            >{{ t('packs.cancel') }}</button>
            <button
              v-else-if="!packSnapshot.models.small"
              type="button"
              class="btn btn--primary"
              :disabled="packTransfers.model_full.active"
              @click="beginDownload('model_small')"
            >
              <Download :size="16" aria-hidden="true" />
              <span>{{ packTransfers.model_small.phase === 'error' ? t('packs.retry') : t('packs.download') }}</span>
            </button>
            <button
              v-else
              type="button"
              class="btn btn--danger"
              :disabled="siblingBusy('model_small')"
              :title="siblingBusy('model_small') ? t('packs.deleteBusy') : undefined"
              :aria-describedby="siblingBusy('model_small') ? 'delete-busy-small' : undefined"
              @click="confirmDeleteId = 'model_small'"
            >
              <Trash2 :size="16" aria-hidden="true" />
              <span>{{ t('packs.delete') }}</span>
            </button>
          </div>
          <p v-if="packSnapshot.models.small && siblingBusy('model_small')" id="delete-busy-small" class="text-meta" style="margin: 0">
            {{ t('packs.deleteBusy') }}
          </p>
          <p role="alert" v-if="packTransfers.model_small.error" class="text-meta" style="color: var(--semantic-danger); margin: 0">
            {{ transferError('model_small') }}
          </p>
        </div>

        <!-- Full + Immature Model Row (with mandatory "Built with DINOv3." + license link!) -->
        <div class="pack-row">
          <div class="pack-row__head">
            <span class="pack-row__name">{{ t('packs.fullModelName') }}</span>
            <span class="badge mono-num">
              {{ fmtMb(fullMissing ? (packSnapshot.models.full ? fullMissing.totalPackBytes : fullMissing.missingBytes) : 790_600_000) }}
            </span>
          </div>
          <p class="text-meta pack-row__desc">
            {{ t('packs.fullModelDesc') }}
          </p>
          <div class="pack-row__badges">
            <span v-if="desktopRecommended" class="badge badge--warn">
              <AlertTriangle :size="13" aria-hidden="true" />
              <span>{{ t('packs.desktopRecommended') }}</span>
            </span>
            <a
              href="./licenses/DINOv3-LICENSE.txt"
              target="_blank"
              rel="noopener noreferrer"
              class="dino-link text-meta"
            >
              <span>{{ t('packs.dinov3LicenseLink') }}</span>
              <ExternalLink :size="12" aria-hidden="true" />
            </a>
          </div>

          <div v-if="packTransfers.model_full.active || packTransfers.model_full.phase === 'paused'" class="pack-progress">
            <div class="progress-track">
              <div class="progress-fill" :style="{ width: `${transferPct('model_full')}%` }" />
            </div>
            <div class="progress-meta text-meta mono-num" role="status" aria-atomic="true">
              <span>{{ transferLabel('model_full') }}</span>
              <span>{{ transferPct('model_full') }}%</span>
            </div>
            <div v-if="confirmCancelId === 'model_full'" class="confirm-box fact-box">
              <span class="text-meta">{{ t('packs.confirmCancelTransfer') }}</span>
              <div class="pack-actions">
                <button type="button" class="btn btn--danger" @click="confirmCancelTransfer('model_full')">
                  {{ t('packs.cancel') }}
                </button>
                <button type="button" class="btn btn--subtle" @click="confirmCancelId = null">
                  {{ t('packs.keepAction') }}
                </button>
              </div>
            </div>
            <div v-else class="pack-actions">
              <button
                v-if="packTransfers.model_full.active"
                type="button"
                class="btn btn--subtle"
                @click="pausePackTransfer('model_full')"
              >
                <Pause :size="16" aria-hidden="true" />
                <span>{{ t('packs.pause') }}</span>
              </button>
              <button
                v-else
                type="button"
                class="btn btn--primary"
                :disabled="packTransfers.model_small.active"
                @click="beginDownload('model_full')"
              >
                <Play :size="16" aria-hidden="true" />
                <span>{{ t('packs.resume') }}</span>
              </button>
              <button type="button" class="btn btn--danger" @click="confirmCancelId = 'model_full'">
                <X :size="16" aria-hidden="true" />
                <span>{{ t('packs.cancel') }}</span>
              </button>
            </div>
          </div>

          <div v-else-if="confirmDeleteId === 'model_full'" class="confirm-box fact-box">
            <p class="text-meta" style="margin: 0 0 8px">
              {{ t('packs.confirmDeletePack', { name: packDisplayName('model_full') }) }}
            </p>
            <div class="pack-actions">
              <button type="button" class="btn btn--danger" :disabled="siblingBusy('model_full')" @click="confirmDeletePack('model_full')">
                {{ t('packs.delete') }}
              </button>
              <button type="button" class="btn btn--subtle" @click="confirmDeleteId = null">
                {{ t('packs.keepAction') }}
              </button>
            </div>
          </div>

          <div v-else class="pack-actions">
            <span v-if="packSnapshot.models.full" class="badge badge--ok">
              <Check :size="13" aria-hidden="true" />
              <span>{{ t('packs.ready') }}</span>
            </span>
            <span v-else-if="isQueued('model_full')" class="badge badge--warn">
              <Clock :size="13" aria-hidden="true" />
              <span>{{ t('packs.queuedOffline') }}</span>
            </span>
            <button
              v-if="isQueued('model_full')" type="button" class="btn"
              @click="confirmCancelTransfer('model_full')"
            >{{ t('packs.cancel') }}</button>
            <button
              v-else-if="!packSnapshot.models.full"
              type="button"
              class="btn btn--primary"
              :disabled="packTransfers.model_small.active"
              @click="beginDownload('model_full')"
            >
              <Download :size="16" aria-hidden="true" />
              <span>{{ packTransfers.model_full.phase === 'error' ? t('packs.retry') : t('packs.download') }}</span>
            </button>
            <button
              v-else
              type="button"
              class="btn btn--danger"
              :disabled="siblingBusy('model_full')"
              :title="siblingBusy('model_full') ? t('packs.deleteBusy') : undefined"
              :aria-describedby="siblingBusy('model_full') ? 'delete-busy-full' : undefined"
              @click="confirmDeleteId = 'model_full'"
            >
              <Trash2 :size="16" aria-hidden="true" />
              <span>{{ t('packs.delete') }}</span>
            </button>
          </div>
          <p v-if="packSnapshot.models.full && siblingBusy('model_full')" id="delete-busy-full" class="text-meta" style="margin: 0">
            {{ t('packs.deleteBusy') }}
          </p>
          <p role="alert" v-if="packTransfers.model_full.error" class="text-meta" style="color: var(--semantic-danger); margin: 0">
            {{ transferError('model_full') }}
          </p>
        </div>
      </section>

      <div
        v-for="section in mediaSections"
        :key="section.title"
        class="pack-track"
        :class="{ 'pack-track--guides': section.title === 'packs.sectionGuides' }"
      >
        <section class="card pack-section">
          <h2 class="text-section pack-section__title">{{ t(section.title) }}</h2>
          <div v-for="{ id, key, desc } in section.rows" :key="id" class="pack-row">
            <div class="pack-row__head">
              <span class="pack-row__name">{{ packDisplayName(id) }}</span>
              <span class="badge mono-num">{{ fmtMb(packSize(id), id === 'field_thumbs') }}</span>
            </div>
            <p v-if="desc" class="text-meta pack-row__desc">{{ t(desc) }}</p>
            <p v-if="packTransfers[id].error" role="alert" class="text-meta">{{ transferError(id) }}</p>
            <p v-else-if="packTransfers[id].skippedCount && !packTransfers[id].active" role="status" class="text-meta">
              {{ t('packs.partialSaved', { saved: fmtNum(packSnapshot[key].cached), total: fmtNum(packSnapshot[key].total) }) }}
            </p>
            <span v-if="packSnapshot[key].cachedBytes" class="text-meta">
              {{ t('packs.stored') }} {{ fmtMb(packSnapshot[key].cachedBytes ?? 0, id === 'field_thumbs') }}
            </span>

            <div v-if="packTransfers[id].active || packTransfers[id].phase === 'paused'" class="pack-progress">
              <div class="progress-track">
                <div class="progress-fill" :style="{ width: `${transferPct(id)}%` }" />
              </div>
              <div class="progress-meta text-meta mono-num" role="status" aria-atomic="true">
                <span>{{ packTransfers[id].doneCount ?? 0 }} / {{ packTransfers[id].totalCount ?? packSnapshot[key].total }}</span>
                <span>{{ transferLabel(id) }}</span>
                <span>{{ transferPct(id) }}%</span>
              </div>
              <span class="text-meta">{{ t('packs.cancelMedia') }}</span>
              <div class="pack-actions">
                <button
                  v-if="packTransfers[id].active"
                  type="button"
                  class="btn btn--subtle"
                  @click="pausePackTransfer(id)"
                >
                  <Pause :size="16" aria-hidden="true" />
                  <span>{{ t('packs.pause') }}</span>
                </button>
                <button v-else type="button" class="btn btn--primary" @click="beginDownload(id)">
                  <Play :size="16" aria-hidden="true" />
                  <span>{{ t('packs.resume') }}</span>
                </button>
                <button type="button" class="btn btn--danger" @click="confirmCancelTransfer(id)">
                  <X :size="16" aria-hidden="true" />
                  <span>{{ t('packs.cancel') }}</span>
                </button>
              </div>
            </div>

            <div v-else-if="isQueued(id)" class="pack-actions">
              <span class="badge badge--warn">
                <Clock :size="13" aria-hidden="true" />
                <span>{{ t('packs.queuedOffline') }}</span>
              </span>
              <button type="button" class="btn" @click="confirmCancelTransfer(id)">{{ t('packs.cancel') }}</button>
            </div>
            <div v-else-if="confirmDeleteId === id" class="confirm-box fact-box">
              <p class="text-meta" style="margin: 0 0 8px">
                {{ t('packs.confirmDeletePack', { name: packDisplayName(id) }) }}
              </p>
              <div class="pack-actions">
                <button type="button" class="btn btn--danger" @click="confirmDeletePack(id)">
                  {{ t('packs.delete') }}
                </button>
                <button type="button" class="btn btn--subtle" @click="confirmDeleteId = null">
                  {{ t('packs.keepAction') }}
                </button>
              </div>
            </div>

            <div v-else class="pack-actions">
              <span v-if="packSnapshot[key].cached >= packSnapshot[key].total" class="badge badge--ok">
                <Check :size="13" aria-hidden="true" />
                <span>{{ t('packs.ready') }}</span>
              </span>
              <button
                v-if="packSnapshot[key].cached < packSnapshot[key].total"
                type="button"
                class="btn btn--primary"
                @click="beginDownload(id)"
              >
                <Download :size="16" aria-hidden="true" />
                <span>{{ packTransfers[id].error ? t('packs.retry') : t('packs.download') }}</span>
              </button>
              <button
                v-if="packSnapshot[key].cached > 0 || packSnapshot[key].cachedBytes || (key === 'guides' && packSnapshot.guides.legacyPlates)"
                type="button"
                class="btn btn--danger"
                @click="confirmDeleteId = id"
              >
                <Trash2 :size="16" aria-hidden="true" />
                <span>{{ t('packs.delete') }}</span>
              </button>
            </div>
          </div>
        </section>

        <!-- What already works offline -->
        <dl v-if="section.title === 'packs.sectionGuides'" class="fact-box readiness-box">
          <div class="fact-box__row">
            <dt class="fact-box__label">{{ t('packs.readinessShell') }}</dt>
            <dd class="fact-box__value readiness-val">
              <CheckCircle2 v-if="packSnapshot.shellReady" :size="16" class="icon-ok" aria-hidden="true" />
              <span>{{ packSnapshot.shellReady ? t('packs.ready') : t('packs.notInstalled') }}</span>
            </dd>
          </div>
          <div class="fact-box__row">
            <dt class="fact-box__label">{{ t('packs.readinessModel') }}</dt>
            <dd class="fact-box__value readiness-val">
              <CheckCircle2
                v-if="packSnapshot.models.small || packSnapshot.models.full"
                :size="16"
                class="icon-ok"
                aria-hidden="true"
              />
              <span>{{ activeModelReadiness }}</span>
            </dd>
          </div>
          <div class="fact-box__row">
            <dt class="fact-box__label">{{ t('packs.readinessMuseum') }}</dt>
            <dd class="fact-box__value mono-num">
              {{ packSnapshot.museum.cached }} / {{ packSnapshot.museum.total }}
            </dd>
          </div>
          <div class="fact-box__row">
            <dt class="fact-box__label">{{ t('packs.readinessField') }}</dt>
            <dd class="fact-box__value mono-num">
              {{ packSnapshot.field.cached }} / {{ packSnapshot.field.total }}
            </dd>
          </div>
          <div class="fact-box__row">
            <dt class="fact-box__label">{{ t('packs.readinessGuides') }}</dt>
            <dd class="fact-box__value mono-num">
              {{ packSnapshot.guides.cached }} / {{ packSnapshot.guides.total }}
            </dd>
          </div>
        </dl>
      </div>
    </div>

    <!-- SERVER ENDPOINT SETTINGS CARD -->
    <section class="card endpoint-card">
      <div class="endpoint-card__head">
        <div class="endpoint-card__lead">
          <Server :size="20" :stroke-width="2" aria-hidden="true" />
          <div>
            <h2 class="text-section">{{ t('packs.sectionServer') }}</h2>
            <p class="text-meta" style="margin: 2px 0 0">
              {{ t('packs.endpointActive') }}:
              <strong class="mono-num">{{ activeServerHost }}</strong>
            </p>
          </div>
        </div>
        <button
          type="button"
          class="btn btn--subtle"
          :aria-expanded="editingEndpoint"
          @click="editingEndpoint = !editingEndpoint; syncEndpointInputs()"
        >
          {{ editingEndpoint ? t('install.close') : t('packs.endpointEdit') }}
        </button>
      </div>

      <form v-if="editingEndpoint" class="endpoint-form" @submit.prevent="saveEndpoints">
        <div class="endpoint-inputs">
          <label class="endpoint-field">
            <span class="text-meta">{{ t('packs.endpointPrimaryLabel') }}</span>
            <input
              v-model="primaryUrlInput"
              type="url"
              required
              class="endpoint-input"
              placeholder="https://ithomiini-ikiam.com/api/public/ai-id"
            />
          </label>
          <label class="endpoint-field">
            <span class="text-meta">{{ t('packs.endpointFallbackLabel') }}</span>
            <input
              v-model="fallbackUrlInput"
              type="url"
              class="endpoint-input"
              placeholder="https://fr4nzzch-butterfly-id.hf.space"
            />
          </label>
        </div>

        <p v-if="endpointError" class="text-meta" style="color: var(--semantic-danger); margin: 0" role="alert">
          {{ endpointError }}
        </p>
        <p v-if="endpointTestMsg" class="text-meta" style="color: var(--ink-primary); margin: 0" role="status">
          {{ endpointTestMsg }}
        </p>

        <div class="endpoint-actions">
          <button type="submit" class="btn btn--primary">{{ t('packs.endpointSave') }}</button>
          <button
            type="button"
            class="btn"
            :disabled="endpointTesting || !isOnline"
            @click="testEndpointConnection"
          >
            {{ endpointTesting ? t('packs.testingConnection') : t('packs.endpointTest') }}
          </button>
          <button type="button" class="btn btn--subtle" @click="restoreEndpoints">
            {{ t('packs.endpointRestore') }}
          </button>
        </div>
      </form>
    </section>
  </div>
</template>

<style scoped>
.packs-view {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.packs-title {
  font-size: var(--text-section);
}

@media (min-width: 1000px) {
  .packs-title {
    font-size: var(--text-title);
  }
}

.storage-card {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-4);
  padding: var(--space-3) var(--space-4);
}

.storage-card > .install-bar,
.storage-card > [role='alert'] {
  flex-basis: 100%;
}

.storage-card__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.storage-card__lead {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.storage-meter {
  flex: 1 1 200px;
  height: 12px;
  border-radius: var(--radius-tag);
  border: 1px solid var(--border-control);
  background-color: var(--bg-recessed);
  overflow: hidden;
}

.storage-meter__fill {
  height: 100%;
  background-color: var(--accent-primary);
}

.storage-figures {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-4);
}

.readiness-box {
  padding: var(--space-3);
}

.readiness-val {
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.icon-ok {
  color: var(--semantic-ok);
  flex-shrink: 0;
}

.packs-columns {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--space-4);
  align-items: start;
}

.packs-columns > *,
.pack-track > * {
  min-inline-size: 0;
}

.pack-track {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.pack-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.pack-section__title {
  padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.active-model-switch {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.active-model-radios {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}

.seg-radio {
  font-size: var(--text-meta);
  padding: 6px 8px;
}

.pack-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-bottom: var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
}

.pack-row:last-child {
  padding-bottom: 0;
  border-bottom: 0;
}

.pack-row__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.pack-row__name {
  font-size: var(--text-body);
  font-weight: 700;
  color: var(--ink-primary);
}

.pack-row__desc {
  margin: 0;
}

.pack-row__badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.dino-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--semantic-guide);
  text-decoration: underline;
  min-height: var(--touch-target);
  padding: 6px 4px;
}

.pack-progress {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.progress-track {
  height: 8px;
  border-radius: var(--radius-tag);
  background-color: var(--bg-recessed);
  border: 1px solid var(--border-subtle);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background-color: var(--accent-primary);
}

.progress-meta {
  flex-wrap: wrap;
  gap: 4px;
  display: flex;
  justify-content: space-between;
}

.pack-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.confirm-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.endpoint-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.endpoint-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.endpoint-card__lead {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.endpoint-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-top: var(--space-2);
  border-top: 1px solid var(--border-subtle);
}

.endpoint-inputs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-3);
}

.endpoint-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.endpoint-input {
  min-height: var(--touch-target);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font-family: var(--font-mono);
  font-size: var(--text-meta);
}

.endpoint-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

@media (max-width: 999px) {
  .packs-columns {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .pack-track--guides {
    grid-column: 1 / -1;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-4);
    align-items: start;
  }
}

/* Phone order: storage, readiness, models, thumbnails, guides, server */
@media (max-width: 767px) {
  .packs-columns,
  .endpoint-inputs {
    grid-template-columns: minmax(0, 1fr);
  }

  .pack-track--guides {
    display: contents;
  }

  .readiness-box {
    order: -1;
  }
}
</style>
