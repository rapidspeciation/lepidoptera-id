<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Crop,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Info,
  Maximize2,
  X,
  ZoomIn,
  ZoomOut,
  ImageOff,
} from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import {
  isOnline,
  navigateTo,
  openLightbox,
  refClient,
  type LightboxItem,
} from '../../lib/appState'
import { countryName } from '../../lib/geo/countries'
import type { CropScope, IdentifyResult, LocationFilter } from '../../lib/inference/types'
import { cropLayout, placeMarks, type Size } from '../../lib/media/cropGeometry'
import {
  creditWithoutLicense,
  licenseInfo,
  type ExternalGuideLink,
  type ReferencePhoto,
  type ReferenceResult,
} from '../../lib/media/refPhotos'
import { genusMembers, rankOf } from '../../lib/taxonomy/taxonTree'
import { useDialogLayer } from '../../lib/ui/focusTrap'

const props = defineProps<{
  photoUrl: string
  photoFilename: string
  result: IdentifyResult
  selectedTaxon: string
  scope: CropScope
  location: LocationFilter
  loadingScope?: boolean
  /** The result is an egg, caterpillar or pupa, while every reference photo shows an adult. */
  adultReference?: boolean
}>()

const emit = defineEmits<{
  (e: 'change-scope', scope: CropScope): void
  (e: 'select-taxon', taxon: string): void
}>()

const { locale, t } = useI18n()

const referenceLabel = computed(() =>
  props.adultReference ? t('compare.adultReference') : t('compare.referencePhoto'),
)
/** With no wing boxes the model used the whole photo, so never offer or show "All wings". */
const shownScope = computed<CropScope>(() => (props.result.boxes.length ? props.scope : 'whole'))

// Responsive width & sticky guard
const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1366)
const viewportHeight = ref(typeof window !== 'undefined' ? window.innerHeight : 768)
const isPhone = computed(() => viewportWidth.value < 768)
const isTinyPhone = computed(() => viewportWidth.value < 360)
const singlePaneOverride = ref<boolean | null>(null)
const singlePaneMode = computed(() =>
  singlePaneOverride.value !== null ? singlePaneOverride.value : isTinyPhone.value,
)
const activeSinglePane = ref<'user' | 'ref'>('user')

/** On short phones the credit moves into a 44px button, so the first candidate stays above the bottom bar. */
const compactCredit = computed(() => isPhone.value && viewportHeight.value <= 700)

const allowPhoneSticky = computed(() => viewportHeight.value >= 580)

// User photo framing & wing boxes
const userFrameRef = ref<HTMLElement | null>(null)
const userFrameSize = ref<Size>({ w: 400, h: 218 })
const userNatSize = ref<Size>({ w: 0, h: 0 })
const zoomToWings = ref(false)
const showOverlays = ref(true)

const activeNormBox = computed(() => {
  if (props.scope === 'whole') return null
  if (typeof props.scope === 'number') {
    return props.result.boxes[props.scope]?.box ?? props.result.wingBox
  }
  return props.result.wingBox
})

const userLayout = computed(() =>
  cropLayout({
    box: activeNormBox.value,
    nat: userNatSize.value,
    frame: userFrameSize.value,
    fit: 'contain',
    zoomed: zoomToWings.value,
    hasViewBox: false,
  }),
)

const placedWingMarks = computed(() => {
  if (!showOverlays.value || !props.result.boxes.length || !userLayout.value.rect) return []
  const inputs = props.result.boxes.map((b, idx) => ({
    index: idx,
    box: b.box,
    badge: true,
    selected: props.scope === idx || (props.scope === 'union' && props.result.boxes.length === 1),
  }))
  return placeMarks(inputs, userLayout.value.rect, userFrameSize.value).filter(
    (m): m is NonNullable<typeof m> => m !== null,
  )
})

const scopeOptions = computed<{ value: CropScope; label: string }[]>(() => {
  const opts: { value: CropScope; label: string }[] = []
  if (props.result.boxes.length > 0) {
    opts.push({ value: 'union', label: t('compare.scopeAllWings') })
    if (props.result.boxes.length > 1) {
      for (let i = 0; i < props.result.boxes.length; i++) {
        opts.push({ value: i, label: t('compare.scopeWingN', { n: i + 1 }) })
      }
    }
  }
  opts.push({ value: 'whole', label: t('compare.scopeWholePhoto') })
  return opts
})

const currentScopeLabel = computed(() => {
  const scope = shownScope.value
  if (scope === 'whole') return t('compare.scopeWholePhoto')
  if (typeof scope === 'number') return t('compare.scopeWingN', { n: scope + 1 })
  return t('compare.scopeAllWings')
})

// Phone 44px selector sheets (scope & source)
const scopeSheetOpen = ref(false)
const sourceSheetOpen = ref(false)
const creditSheetOpen = ref(false)
const scopeSheetRef = ref<HTMLElement | null>(null)
const scopeCloseRef = ref<HTMLButtonElement | null>(null)
const sourceSheetRef = ref<HTMLElement | null>(null)
const sourceCloseRef = ref<HTMLButtonElement | null>(null)
const creditSheetRef = ref<HTMLElement | null>(null)
const creditCloseRef = ref<HTMLButtonElement | null>(null)

