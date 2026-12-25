<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from '../../i18n'
import {
  OVERLAY_SANS, OVERLAY_SERIF, layoutPanel, type NativeGuidePanel, type PlacedLabel,
} from '../../lib/confirmar/nativeGuides'

/** Labels and arrows of one step panel, drawn over its image in the active language. */
const props = defineProps<{ panel: NativeGuidePanel }>()

const { locale } = useI18n()
const svgRef = ref<SVGSVGElement | null>(null)
const shownWidth = ref(0)
let observer: ResizeObserver | null = null

onMounted(() => {
  if (typeof ResizeObserver === 'undefined' || !svgRef.value) return
  observer = new ResizeObserver(([entry]) => { shownWidth.value = entry.contentRect.width })
  observer.observe(svgRef.value)
})
onUnmounted(() => observer?.disconnect())

/** Small panels get larger labels, so a 14.5 px label still shows at about 11 px on a phone. */
const labelScale = computed(() => {
  if (!shownWidth.value) return 1
  const shown = (14.5 * shownWidth.value) / props.panel.width
  return Math.round(Math.min(1.5, Math.max(1, 11 / shown)) * 20) / 20
})
const overlay = computed(() => layoutPanel(props.panel, locale.value, labelScale.value))
const boxed = computed<(PlacedLabel & { kind: string; rx: number })[]>(() => {
  const { viewTag, pills } = overlay.value
  return [
    ...(viewTag ? [{ ...viewTag, kind: 'view-tag', rx: 4 }] : []),
    ...pills.map((p) => ({ ...p, kind: 'pill', rx: p.h / 2 })),
  ]
})
</script>

<template>
  <svg ref="svgRef" class="panel-overlay" :viewBox="`0 0 ${panel.width} ${panel.height}`" role="group" :lang="locale">
    <g v-for="(a, i) in overlay.arrows" :key="`a${i}`" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <template v-if="a.halo">
        <line :x1="a.x0" :y1="a.y0" :x2="a.xs" :y2="a.ys" :stroke="a.halo" :stroke-width="a.width + 2.6" />
        <polygon :points="a.head.join(' ')" :fill="a.halo" :stroke="a.halo" stroke-width="2.6" />
      </template>
      <line class="panel-overlay__shaft" :x1="a.x0" :y1="a.y0" :x2="a.xs" :y2="a.ys" :stroke="a.color" :stroke-width="a.width" />
      <polygon :points="a.head.join(' ')" :fill="a.color" />
    </g>

    <g v-if="overlay.columnLabel" class="panel-overlay__column">
      <rect
        :x="overlay.columnLabel.x" :y="overlay.columnLabel.y" :width="overlay.columnLabel.w" :height="overlay.columnLabel.h"
        :rx="overlay.columnLabel.h / 2" :fill="overlay.columnLabel.bg" :stroke="overlay.columnLabel.border"
      />
      <circle
        :cx="overlay.columnLabel.x + overlay.columnLabel.fontSize * 0.75" :cy="overlay.columnLabel.y + overlay.columnLabel.h / 2"
        :r="overlay.columnLabel.fontSize * 0.24" :fill="overlay.columnLabel.dot"
      />
      <text
        :x="overlay.columnLabel.x + overlay.columnLabel.fontSize * 1.3" :y="overlay.columnLabel.y + overlay.columnLabel.h / 2"
        dominant-baseline="central" font-style="italic" :font-family="OVERLAY_SERIF"
        :font-size="overlay.columnLabel.fontSize" :fill="overlay.columnLabel.color"
      >{{ overlay.columnLabel.text }}</text>
    </g>

    <text
      v-if="overlay.title"
      class="panel-overlay__title"
      :x="overlay.title.x" :y="overlay.title.y" text-anchor="middle" dominant-baseline="central"
      font-weight="600" :font-family="OVERLAY_SANS" :font-size="overlay.title.fontSize" :fill="overlay.title.color"
    >{{ overlay.title.text }}</text>

    <g v-for="(b, i) in boxed" :key="`b${i}`" :class="`panel-overlay__${b.kind}`">
      <rect :x="b.x" :y="b.y" :width="b.w" :height="b.h" :rx="b.rx" :fill="b.bg" :stroke="b.border" stroke-width="1.4" />
      <text
        :x="b.x + b.w / 2" :y="b.y + b.h / 2" text-anchor="middle" dominant-baseline="central"
        font-weight="600" :font-family="OVERLAY_SANS" :font-size="b.fontSize" :fill="b.color"
      >{{ b.text }}</text>
    </g>
  </svg>
</template>

<style scoped>
.panel-overlay {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
</style>
