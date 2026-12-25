<script setup lang="ts">
import { computed, ref, toRef, watch } from 'vue'
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Maximize,
  Minimize,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import type { LightboxItem } from '../../lib/appState'
import {
  IDENTITY,
  panBy,
  pinch,
  toggleAt,
  wheel,
  zoomAt,
  type ViewTransform,
} from '../../lib/media/zoomPan'
import GuidePanelOverlay from '../guides/GuidePanelOverlay.vue'
import { useDialogLayer } from '../../lib/ui/focusTrap'

const props = defineProps<{
  open: boolean
  items: LightboxItem[]
  index: number
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'update:index', idx: number): void
}>()

const { t } = useI18n()

const rootRef = ref<HTMLElement | null>(null)
const closeBtnRef = ref<HTMLButtonElement | null>(null)
const stageRef = ref<HTMLElement | null>(null)
const imgRef = ref<HTMLImageElement | null>(null)

const view = ref<ViewTransform>({ ...IDENTITY })
const natW = ref(0)
const natH = ref(0)

const current = computed<LightboxItem | null>(() => props.items[props.index] ?? null)
const hasMultiple = computed(() => props.items.length > 1)
const isZoomed = computed(() => view.value.s > 1.01)

const hasFooterLinks = computed(() =>
  Boolean(current.value && (current.value.license || current.value.sourceUrl)),
)

const cleanedCredit = computed(() => {
  const item = current.value
  if (!item) return ''
  if (!item.license) return item.credit
  const norm = item.license.trim().replace(/[-\s]+/g, '[-\\s]+')
  const exactRx = new RegExp(`\\s*\\(${norm}\\)`, 'i')
  if (exactRx.test(item.credit)) return item.credit.replace(exactRx, '').trim()
  const genericRx = /\s*\(CC[^)]*\)/i
  if (genericRx.test(item.credit)) return item.credit.replace(genericRx, '').trim()
  return item.credit
})

const inlineHeaderCaption = computed(() => {
  const item = current.value
  if (!item || hasFooterLinks.value) return ''
  const parts: string[] = []
  if (item.subtitle) parts.push(item.subtitle)
  if (item.credit && item.credit !== item.title) parts.push(item.credit)
  return parts.join(' · ')
})

const { onKeydown: trapTab } = useDialogLayer(toRef(props, 'open'), () => emit('close'), rootRef, closeBtnRef)

watch(
  () => [props.open, props.index],
  () => {
    view.value = { ...IDENTITY }
  },
)

function stageSize() {
  const r = stageRef.value?.getBoundingClientRect()
  return { w: r?.width || 1, h: r?.height || 1, left: r?.left || 0, top: r?.top || 0 }
}

function resetFit() {
  view.value = { ...IDENTITY }
}

function zoomActual() {
  const { w, h } = stageSize()
  if (!natW.value || !natH.value) {
    view.value = zoomAt(view.value, 2.5, w / 2, h / 2, w, h)
    return
  }
  const fit = Math.min(w / natW.value, h / natH.value)
  const targetScale = Math.max(1.5, Math.min(6, 1 / Math.max(0.1, fit)))
  view.value = zoomAt(IDENTITY, targetScale, w / 2, h / 2, w, h)
}

function stepZoom(factor: number) {
  const { w, h } = stageSize()
  view.value = zoomAt(view.value, view.value.s * factor, w / 2, h / 2, w, h)
}

function goPrev() {
  if (!hasMultiple.value) return
  emit('update:index', (props.index - 1 + props.items.length) % props.items.length)
}

function goNext() {
  if (!hasMultiple.value) return
  emit('update:index', (props.index + 1) % props.items.length)
}

function onWheel(e: WheelEvent) {
  e.preventDefault()
  const { w, h, left, top } = stageSize()
  view.value = wheel(view.value, e.deltaY, e.clientX - left, e.clientY - top, w, h)
}

// Pointer drag / pinch / swipe / double-tap
const pointers = new Map<number, { x: number; y: number }>()
let dragLast: { x: number; y: number } | null = null
let swipeStart: { x: number; y: number } | null = null
let pinchStartDist = 0
let pinchStartView: ViewTransform = { ...IDENTITY }
let lastTapAt = 0
let moved = false
let backdropDown = false