const { onKeydown: onScopeSheetKey } = useDialogLayer(
  scopeSheetOpen,
  () => (scopeSheetOpen.value = false),
  scopeSheetRef,
  scopeCloseRef,
)
const { onKeydown: onSourceSheetKey } = useDialogLayer(
  sourceSheetOpen,
  () => (sourceSheetOpen.value = false),
  sourceSheetRef,
  sourceCloseRef,
)

const { onKeydown: onCreditSheetKey } = useDialogLayer(
  creditSheetOpen,
  () => (creditSheetOpen.value = false),
  creditSheetRef,
  creditCloseRef,
)

// Reference photo loading
const refSource = ref<'field' | 'museum'>('field')
const showAllPlaces = ref(false)
const refLoading = ref(false)
const refLoadFailed = ref(false)
const refData = ref<ReferenceResult>({
  photos: [],
  source: 'none',
  level: 'none',
  countryFilter: null,
  placeFallback: false,
  preferredSubspecies: null,
})
const genusGroups = ref<{ taxon: string; photos: ReferencePhoto[] }[]>([])
const refIndex = ref(0)
const extLinks = ref<ExternalGuideLink[]>([])

const isGenusSelection = computed(() => rankOf(props.selectedTaxon) === 'genus')

const countryIsoForRef = computed<string | null>(() => {
  const loc = props.location
  if (!loc) return null
  if (loc.mode === 'country') return loc.iso
  if (loc.mode === 'region') return 'EC'
  if (loc.mode === 'coords') return loc.iso ?? null
  return null
})

const preferredSubspecies = computed<string | null>(() => {
  const hint = props.result.subspeciesHint
  if (!hint) return null
  if (props.selectedTaxon && hint.name.startsWith(`${props.selectedTaxon} `)) return hint.name
  return null
})

let refReqSeq = 0

async function loadReferences() {
  const seq = ++refReqSeq
  const taxon = props.selectedTaxon
  if (!taxon) {
    refData.value = {
      photos: [],
      source: 'none',
      level: 'none',
      countryFilter: null,
      placeFallback: false,
      preferredSubspecies: null,
    }
    genusGroups.value = []
    extLinks.value = []
    return
  }

  refLoading.value = true
  refLoadFailed.value = false
  try {
    const linksPromise = refClient.externalLinksFor(taxon).catch(() => [])
    if (rankOf(taxon) === 'genus') {
      const topSps = genusMembers(props.result, taxon, 3)
      const groups = await refClient.genusGroupReferences(topSps, refSource.value, {
        countryIso: countryIsoForRef.value,
        showAllPlaces: showAllPlaces.value,
        online: isOnline.value,
      })
      if (seq !== refReqSeq) return
      genusGroups.value = groups
      const flat = groups.flatMap((g) => g.photos)
      refData.value = {
        photos: flat,
        source: flat[0]?.source ?? 'none',
        level: 'species',
        countryFilter: showAllPlaces.value ? null : countryIsoForRef.value,
        placeFallback: false,
        preferredSubspecies: null,
      }
      refIndex.value = 0
    } else {
      genusGroups.value = []
      const res =
        refSource.value === 'museum'
          ? await refClient.museumReferences(taxon, {
              max: 8,
              preferredSubspecies: preferredSubspecies.value,
              online: isOnline.value,
            })
          : await refClient.fieldReferences(taxon, {
              max: 8,
              countryIso: countryIsoForRef.value,
              showAllPlaces: showAllPlaces.value,
              preferredSubspecies: preferredSubspecies.value,
              online: isOnline.value,
              locale: locale.value,
            })
      if (seq !== refReqSeq) return
      refData.value = res
      refIndex.value = 0
    }
    const links = await linksPromise
    if (seq === refReqSeq) extLinks.value = links
  } finally {
    if (seq === refReqSeq) refLoading.value = false
  }
}

watch(
  [() => props.selectedTaxon, refSource, countryIsoForRef, showAllPlaces, isOnline, locale],
  () => {
    void loadReferences()
  },
  { immediate: true },
)

watch(
  () => props.photoUrl,
  () => {
    zoomToWings.value = false
  },
)

const currentRef = computed<ReferencePhoto | null>(
  () => refData.value.photos[refIndex.value] ?? null,
)

/** Drop a photo that cannot load and show another (saved ones first); with none left, the empty state shows. */
function onRefError(photo: ReferencePhoto) {
  const photos = refData.value.photos.filter((p) => p.id !== photo.id)
  refLoadFailed.value = true
  refData.value = { ...refData.value, photos }
  refIndex.value = Math.max(0, photos.findIndex((p) => p.cachedOffline))
}
function onGenusRefError(taxon: string) {
  genusGroups.value = genusGroups.value.map((g) => (g.taxon === taxon ? { ...g, photos: g.photos.slice(1) } : g))
}

function prevRef() {
  const n = refData.value.photos.length
  if (n <= 1) return
  refIndex.value = (refIndex.value - 1 + n) % n
}

function nextRef() {
  const n = refData.value.photos.length
  if (n <= 1) return
  refIndex.value = (refIndex.value + 1) % n
}

function viewLabelLocalized(photo: ReferencePhoto): string {
  if (!photo.viewLabel) return ''
  const v = photo.viewLabel.toLowerCase()
  if (v === 'dorsal') return t('compare.viewDorsal')
  if (v === 'ventral') return t('compare.viewVentral')
  if (v.includes('museum')) return t('compare.viewMuseum')
  return photo.viewLabel
}

const creditText = computed(() =>
  currentRef.value ? creditWithoutLicense(currentRef.value, t('compare.museumCredit')) : '',
)
const refLicense = computed(() => (currentRef.value ? licenseInfo(currentRef.value) : null))

function buildLightboxList(): LightboxItem[] {
  const list: LightboxItem[] = [
    {
      id: 'user-photo',
      url: props.photoUrl,
      alt: t('compare.userCaption'),
      title: t('compare.userCaption'),
      subtitle: props.photoFilename,
      credit: t('compare.userCaption'),
      isUserPhoto: true,
    },
  ]
  for (const ph of refData.value.photos) {
    list.push({
      id: ph.id,
      url: ph.url,
      alt: ph.taxon,
      title: ph.taxon,
      italicTitle: true,
      subtitle: [viewLabelLocalized(ph), ph.place].filter(Boolean).join(' · '),
      credit: ph.source === 'museum_wings' ? t('compare.museumCredit') : ph.credit,
      license: ph.license ?? null,
      licenseUrl: ph.licenseUrl ?? null,
      sourceUrl: ph.sourceUrl ?? null,
      isMuseum: ph.source === 'museum_wings',
    })
  }
  return list
}

function openUserLightbox() {
  openLightbox(buildLightboxList(), 0)
}

function openRefLightbox(photoIndex = refIndex.value) {
  const list = buildLightboxList()
  openLightbox(list, Math.min(list.length - 1, photoIndex + 1))
}

function onUserImgLoad(e: Event) {
  const img = e.target as HTMLImageElement
  userNatSize.value = { w: img.naturalWidth, h: img.naturalHeight }
}

function selectScope(sc: CropScope) {
  scopeSheetOpen.value = false
  emit('change-scope', sc)
}

function selectSource(src: 'field' | 'museum') {
  sourceSheetOpen.value = false
  refSource.value = src
}

let ro: ResizeObserver | null = null
const onResize = () => {
  viewportWidth.value = window.innerWidth
  viewportHeight.value = window.innerHeight
}

onMounted(() => {
  window.addEventListener('resize', onResize)
  if (typeof ResizeObserver !== 'undefined' && userFrameRef.value) {
    ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        userFrameSize.value = {
          w: Math.max(1, Math.round(entry.contentRect.width)),
          h: Math.max(1, Math.round(entry.contentRect.height)),
        }
      }
    })
    ro.observe(userFrameRef.value)
  }
})

onUnmounted(() => {
  window.removeEventListener('resize', onResize)
  ro?.disconnect()
})
</script>