function onPointerDown(e: PointerEvent) {
  const target = e.target as HTMLElement
  backdropDown = target === stageRef.value
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
  moved = false
  if (pointers.size === 1) {
    dragLast = { x: e.clientX, y: e.clientY }
    swipeStart = { x: e.clientX, y: e.clientY }
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()]
    pinchStartDist = Math.hypot(a.x - b.x, a.y - b.y)
    pinchStartView = { ...view.value }
  }
}

function onPointerMove(e: PointerEvent) {
  if (!pointers.has(e.pointerId)) return
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
  const { w, h, left, top } = stageSize()

  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()]
    const d1 = Math.hypot(a.x - b.x, a.y - b.y)
    const cx = (a.x + b.x) / 2 - left
    const cy = (a.y + b.y) / 2 - top
    view.value = pinch(pinchStartView, pinchStartDist, d1, cx, cy, w, h)
    moved = true
    return
  }

  if (pointers.size === 1 && dragLast) {
    const dx = e.clientX - dragLast.x
    const dy = e.clientY - dragLast.y
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true
    dragLast = { x: e.clientX, y: e.clientY }
    if (isZoomed.value) {
      view.value = panBy(view.value, dx, dy, w, h)
    }
  }
}

function onPointerUp(e: PointerEvent) {
  pointers.delete(e.pointerId)
  const { w, h, left, top } = stageSize()

  if (!moved) {
    if (backdropDown && e.target === stageRef.value) {
      emit('close')
      backdropDown = false
      return
    }
    const now = Date.now()
    if (now - lastTapAt < 320 || e.pointerType === 'mouse') {
      if (e.pointerType !== 'mouse' || e.detail === 2) {
        view.value = toggleAt(view.value, e.clientX - left, e.clientY - top, w, h)
      }
    }
    lastTapAt = now
  } else if (!isZoomed.value && swipeStart && hasMultiple.value) {
    const dx = e.clientX - swipeStart.x
    const dy = e.clientY - swipeStart.y
    if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      if (dx < 0) goNext()
      else goPrev()
    }
  }
  dragLast = null
  swipeStart = null
  backdropDown = false
}

function onKeydown(e: KeyboardEvent) {
  trapTab(e)
  const { w, h } = stageSize()
  if (e.key === '+' || e.key === '=') {
    e.preventDefault()
    stepZoom(1.4)
  } else if (e.key === '-') {
    e.preventDefault()
    stepZoom(1 / 1.4)
  } else if (e.key === '0') {
    e.preventDefault()
    resetFit()
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault()
    if (isZoomed.value) view.value = panBy(view.value, 60, 0, w, h)
    else goPrev()
  } else if (e.key === 'ArrowRight') {
    e.preventDefault()
    if (isZoomed.value) view.value = panBy(view.value, -60, 0, w, h)
    else goNext()
  } else if (e.key === 'ArrowUp' && isZoomed.value) {
    e.preventDefault()
    view.value = panBy(view.value, 0, 60, w, h)
  } else if (e.key === 'ArrowDown' && isZoomed.value) {
    e.preventDefault()
    view.value = panBy(view.value, 0, -60, w, h)
  }
}

function onImgLoad(e: Event) {
  const el = e.target as HTMLImageElement
  natW.value = el.naturalWidth
  natH.value = el.naturalHeight
}
</script>