<template>
  <section
    class="compare-stage"
    :class="{ 'compare-stage--phone-sticky': isPhone && allowPhoneSticky }"
    :aria-label="`${t('compare.userPhoto')} · ${t('compare.referencePhoto')}`"
  >
    <!-- Single-photo toggle bar on narrow/phone screens when in full-width mode -->
    <div v-if="isPhone && singlePaneMode" class="compare-mode-bar">
      <div class="seg-pair" role="tablist">
        <button
          type="button"
          role="tab"
          :aria-selected="activeSinglePane === 'user'"
          class="btn mode-tab"
          :class="{ 'is-chosen': activeSinglePane === 'user' }"
          @click="activeSinglePane = 'user'"
        >
          {{ t('compare.userPhoto') }}
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="activeSinglePane === 'ref'"
          class="btn mode-tab"
          :class="{ 'is-chosen': activeSinglePane === 'ref' }"
          @click="activeSinglePane = 'ref'"
        >
          {{ referenceLabel }}
        </button>
      </div>
      <button
        type="button"
        class="btn btn--subtle mode-switch-btn"
        :aria-label="t('compare.splitMode')"
        @click="singlePaneOverride = false"
      >
        <Columns2 :size="16" :stroke-width="2" aria-hidden="true" />
        <span>{{ t('compare.splitMode') }}</span>
      </button>
    </div>

    <div class="compare-grid" :class="{ 'compare-grid--single': singlePaneMode }">
      <!-- USER PHOTO PANE -->
      <article
        v-show="!singlePaneMode || activeSinglePane === 'user'"
        class="compare-pane card"
      >
        <header class="pane-head">
          <div class="pane-head__title">
            <span class="pane-label">{{ t('compare.userPhoto') }}</span>
            <span v-if="result.attnRecrop" class="attn-icon" :title="t('results.attentionRecropTip')">
              <Crop :size="16" :stroke-width="2" aria-hidden="true" />
            </span>
          </div>
          <div class="pane-head__tools">
            <button
              v-if="userLayout.zoomable && (!isPhone || singlePaneMode)"
              type="button"
              class="icon-btn pane-tool"
              :aria-pressed="zoomToWings"
              :aria-label="zoomToWings ? t('compare.showWhole') : t('compare.zoomToWings')"
              :title="zoomToWings ? t('compare.showWhole') : t('compare.zoomToWings')"
              @click="zoomToWings = !zoomToWings"
            >
              <ZoomOut v-if="zoomToWings" :size="18" :stroke-width="2" aria-hidden="true" />
              <ZoomIn v-else :size="18" :stroke-width="2" aria-hidden="true" />
            </button>
            <button
              v-if="result.boxes.length > 0 && (!isPhone || singlePaneMode)"
              type="button"
              class="icon-btn pane-tool"
              :aria-pressed="!showOverlays"
              :aria-label="showOverlays ? t('compare.hideOverlays') : t('compare.showOverlays')"
              :title="showOverlays ? t('compare.hideOverlays') : t('compare.showOverlays')"
              @click="showOverlays = !showOverlays"
            >
              <EyeOff v-if="showOverlays" :size="18" :stroke-width="2" aria-hidden="true" />
              <Eye v-else :size="18" :stroke-width="2" aria-hidden="true" />
            </button>
            <button
              type="button"
              class="icon-btn pane-tool"
              :aria-label="t('compare.openLightbox')"
              :title="t('compare.openLightbox')"
              @click="openUserLightbox"
            >
              <Maximize2 :size="18" :stroke-width="2" aria-hidden="true" />
            </button>
          </div>
        </header>

        <div
          ref="userFrameRef"
          class="photo-frame"
          :class="{ 'is-loading': loadingScope }"
          role="button"
          tabindex="0"
          :aria-label="`${t('compare.openLightbox')}: ${t('compare.userPhoto')}`"
          @click="openUserLightbox"
          @keydown.enter.prevent="openUserLightbox"
          @keydown.space.prevent="openUserLightbox"
        >
          <img
            :src="photoUrl"
            :alt="t('compare.userCaption')"
            class="photo-img"
            :class="userLayout.imgClass"
            :style="userLayout.imgStyle ?? undefined"
            @load="onUserImgLoad"
          />

          <!-- Numbered two-tone wing outlines with 44x44px hit targets -->
          <template v-if="showOverlays">
            <div
              v-for="m in placedWingMarks"
              :key="m.index"
              class="wing-box-outline"
              :class="{ 'is-selected': m.selected }"
              :style="{
                left: `${m.rect.left}px`,
                top: `${m.rect.top}px`,
                width: `${m.rect.width}px`,
                height: `${m.rect.height}px`,
              }"
            />
            <button
              v-for="m in placedWingMarks"
              :key="`b-${m.index}`"
              type="button"
              class="wing-badge-hit"
              :class="{ 'is-selected': m.selected }"
              :style="
                m.badgeAt
                  ? { left: `${m.badgeAt.x - 10}px`, top: `${m.badgeAt.y - 10}px` }
                  : { display: 'none' }
              "
              :aria-label="t('compare.scopeWingN', { n: m.index + 1 })"
              :aria-pressed="shownScope === m.index"
              @click.stop="selectScope(m.index)"
            >
              <span class="wing-badge-pill">
                <Check v-if="m.selected" :size="12" :stroke-width="3" aria-hidden="true" />
                <span>{{ m.index + 1 }}</span>
              </span>
            </button>
          </template>
        </div>

        <!-- Bottom scope controls -->
        <footer class="pane-foot">
          <!-- Phone (<768px): single 44px labeled selector button opening 44px radio sheet -->
          <button
            v-if="isPhone"
            type="button"
            class="btn btn--subtle phone-select-btn"
            :aria-label="`${t('compare.scopeLabel')}: ${currentScopeLabel}`"
            @click="scopeSheetOpen = true"
          >
            <span class="phone-select-btn__text">{{ currentScopeLabel }}</span>
            <ChevronDown :size="16" :stroke-width="2" aria-hidden="true" />
          </button>

          <!-- Desktop (>=768px): segmented scope pills -->
          <div v-else class="scope-pills" role="radiogroup" :aria-label="t('compare.scopeLabel')">
            <button
              v-for="opt in scopeOptions"
              :key="String(opt.value)"
              type="button"
              role="radio"
              :aria-checked="shownScope === opt.value"
              class="scope-pill"
              :class="{ 'is-active': shownScope === opt.value }"
              @click="selectScope(opt.value)"
            >
              {{ opt.label }}
            </button>
          </div>
        </footer>
      </article>

      <!-- REFERENCE PHOTO PANE -->
      <article
        v-show="!singlePaneMode || activeSinglePane === 'ref'"
        class="compare-pane card"
      >
        <header class="pane-head">
          <div class="pane-head__title">
            <span class="pane-label taxon-italic" :title="selectedTaxon">{{ selectedTaxon }}</span>
          </div>
          <div class="pane-head__tools">
            <button
              v-if="!isPhone"
              type="button"
              class="icon-btn pane-tool"
              :disabled="refData.photos.length <= 1"
              :aria-label="t('compare.previousPhoto')"
              :title="t('compare.previousPhoto')"
              @click="prevRef"
            >
              <ChevronLeft :size="18" :stroke-width="2" aria-hidden="true" />
            </button>
            <button
              v-if="!isPhone || refData.photos.length > 1"
              type="button"
              class="icon-btn pane-tool"
              :disabled="refData.photos.length <= 1"
              :aria-label="t('compare.nextPhoto')"
              :title="t('compare.nextPhoto')"
              @click="nextRef"
            >
              <ChevronRight :size="18" :stroke-width="2" aria-hidden="true" />
            </button>
            <!-- The photo itself opens the viewer, so on short phones this slot holds the credit -->
            <button
              v-if="currentRef && compactCredit"
              type="button"
              class="icon-btn pane-tool"
              aria-haspopup="dialog"
              :aria-expanded="creditSheetOpen"
              :aria-label="t('compare.photoCredit')"
              :title="t('compare.photoCredit')"
              @click="creditSheetOpen = true"
            >
              <Info :size="18" :stroke-width="2" aria-hidden="true" />
            </button>
            <button
              v-else-if="currentRef"
              type="button"
              class="icon-btn pane-tool"
              :aria-label="t('compare.openLightbox')"
              :title="t('compare.openLightbox')"
              @click="openRefLightbox()"
            >
              <Maximize2 :size="18" :stroke-width="2" aria-hidden="true" />
            </button>
          </div>
        </header>

        <!-- Grouped genus comparison (3 top species) OR single reference viewer -->
        <div v-if="isGenusSelection && genusGroups.length > 0 && refData.photos.length > 0" class="genus-grid">
          <button
            v-for="(grp, gi) in genusGroups"
            :key="grp.taxon"
            type="button"
            class="genus-cell action-tile"
            @click="emit('select-taxon', grp.taxon)"
          >
            <img
              v-if="grp.photos[0]"
              :src="grp.photos[0].thumb"
              :alt="grp.taxon"
              class="genus-cell__img action-tile__img"
              loading="lazy"
              @error="onGenusRefError(grp.taxon)"
            />
            <span v-else class="genus-cell__img genus-cell__img--empty">
              <ImageOff :size="20" :stroke-width="2" aria-hidden="true" />
            </span>
            <span class="genus-cell__name taxon-italic">{{ grp.taxon }}</span>
          </button>
        </div>

        <div
          v-else-if="currentRef"
          class="photo-frame"
          role="button"
          tabindex="0"
          :aria-label="`${t('compare.openLightbox')}: ${currentRef.taxon}`"
          @click="openRefLightbox()"
          @keydown.enter.prevent="openRefLightbox()"
          @keydown.space.prevent="openRefLightbox()"
        >
          <img
            :src="currentRef.url"
            :alt="currentRef.taxon"
            class="photo-img fit-contain"
            @error="onRefError(currentRef)"
          />
          <span v-if="adultReference || viewLabelLocalized(currentRef)" class="ref-view-tag">
            {{ [adultReference ? t('compare.adultReference') : '', viewLabelLocalized(currentRef)].filter(Boolean).join(' · ') }}
          </span>
          <span v-if="refData.photos.length > 1" class="ref-counter mono-num">
            {{ t('compare.photoOfTotal', { current: refIndex + 1, total: refData.photos.length }) }}
          </span>
        </div>

        <div v-else class="photo-frame photo-frame--empty">
          <p v-if="refLoading" class="text-meta">{{ t('compare.loadingRef') }}</p>
          <template v-else>
            <ImageOff v-if="refLoadFailed" :size="22" :stroke-width="2" class="ref-off-icon" aria-hidden="true" />
            <p class="text-meta" style="margin: 0 0 8px; text-align: center">
              {{ refLoadFailed ? t('compare.refUnavailable') : t('compare.noOfflineRef') }}
            </p>
            <div class="empty-ref-actions">
              <button
                type="button"
                class="btn btn--subtle"
                @click="refSource = refSource === 'field' ? 'museum' : 'field'"
              >
                {{
                  t('compare.tryOtherSource', {
                    source: refSource === 'field' ? t('compare.sourceMuseum') : t('compare.sourceField'),
                  })
                }}
              </button>
              <button
                type="button"
                class="btn btn--subtle"
                @click="navigateTo('packs')"
              >
                <Download :size="16" :stroke-width="2" aria-hidden="true" />
                <span>{{ t('compare.downloadThumbsAction') }}</span>
              </button>
            </div>
          </template>
        </div>

        <!-- Bottom source controls + country filter -->
        <footer class="pane-foot pane-foot--ref">
          <button
            v-if="isPhone"
            type="button"
            class="btn btn--subtle phone-select-btn"
            :aria-label="`${t('compare.referencePhoto')}: ${refSource === 'field' ? t('compare.sourceField') : t('compare.sourceMuseum')}`"
            @click="sourceSheetOpen = true"
          >
            <span class="phone-select-btn__text">
              {{ refSource === 'field' ? t('compare.sourceField') : t('compare.sourceMuseum') }}
            </span>
            <ChevronDown :size="16" :stroke-width="2" aria-hidden="true" />
          </button>

          <div v-else class="scope-pills" role="tablist" :aria-label="referenceLabel">
            <button
              type="button"
              role="tab"
              :aria-selected="refSource === 'field'"
              class="scope-pill"
              :class="{ 'is-active': refSource === 'field' }"
              @click="refSource = 'field'"
            >
              {{ t('compare.sourceField') }}
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="refSource === 'museum'"
              class="scope-pill"
              :class="{ 'is-active': refSource === 'museum' }"
              @click="refSource = 'museum'"
            >
              {{ t('compare.sourceMuseum') }}
            </button>
          </div>

          <button
            v-if="refSource === 'field' && countryIsoForRef && !showAllPlaces"
            type="button"
            class="btn btn--subtle places-btn"
            @click="showAllPlaces = true"
          >
            {{ t('compare.showAllPlaces') }}
          </button>
          <button
            v-else-if="refSource === 'field' && countryIsoForRef && showAllPlaces"
            type="button"
            class="btn btn--subtle places-btn"
            @click="showAllPlaces = false"
          >
            {{ countryName(countryIsoForRef, locale) }}
          </button>
        </footer>
      </article>
    </div>

    <!-- Compact credit & external guides strip under comparison -->
    <div v-if="isPhone ? currentRef && !compactCredit : currentRef || extLinks.length" class="compare-meta">
      <!-- Phone attribution wraps so the license and source are always readable -->
      <div v-if="isPhone && currentRef" class="mobile-credit-line text-meta">
        <span>{{ creditText }}</span>
        <template v-if="refLicense">
          ·
          <a v-if="refLicense.url" :href="refLicense.url" target="_blank" rel="noopener noreferrer">{{ refLicense.label ?? t('lightbox.licenseLink') }}</a>
          <span v-else>{{ refLicense.label }}</span>
        </template>
        <template v-if="currentRef.sourceUrl">
          ·
          <a :href="currentRef.sourceUrl" target="_blank" rel="noopener noreferrer">{{ t('compare.source') }}</a>
        </template>
      </div>

      <template v-else-if="!isPhone">
        <div v-if="currentRef" class="compare-credit text-meta">
          <span>{{ creditText }}</span>
          <template v-if="refLicense">
            <span> · </span>
            <a
              v-if="refLicense.url"
              :href="refLicense.url"
              target="_blank"
              rel="noopener noreferrer"
              class="meta-link"
            >
              {{ refLicense.label ?? t('lightbox.licenseLink') }}
            </a>
            <span v-else>{{ refLicense.label }}</span>
          </template>
          <template v-if="currentRef.sourceUrl">
            <span> · </span>
            <a
              :href="currentRef.sourceUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="meta-link"
            >
              {{ t('lightbox.sourceLink') }}
            </a>
          </template>
          <span v-if="refData.placeFallback && countryIsoForRef">
            · {{ t('compare.placeFallback', { country: countryName(countryIsoForRef, locale) }) }}
          </span>
        </div>

        <div v-if="extLinks.length" class="ext-links">
          <a
            v-for="lnk in extLinks"
            :key="lnk.site"
            :href="lnk.url"
            target="_blank"
            rel="noopener noreferrer"
            class="ext-link"
          >
            <span>{{ lnk.label }}</span>
            <ExternalLink :size="13" :stroke-width="2" aria-hidden="true" />
          </a>
        </div>
      </template>
    </div>

    <!-- Phone Scope Sheet (44px full-size radio choices) -->
    <Teleport to="body">
      <div
        v-if="scopeSheetOpen"
        class="sheet-backdrop"
        @click.self="scopeSheetOpen = false"
        @keydown="onScopeSheetKey"
      >
        <div
          ref="scopeSheetRef"
          class="choice-sheet card"
          role="dialog"
          aria-modal="true"
          :aria-label="t('compare.scopeLabel')"
        >
          <div class="choice-sheet__head">
            <h3 class="text-section">{{ t('compare.scopeLabel') }}</h3>
            <button
              ref="scopeCloseRef"
              type="button"
              class="icon-btn"
              :aria-label="t('install.close')"
              @click="scopeSheetOpen = false"
            >
              <X :size="20" :stroke-width="2" aria-hidden="true" />
            </button>
          </div>
          <div class="choice-list" role="radiogroup" :aria-label="t('compare.scopeLabel')">
            <button
              v-for="opt in scopeOptions"
              :key="String(opt.value)"
              type="button"
              role="radio"
              :aria-checked="shownScope === opt.value"
              class="btn choice-row"
              :class="{ 'is-chosen': shownScope === opt.value }"
              @click="selectScope(opt.value)"
            >
              <span>{{ opt.label }}</span>
              <Check v-if="shownScope === opt.value" :size="18" :stroke-width="2.5" aria-hidden="true" />
            </button>
          </div>
          <button
            v-if="result.boxes.length > 0"
            type="button"
            class="btn btn--subtle choice-row"
            @click="showOverlays = !showOverlays; scopeSheetOpen = false"
          >
            <span>{{ showOverlays ? t('compare.hideOverlays') : t('compare.showOverlays') }}</span>
            <EyeOff v-if="showOverlays" :size="18" :stroke-width="2" aria-hidden="true" />
            <Eye v-else :size="18" :stroke-width="2" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="btn btn--subtle choice-row"
            @click="singlePaneOverride = !singlePaneMode; scopeSheetOpen = false"
          >
            <span>{{ singlePaneMode ? t('compare.splitMode') : t('compare.singlePhotoView') }}</span>
            <Columns2 :size="18" :stroke-width="2" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div
        v-if="sourceSheetOpen"
        class="sheet-backdrop"
        @click.self="sourceSheetOpen = false"
        @keydown="onSourceSheetKey"
      >
        <div
          ref="sourceSheetRef"
          class="choice-sheet card"
          role="dialog"
          aria-modal="true"
          :aria-label="referenceLabel"
        >
          <div class="choice-sheet__head">
            <h3 class="text-section">{{ referenceLabel }}</h3>
            <button
              ref="sourceCloseRef"
              type="button"
              class="icon-btn"
              :aria-label="t('install.close')"
              @click="sourceSheetOpen = false"
            >
              <X :size="20" :stroke-width="2" aria-hidden="true" />
            </button>
          </div>
          <div class="choice-list" role="radiogroup" :aria-label="referenceLabel">
            <button
              type="button"
              role="radio"
              :aria-checked="refSource === 'field'"
              class="btn choice-row"
              :class="{ 'is-chosen': refSource === 'field' }"
              @click="selectSource('field')"
            >
              <span>{{ t('compare.sourceField') }}</span>
              <Check v-if="refSource === 'field'" :size="18" :stroke-width="2.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              role="radio"
              :aria-checked="refSource === 'museum'"
              class="btn choice-row"
              :class="{ 'is-chosen': refSource === 'museum' }"
              @click="selectSource('museum')"
            >
              <span>{{ t('compare.sourceMuseum') }}</span>
              <Check v-if="refSource === 'museum'" :size="18" :stroke-width="2.5" aria-hidden="true" />
            </button>
          </div>
          <div v-if="currentRef?.sourceUrl || refLicense?.url || extLinks.length" class="mobile-meta-drawer">
            <a
              v-if="refLicense?.url"
              :href="refLicense.url"
              target="_blank"
              rel="noopener noreferrer"
              class="btn btn--subtle mobile-meta-link"
            >
              {{ refLicense.label ?? t('lightbox.licenseLink') }}
            </a>
            <a
              v-if="currentRef?.sourceUrl"
              :href="currentRef.sourceUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="btn btn--subtle mobile-meta-link"
            >
              {{ t('lightbox.sourceLink') }}
            </a>
            <a
              v-for="lnk in extLinks"
              :key="lnk.site"
              :href="lnk.url"
              target="_blank"
              rel="noopener noreferrer"
              class="btn btn--subtle mobile-meta-link"
            >
              <span>{{ lnk.label }}</span>
              <ExternalLink :size="14" :stroke-width="2" aria-hidden="true" />
            </a>
          </div>
        </div>
      </div>

      <!-- Photo credit (short phones) -->
      <div
        v-if="creditSheetOpen && currentRef"
        class="sheet-backdrop"
        @click.self="creditSheetOpen = false"
        @keydown="onCreditSheetKey"
      >
        <div
          ref="creditSheetRef"
          class="choice-sheet card"
          role="dialog"
          aria-modal="true"
          :aria-label="t('compare.photoCredit')"
        >
          <div class="choice-sheet__head">
            <h3 class="text-section">{{ t('compare.photoCredit') }}</h3>
            <button
              ref="creditCloseRef"
              type="button"
              class="icon-btn"
              :aria-label="t('install.close')"
              @click="creditSheetOpen = false"
            >
              <X :size="20" :stroke-width="2" aria-hidden="true" />
            </button>
          </div>
          <p class="credit-sheet__text">
            <span class="taxon-italic">{{ currentRef.taxon }}</span>
            <span>{{ creditText }}</span>
            <span v-if="refLicense?.label && !refLicense.url">{{ refLicense.label }}</span>
          </p>
          <div v-if="refLicense?.url || currentRef.sourceUrl" class="mobile-meta-drawer">
            <a
              v-if="refLicense?.url"
              :href="refLicense.url"
              target="_blank"
              rel="noopener noreferrer"
              class="btn btn--subtle mobile-meta-link"
            >
              {{ refLicense.label ?? t('lightbox.licenseLink') }}
            </a>
            <a
              v-if="currentRef.sourceUrl"
              :href="currentRef.sourceUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="btn btn--subtle mobile-meta-link"
            >
              {{ t('lightbox.sourceLink') }}
            </a>
          </div>
        </div>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.compare-stage {
  --frame-h: 196px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* Taller laptop and desktop screens give the spare height to the photos */
@media (min-width: 1000px) and (min-height: 821px) {
  .compare-stage {
    --frame-h: min(260px, calc(196px + (100dvh - 820px) * 0.5));
  }
}

@media (min-width: 1000px) {
  .compare-stage {
    position: sticky;
    top: 64px;
    z-index: 10;
  }
}

.compare-stage--phone-sticky {
  position: sticky;
  top: var(--header-height-phone);
  z-index: 12;
  background-color: var(--bg-canvas);
  padding-bottom: 2px;
}

.compare-mode-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.seg-pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  flex: 1;
}