<template>
  <Teleport to="body">
    <!-- Forced dark theme tokens regardless of page theme -->
    <div
      v-if="open && current"
      ref="rootRef"
      data-theme="dark"
      class="lightbox-root"
      role="dialog"
      aria-modal="true"
      :aria-label="current.title || t('compare.openLightbox')"
      @keydown="onKeydown"
    >
      <!-- Top toolbar (56px desktop / 52px phone) -->
      <header class="lb-toolbar">
        <div class="lb-title">
          <span :class="{ 'taxon-italic': current.italicTitle }" class="lb-title__main">
            {{ current.title || current.alt }}
          </span>
          <span v-if="inlineHeaderCaption" class="text-meta lb-title__caption">
            · {{ inlineHeaderCaption }}
          </span>
          <span v-if="hasMultiple" class="mono-num text-meta lb-counter">
            {{ index + 1 }} / {{ items.length }}
          </span>
        </div>

        <div class="lb-controls">
          <button type="button" class="btn btn--subtle lb-btn" :aria-label="t('lightbox.fit')" @click="resetFit">
            <Minimize :size="16" :stroke-width="2" aria-hidden="true" />
            <span class="lb-btn__text">{{ t('lightbox.fit') }}</span>
          </button>
          <button type="button" class="btn btn--subtle lb-btn" @click="zoomActual">
            <Maximize :size="16" :stroke-width="2" class="lb-btn__icon" aria-hidden="true" />
            <span>{{ t('lightbox.actualSize') }}</span>
          </button>
          <button
            type="button"
            class="icon-btn"
            :aria-label="t('lightbox.zoomOut')"
            @click="stepZoom(1 / 1.4)"
          >
            <ZoomOut :size="18" :stroke-width="2" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="icon-btn"
            :aria-label="t('lightbox.zoomIn')"
            @click="stepZoom(1.4)"
          >
            <ZoomIn :size="18" :stroke-width="2" aria-hidden="true" />
          </button>
          <button
            v-if="isZoomed"
            type="button"
            class="icon-btn"
            :aria-label="t('about.resetZoom')"
            @click="resetFit"
          >
            <RotateCcw :size="18" :stroke-width="2" aria-hidden="true" />
          </button>
          <button
            ref="closeBtnRef"
            type="button"
            class="icon-btn"
            :aria-label="t('lightbox.close')"
            @click="emit('close')"
          >
            <X :size="20" :stroke-width="2" aria-hidden="true" />
          </button>
        </div>
      </header>

      <!-- Phones: the full species pair and region on their own wrapping lines -->
      <p class="lb-phone-caption">
        <span :class="{ 'taxon-italic': current.italicTitle }" class="lb-phone-caption__main">
          {{ current.title || current.alt }}
        </span>
        <span v-if="inlineHeaderCaption || current.subtitle" class="text-meta">
          · {{ inlineHeaderCaption || current.subtitle }}
        </span>
        <span v-if="hasMultiple" class="mono-num text-meta"> · {{ index + 1 }} / {{ items.length }}</span>
      </p>

      <!-- Main viewing stage -->
      <div
        ref="stageRef"
        class="lb-stage"
        :class="{ 'is-zoomed': isZoomed }"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
      >
        <div
          class="lb-transform"
          :style="{
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})`,
          }"
        >
          <!-- Confirmar panels are enlarged to the stage, with their labels in the active language -->
          <div
            v-if="current.guidePanel"
            class="lb-figure"
            :style="{
              aspectRatio: `${current.guidePanel.width} / ${current.guidePanel.height}`,
              '--lb-ratio': current.guidePanel.width / current.guidePanel.height,
            }"
          >
            <img
              ref="imgRef"
              :key="current.id"
              :src="current.url"
              :alt="current.alt"
              class="lb-img"
              draggable="false"
              @load="onImgLoad"
            />
            <GuidePanelOverlay :key="current.id" :panel="current.guidePanel" />
          </div>
          <img
            v-else
            ref="imgRef"
            :src="current.url"
            :alt="current.alt"
            class="lb-img"
            draggable="false"
            @load="onImgLoad"
          />
        </div>

        <button
          v-if="hasMultiple"
          type="button"
          class="icon-btn lb-nav lb-nav--prev"
          :aria-label="t('lightbox.previous')"
          @click.stop="goPrev"
        >
          <ChevronLeft :size="22" :stroke-width="2" aria-hidden="true" />
        </button>
        <button
          v-if="hasMultiple"
          type="button"
          class="icon-btn lb-nav lb-nav--next"
          :aria-label="t('lightbox.next')"
          @click.stop="goNext"
        >
          <ChevronRight :size="22" :stroke-width="2" aria-hidden="true" />
        </button>
      </div>

      <!-- Slim credit & attribution footer (omitted for plates/photos without external links so plates display larger) -->
      <footer v-if="hasFooterLinks" class="lb-footer">
        <div class="lb-credit">
          <span class="lb-credit__who">{{ cleanedCredit }}</span>
          <span v-if="current.subtitle" class="text-meta"> · {{ current.subtitle }}</span>
        </div>
        <div class="lb-links">
          <a
            v-if="current.license && current.licenseUrl"
            :href="current.licenseUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn--subtle lb-link"
          >
            <span>{{ current.license }}</span>
            <ExternalLink :size="14" :stroke-width="2" aria-hidden="true" />
          </a>
          <span v-else-if="current.license" class="badge">{{ current.license }}</span>

          <a
            v-if="current.sourceUrl"
            :href="current.sourceUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn--subtle lb-link"
          >
            <span>{{ t('lightbox.sourceLink') }}</span>
            <ExternalLink :size="14" :stroke-width="2" aria-hidden="true" />
          </a>
        </div>
      </footer>
    </div>
  </Teleport>
</template>

<style scoped>
.lightbox-root {
  position: fixed;
  inset: 0;
  z-index: 100;
  background-color: var(--bg-canvas);
  color: var(--ink-primary);
  display: flex;
  flex-direction: column;
  padding-top: env(safe-area-inset-top, 0px);
  padding-bottom: env(safe-area-inset-bottom, 0px);
}

.lb-toolbar {
  min-height: var(--header-height-desktop);
  padding: 0 var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
  background-color: var(--bg-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  flex-shrink: 0;
}

.lb-title {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
  flex: 1;
}

.lb-title__main {
  font-size: var(--text-control);
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 1;
}

.lb-title__caption {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 2;
}

.lb-counter {
  flex-shrink: 0;
}

.lb-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.lb-btn {
  padding: 4px 10px;
  font-size: var(--text-meta);
}

.lb-phone-caption {
  display: none;
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
  background-color: var(--bg-surface);
  overflow-wrap: anywhere;
  flex-shrink: 0;
}

.lb-phone-caption__main {
  font-size: var(--text-control);
  line-height: var(--lh-control);
  font-weight: 700;
}

.lb-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  touch-action: none;
  cursor: zoom-in;
  display: flex;
  align-items: center;
  justify-content: center;
}

.lb-stage.is-zoomed {
  cursor: grab;
}

.lb-stage.is-zoomed:active {
  cursor: grabbing;
}

.lb-transform {
  width: 100%;
  height: 100%;
  transform-origin: 0 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.lb-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  user-select: none;
}

/* The panel images have white corners baked in, which would show on the dark backdrop. */
.lb-figure {
  position: relative;
  overflow: hidden;
  border-radius: var(--radius-card);
  width: min(100%, calc((100dvh - 120px) * var(--lb-ratio)));
}

.lb-figure .lb-img {
  display: block;
  width: 100%;
  height: 100%;
}

.lb-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  z-index: 4;
  background-color: var(--bg-surface);
}

.lb-nav--prev {
  left: var(--space-3);
}

.lb-nav--next {
  right: var(--space-3);
}

.lb-footer {
  min-height: 44px;
  padding: 4px var(--space-3);
  border-top: 1px solid var(--border-subtle);
  background-color: var(--bg-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2);
  flex-shrink: 0;
}

.lb-credit {
  font-size: var(--text-control);
  color: var(--ink-primary);
}

.lb-credit__who {
  font-weight: 600;
}

.lb-links {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.lb-link {
  font-size: var(--text-meta);
  padding: 4px 10px;
}

@media (max-width: 767px) {
  .lb-toolbar {
    min-height: var(--header-height-phone);
    padding: 0 var(--space-2);
    justify-content: flex-end;
  }

  .lb-btn__text,
  .lb-btn__icon,
  .lb-title {
    display: none;
  }

  .lb-phone-caption {
    display: block;
  }

  .lb-footer {
    min-height: 52px;
    padding: 4px var(--space-3);
  }
}
</style>