.mode-tab {
  font-size: var(--text-meta);
  padding: 4px var(--space-2);
}

.mode-switch-btn {
  font-size: var(--text-meta);
  padding: 4px var(--space-2);
  margin-left: auto;
}

.compare-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-4);
}

.compare-grid--single {
  grid-template-columns: minmax(0, 1fr);
}

.compare-pane {
  padding: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.pane-head {
  height: var(--touch-target);
  padding: 0 4px 0 var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}

.pane-head__title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.pane-label {
  font-size: var(--text-control);
  font-weight: 600;
  color: var(--ink-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attn-icon {
  color: var(--semantic-guide);
  display: inline-flex;
  flex-shrink: 0;
}

.pane-head__tools {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.pane-tool {
  border-color: transparent;
  background: transparent;
}

.pane-tool:hover:not(:disabled) {
  background-color: var(--bg-recessed);
}

.photo-frame {
  position: relative;
  height: var(--frame-h);
  background-color: var(--bg-recessed);
  overflow: hidden;
  cursor: zoom-in;
  display: flex;
  align-items: center;
  justify-content: center;
}

.photo-frame.is-loading {
  opacity: 0.7;
}

.photo-frame--empty {
  cursor: default;
  flex-direction: column;
  padding: var(--space-3);
}

.empty-ref-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-2);
}

.photo-img {
  display: block;
}

.photo-img.fit-contain {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.photo-img.fit-cover {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.photo-img.boxed {
  position: absolute;
}

.wing-box-outline {
  position: absolute;
  pointer-events: none;
  /* Fixed colors: these lines sit on the photo, not on the page */
  border: 2px solid #ffffff;
  box-shadow: 0 0 0 2px #141413, inset 0 0 0 1px #141413;
  border-radius: 3px;
}

.wing-box-outline.is-selected {
  border: 3px solid #80cae4;
}

.wing-badge-hit {
  position: absolute;
  width: var(--touch-target);
  height: var(--touch-target);
  padding: 0;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 4;
}

.wing-badge-pill {
  min-width: 24px;
  height: 24px;
  padding: 0 5px;
  border-radius: var(--radius-tag);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  border: 2px solid var(--ink-primary);
  font-family: var(--font-mono);
  font-size: 0.75rem;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
}

.wing-badge-hit.is-selected .wing-badge-pill {
  color: var(--accent-primary);
  border-color: var(--accent-primary);
}

.ref-view-tag {
  position: absolute;
  left: 6px;
  bottom: 6px;
  padding: 2px 6px;
  border-radius: var(--radius-tag);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  border: 1px solid var(--border-control);
  font-size: 0.75rem;
  font-weight: 600;
}

.ref-counter {
  position: absolute;
  right: 6px;
  bottom: 6px;
  padding: 2px 6px;
  border-radius: var(--radius-tag);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  border: 1px solid var(--border-control);
  font-size: 0.75rem;
  font-weight: 600;
}

.genus-grid {
  height: var(--frame-h);
  background-color: var(--bg-recessed);
  padding: 6px;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}

.genus-cell {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 0;
  cursor: pointer;
  text-align: left;
}

.genus-cell__img {
  width: 100%;
  height: calc(var(--frame-h) - 40px);
  object-fit: contain;
  background-color: var(--bg-recessed);
}

.genus-cell__name {
  padding: 4px 6px;
  font-size: 0.75rem;
  color: var(--ink-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pane-foot {
  min-height: var(--touch-target);
  padding: 2px 4px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  gap: 4px;
  background-color: var(--bg-surface);
}

.pane-foot--ref {
  justify-content: space-between;
}

.scope-pills {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.scope-pill {
  min-height: var(--touch-target);
  min-width: var(--touch-target);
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

.scope-pill.is-active {
  background-color: var(--bg-recessed);
  color: var(--accent-primary);
  border-color: var(--border-control);
  box-shadow: var(--selected-bar);
}

.places-btn {
  min-height: var(--touch-target);
  padding: 4px 8px;
  font-size: var(--text-meta);
  margin-left: auto;
}

.phone-select-btn {
  width: 100%;
  justify-content: space-between;
  padding: 4px 8px;
  font-size: var(--text-meta);
}

.phone-select-btn__text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.compare-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px var(--space-3);
  padding: 0 2px;
}

.mobile-credit-line {
  width: 100%;
  overflow-wrap: anywhere;
  font-size: 0.75rem;
  line-height: 1.125rem;
}

/* 44px touch area, mostly below the text so it stays off the photo source button above */
.mobile-credit-line a {
  display: inline-block;
  min-width: var(--touch-target);
  padding: 6px 0 20px;
  margin: -6px 0 -20px;
  color: var(--semantic-guide);
  white-space: nowrap;
}

.genus-cell__img--empty {
  display: flex;
  align-items: center;
  justify-content: center;
}

.genus-cell__img--empty,
.ref-off-icon {
  color: var(--accent-primary);
}

.mobile-meta-drawer {
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 4px;
}

.mobile-meta-link {
  font-size: var(--text-meta);
  padding: 6px 10px;
}

.compare-credit {
  min-width: 0;
  overflow-wrap: anywhere;
}

.credit-sheet__text {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  overflow-wrap: anywhere;
}

.meta-link {
  color: var(--semantic-guide);
  text-decoration: underline;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: var(--touch-target);
  min-height: var(--touch-target);
}

.ext-links {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.ext-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: var(--touch-target);
  font-size: var(--text-meta);
  color: var(--semantic-guide);
  text-decoration: none;
  padding: 2px 10px;
  border-radius: var(--radius-tag);
  border: 1px solid var(--border-subtle);
  background-color: var(--bg-surface);
}

.ext-link:hover {
  border-color: var(--semantic-guide);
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

.choice-sheet {
  width: 100%;
  max-width: 420px;
  border-radius: var(--radius-dialog);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-bottom: calc(var(--space-4) + env(safe-area-inset-bottom, 0px));
}

.choice-sheet__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.choice-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.choice-row {
  width: 100%;
  justify-content: space-between;
}

@media (max-width: 767px) {
  .compare-stage {
    --frame-h: 126px;
    gap: 4px;
  }

  .compare-grid {
    gap: var(--space-2);
  }
}

@media (max-width: 767px) and (max-height: 700px) {
  .compare-stage {
    --frame-h: 118px;
  }
}

@media (max-width: 767px) {
  .pane-head {
    min-height: var(--touch-target);
    height: auto;
    padding: 1px 0 1px 8px;
  }

  .pane-head__tools {
    gap: 0;
  }

  .pane-label {
    font-size: 0.75rem;
    line-height: 1.15;
    white-space: normal;
    overflow-wrap: break-word;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
}
</style>
