<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Crosshair, Layers, ImageOff, Maximize, MoveHorizontal, Palette, Ruler, ScanSearch, SwatchBook, ZoomIn, ZoomOut } from 'lucide-vue-next'
import { clampView, IDENTITY, panBy, pinch, toggleAt, wheel, zoomAt, type ViewTransform } from '../../lib/media/zoomPan'
import { useCurateI18n } from '../i18n'
import { decodePhoto, drawUpright, toJpeg } from '../io/thumbnailStream'
import { lutsFromWire, tableValues } from '../pipeline/colorCalibration'
import { turnPoint } from '../pipeline/image'
import { WING_COLORS } from '../pipeline/morphometrics'
import type { Point, ScaleCaliper, SpecimenRecord } from '../types'
import { DEFAULT_LAYERS, fitPhoto, inside, rightOf, shownToStage, stageToPhoto, stageToShown, tickPaths, type StageLayers } from './stageGeometry'

/** `mm` is the length the next caliper line stands for. */
const props = withDefaults(defineProps<{ record: SpecimenRecord; file: File | null; thumb?: string; mm?: number }>(), { thumb: '', mm: 10 })
const emit = defineEmits<{ caliper: [line: ScaleCaliper] }>()
const layers = defineModel<StageLayers>('layers', { default: () => ({ ...DEFAULT_LAYERS }) })
const { c, locale } = useCurateI18n()
/** Longest side of the copy shown for camera files the browser cannot open itself. */
const RAW_EDGE = 2800

const stage = ref<HTMLElement | null>(null)
const box = ref({ w: 0, h: 0 })
const view = ref<ViewTransform>({ ...IDENTITY })
const full = ref('')
const natural = ref({ w: 0, h: 0 })
let made = ''
let turn = 0

function release(): void {
  if (made) URL.revokeObjectURL(made)
  made = ''
  full.value = ''
}
watch(() => [props.record.id, props.file] as const, async ([, file]) => {
  const mine = ++turn
  release()
  view.value = { ...IDENTITY }
  natural.value = { w: props.record.width, h: props.record.height }
  if (!file || props.record.problem) return
  if (props.record.kind === 'image') {
    full.value = made = URL.createObjectURL(file)
    return
  }
  try {
    const photo = await decodePhoto(file, props.record.kind)
    const blob = await toJpeg(drawUpright(photo, RAW_EDGE), 0.92).finally(() => photo.bitmap.close())
    if (mine === turn) full.value = made = URL.createObjectURL(blob)
  } catch { /* the saved preview stays */ }
}, { immediate: true })

/** The photo's own rectangle inside the stage, so the wing boxes sit on the wings at any window size. */
const fit = computed(() => {
  const ratio = natural.value.w && natural.value.h ? natural.value.w / natural.value.h : 4 / 3
  return fitPhoto(box.value.w, box.value.h, ratio, props.record.rotation)
})
const frame = computed(() => {
  // A turn chosen but not saved yet is only shown.
  const { w, h, pw, ph } = fit.value
  return {
    left: `${(w - pw) / 2}px`, top: `${(h - ph) / 2}px`, width: `${pw}px`, height: `${ph}px`,
    ...(props.record.rotation ? { transform: `rotate(${props.record.rotation}deg)` } : {}),
  }
})
function onLoad(e: Event): void {
  const img = e.target as HTMLImageElement
  if (img.naturalWidth) natural.value = { w: img.naturalWidth, h: img.naturalHeight }
}

let resize: ResizeObserver | null = null
function measure(): void {
  if (!stage.value) return
  box.value = { w: stage.value.clientWidth, h: stage.value.clientHeight }
  view.value = clampView(view.value, box.value.w, box.value.h)
}
onMounted(() => {
  measure()
  if (typeof ResizeObserver !== 'undefined' && stage.value) (resize = new ResizeObserver(measure)).observe(stage.value)
})
onBeforeUnmount(() => { turn++; resize?.disconnect(); release() })

const zoomed = computed(() => view.value.s > 1.01)
const step = (k: number) => { view.value = zoomAt(view.value, view.value.s * k, box.value.w / 2, box.value.h / 2, box.value.w, box.value.h) }
function at(e: MouseEvent): [number, number] {
  const r = stage.value!.getBoundingClientRect()
  return [e.clientX - r.left - stage.value!.clientLeft, e.clientY - r.top - stage.value!.clientTop]
}
const onWheel = (e: WheelEvent) => { view.value = wheel(view.value, e.deltaY, ...at(e), box.value.w, box.value.h) }
const onDouble = (e: MouseEvent) => { if (!drawing.value) view.value = toggleAt(view.value, ...at(e), box.value.w, box.value.h) }

const pointers = new Map<number, [number, number]>()
let grip: { d: number; view: ViewTransform } | null = null
const spread = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a[0] - b[0], a[1] - b[1]) }
function onDown(e: PointerEvent): void {
  if (e.button) return
  stage.value?.setPointerCapture?.(e.pointerId)
  pointers.set(e.pointerId, at(e))
  grip = pointers.size === 2 ? { d: spread(), view: view.value } : null
  if (!drawing.value) return
  if (grip) { draft.value = null; return }
  // A line is dragged from end to end, or given with two clicks.
  if (draft.value) end(e)
  else [draft.value, loose.value, pressed] = [photoAt(e), photoAt(e), at(e)]
}
function onMove(e: PointerEvent): void {
  const last = pointers.get(e.pointerId)
  if (!last) {
    if (drawing.value && draft.value) loose.value = photoAt(e)
    return
  }
  const now = at(e)
  pointers.set(e.pointerId, now)
  if (grip && pointers.size === 2) {
    const [a, b] = [...pointers.values()]
    view.value = pinch(grip.view, grip.d, spread(), (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, box.value.w, box.value.h)
  } else if (drawing.value) {
    if (draft.value) loose.value = photoAt(e)
  } else if (zoomed.value) view.value = panBy(view.value, now[0] - last[0], now[1] - last[1], box.value.w, box.value.h)
}
function onUp(e: PointerEvent): void {
  pointers.delete(e.pointerId)
  grip = null
  if (e.type === 'pointerup' && draft.value && pressed && Math.hypot(at(e)[0] - pressed[0], at(e)[1] - pressed[1]) > MIN_LINE) end(e)
  pressed = null
}

const src = computed(() => full.value || props.thumb || '')

// ---- what is drawn over the photo ----
const boxes = computed(() => props.record.ai?.wingBoxes ?? [])
const masks = computed(() => (props.record.attributes?.wings ?? []).flatMap((w) => (w.position && w.polygon ? [{ points: w.polygon.map((p) => p.join()).join(' '), color: WING_COLORS[w.position] }] : [])))
const card = computed(() => props.record.colorCard || null)
const patches = computed(() => {
  if (!card.value) return []
  const [hx, hy] = card.value.half
  return [...card.value.neutrals, ...card.value.chromatic].map(({ center: [x, y] }) => ({ x: x - hx, y: y - hy, width: 2 * hx, height: 2 * hy }))
})
const ticks = computed(() => (props.record.morphometrics?.ruler ? tickPaths(props.record.morphometrics.ruler, natural.value.w || 4, natural.value.h || 3) : null))
/** Lines keep their thickness at every zoom. */
const px = (n: number) => n / view.value.s

// ---- caliper ----
/** Shorter lines, in screen pixels, are a slip of the hand. */
const MIN_LINE = 8
const line = computed(() => props.record.scaleCaliper)
const drawing = computed(() => Boolean(layers.value.caliper && !line.value && src.value))
const draft = ref<Point | null>(null)
const loose = ref<Point>([0, 0])
let pressed: Point | null = null
watch([() => props.record.id, () => props.record.rotation, drawing], () => { draft.value = null })
const photoAt = (e: MouseEvent): Point => inside(stageToPhoto(at(e), view.value, fit.value))
const onStage = (p: Point): Point => shownToStage(turnPoint(p, props.record.rotation), view.value, fit.value)
const place = ([x, y]: Point) => ({ left: `${x}px`, top: `${y}px` })
function commit(a: Point, b: Point): boolean {
  const [p, q] = [onStage(a), onStage(b)]
  if (Math.hypot(p[0] - q[0], p[1] - q[1]) < MIN_LINE) return false
  emit('caliper', { x1: a[0], y1: a[1], x2: b[0], y2: b[1], mm: line.value?.mm ?? props.mm })
  return true
}
function end(e: PointerEvent): void {
  if (draft.value && commit(draft.value, photoAt(e))) draft.value = null
}
const ends = computed<Point[]>(() => (line.value ? [[line.value.x1, line.value.y1], [line.value.x2, line.value.y2]] : []))
const drawn = computed<Point[]>(() => (ends.value.length ? ends.value : draft.value ? [draft.value, loose.value] : []))
const middle = computed(() => { const [a, b] = ends.value.map(onStage); return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as Point })
const setEnd = (i: number, p: Point) => { const both = [...ends.value]; both[i] = inside(p); commit(both[0], both[1]) }
let held: { i: number; dx: number; dy: number } | null = null
function grab(e: PointerEvent, i: number): void {
  if (e.button) return
  ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  const [x, y] = stageToPhoto(at(e), view.value, fit.value)
  held = { i, dx: ends.value[i][0] - x, dy: ends.value[i][1] - y }
}
function drag(e: PointerEvent): void {
  if (!held) return
  const [x, y] = stageToPhoto(at(e), view.value, fit.value)
  setEnd(held.i, [x + held.dx, y + held.dy])
}
/** Arrow keys move an end by one screen pixel, or ten with Shift. */
function nudge(e: KeyboardEvent, i: number): void {
  const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]
  if (!step) return
  e.preventDefault()
  e.stopPropagation()
  const [x, y] = onStage(ends.value[i])
  const k = e.shiftKey ? 10 : 1
  setEnd(i, stageToPhoto([x + step[0] * k, y + step[1] * k], view.value, fit.value))
}

// ---- colours before and after ----
const luts = computed(() => (card.value ? lutsFromWire(card.value.wire) : null))
const curves = computed(() => (luts.value ? { r: tableValues(luts.value.r), g: tableValues(luts.value.g), b: tableValues(luts.value.b) } : null))
const comparing = computed(() => Boolean(layers.value.colors && curves.value && src.value))
/** Share of the photo, as it shows, that keeps its own colours. */
const split = ref(0.5)
const divider = computed(() => {
  const [x, top] = shownToStage([split.value, 0], view.value, fit.value)
  const y1 = shownToStage([split.value, 1], view.value, fit.value)[1]
  const [y0, end] = [Math.max(0, top), Math.min(box.value.h, y1)]
  return { x, y0, height: Math.max(0, end - y0), grip: Math.min(box.value.w - 22, Math.max(22, x)) }
})
let sliding = false
const slide = (e: PointerEvent) => { if (sliding) split.value = inside(stageToShown(at(e), view.value, fit.value))[0] }
function takeSlider(e: PointerEvent): void {
  if (e.button) return
  ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  sliding = true
}
/** The arrow keys belong to the slider here. Outside it they change the photo. */
function onSliderKey(e: KeyboardEvent): void {
  const k = e.shiftKey ? 0.1 : 0.02
  const to = { ArrowLeft: split.value - k, ArrowDown: split.value - k, ArrowRight: split.value + k, ArrowUp: split.value + k, Home: 0, End: 1 }[e.key]
  if (to === undefined) return
  e.preventDefault()
  e.stopPropagation()
  split.value = Math.min(1, Math.max(0, to))
}

const switches = computed(() => ([
  { key: 'boxes', icon: ScanSearch, text: c('layerBoxes'), hint: c('wingBoxes'), show: boxes.value.length },
  { key: 'masks', icon: Layers, text: c('layerMasks'), hint: c('layerMasksHint'), press: 'M', show: masks.value.length },
  { key: 'card', icon: SwatchBook, text: c('layerCard'), hint: c('layerCardHint'), show: card.value },
  { key: 'ruler', icon: Ruler, text: c('layerRuler'), hint: c('layerRulerHint'), show: ticks.value },
  { key: 'caliper', icon: Crosshair, text: c('layerCaliper'), hint: c('layerCaliperHint'), show: true },
  { key: 'colors', icon: Palette, text: c('layerColors'), hint: c('layerColorsHint'), press: 'C', show: curves.value },
] as const).filter((x) => x.show))
const flip = (key: keyof StageLayers) => { layers.value = { ...layers.value, [key]: !layers.value[key] } }
</script>

<template>
  <div class="stage-wrap">
    <div
      ref="stage"
      class="stage"
      :class="{ 'is-zoomed': zoomed, 'is-drawing': drawing }"
      @wheel.prevent="onWheel"
      @dblclick="onDouble"
      @pointerdown="onDown"
      @pointermove="onMove"
      @pointerup="onUp"
      @pointercancel="onUp"
    >
      <div class="stage__layer" :style="{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }">
        <div v-if="src" class="stage__frame" :style="frame">
          <img :src="src" :alt="record.fileName" class="stage__img" draggable="false" @load="onLoad" @error="full = ''" />
          <template v-if="comparing">
            <svg width="0" height="0" class="stage__filter" aria-hidden="true">
              <filter id="curate-colors" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB">
                <feComponentTransfer color-interpolation-filters="sRGB">
                  <feFuncR type="table" :tableValues="curves!.r" /><feFuncG type="table" :tableValues="curves!.g" /><feFuncB type="table" :tableValues="curves!.b" />
                </feComponentTransfer>
              </filter>
            </svg>
            <img :src="src" alt="" class="stage__img stage__after" draggable="false" :style="{ clipPath: rightOf(split, record.rotation) }" />
          </template>
          <svg class="stage__marks" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
            <g v-if="layers.masks" data-layer="masks">
              <polygon v-for="(w, i) in masks" :key="i" :points="w.points" :fill="w.color" fill-opacity="0.38" :stroke="w.color" :stroke-width="px(2)" stroke-linejoin="round" />
            </g>
            <g v-if="layers.boxes" data-layer="boxes" fill="none">
              <template v-for="(w, i) in boxes" :key="i">
                <rect v-for="k in 2" :key="k" :class="k === 1 ? 'mark-edge' : 'mark-box'" :x="w.box[0]" :y="w.box[1]" :width="w.box[2] - w.box[0]" :height="w.box[3] - w.box[1]" :stroke-width="px(k === 1 ? 4 : 2)" />
              </template>
            </g>
            <g v-if="layers.card && card" data-layer="card" fill="none">
              <rect class="mark-line" :x="card.bounds[0]" :y="card.bounds[1]" :width="card.bounds[2] - card.bounds[0]" :height="card.bounds[3] - card.bounds[1]" :stroke-width="px(2)" />
              <template v-for="(p, i) in patches" :key="i">
                <rect v-bind="p" class="mark-dark" :stroke-width="px(3)" /><rect v-bind="p" class="mark-light" :stroke-width="px(1.25)" />
              </template>
            </g>
            <g v-if="layers.ruler && ticks" data-layer="ruler" fill="none">
              <path :d="ticks.short" class="mark-line" :stroke-width="px(1)" /><path :d="ticks.long" class="mark-line" :stroke-width="px(2.5)" />
            </g>
            <g v-if="layers.caliper && drawn.length" data-layer="caliper">
              <line v-for="k in 2" :key="k" :class="k === 1 ? 'mark-dark' : 'mark-light'" :x1="drawn[0][0]" :y1="drawn[0][1]" :x2="drawn[1][0]" :y2="drawn[1][1]" :stroke-width="px(k === 1 ? 4 : 2)" :stroke-dasharray="line ? undefined : `${px(6)} ${px(4)}`" />
            </g>
          </svg>
        </div>
      </div>
      <template v-if="layers.caliper && line && src">
        <span class="stage__tag stage__length" :style="place(middle)">{{ line.mm.toLocaleString(locale) }} mm</span>
        <button
          v-for="(p, i) in ends" :key="i" type="button" class="stage__end" :style="place(onStage(p))" :aria-label="c('caliperEnd', { n: i + 1 })"
          @pointerdown.stop="grab($event, i)" @pointermove.stop="drag" @pointerup.stop="held = null" @pointercancel.stop="held = null" @dblclick.stop @keydown="nudge($event, i)"
        />
      </template>
      <p v-if="drawing" class="stage__tag stage__hint" role="status">{{ c('caliperHint') }}</p>
      <template v-if="comparing">
        <span class="stage__divider" :style="{ left: `${divider.x}px`, top: `${divider.y0}px`, height: `${divider.height}px` }">
          <span class="stage__tag stage__before">{{ c('before') }}</span><span class="stage__tag stage__then">{{ c('after') }}</span>
        </span>
        <button
          type="button" class="stage__slider" role="slider" :aria-label="c('compareColors')" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="Math.round(split * 100)"
          :style="{ left: `${divider.grip}px`, top: `${divider.y0 + divider.height / 2}px` }"
          @pointerdown.stop="takeSlider" @pointermove.stop="slide" @pointerup.stop="sliding = false" @pointercancel.stop="sliding = false" @dblclick.stop @keydown="onSliderKey"
        ><MoveHorizontal :size="20" aria-hidden="true" /></button>
      </template>
      <p v-if="!src" class="stage__none"><ImageOff :size="28" aria-hidden="true" />{{ record.problem ? c('unreadable') : c('noPreview') }}</p>
    </div>
    <div v-if="src" class="stage__tools">
      <div class="stage__switches" role="group" :aria-label="c('layers')">
        <button v-for="x in switches" :key="x.key" type="button" class="btn stage__tool" :data-layer-switch="x.key" :class="{ 'is-chosen': layers[x.key] }" :aria-pressed="layers[x.key]" :title="x.hint" @click="flip(x.key)">
          <component :is="x.icon" :size="18" aria-hidden="true" /><kbd v-if="'press' in x">{{ x.press }}</kbd>{{ x.text }}
        </button>
      </div>
      <span class="stage__zoom">
        <button type="button" class="icon-btn" :aria-label="c('zoomOut')" :title="c('zoomOut')" :disabled="!zoomed" @click="step(1 / 1.5)"><ZoomOut :size="18" aria-hidden="true" /></button>
        <button type="button" class="icon-btn" :aria-label="c('zoomIn')" :title="c('zoomIn')" @click="step(1.5)"><ZoomIn :size="18" aria-hidden="true" /></button>
        <button type="button" class="icon-btn" :aria-label="c('fit')" :title="c('fit')" :disabled="!zoomed" @click="view = { ...IDENTITY }"><Maximize :size="18" aria-hidden="true" /></button>
      </span>
    </div>
  </div>
</template>

<style scoped>
.stage-wrap {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
  min-height: 0;
}
.stage {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background-color: var(--bg-recessed);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  cursor: zoom-in;
  touch-action: none;
  user-select: none;
}
.stage.is-zoomed {
  cursor: grab;
}
.stage.is-zoomed:active {
  cursor: grabbing;
}
.stage__layer {
  position: absolute;
  inset: 0;
  transform-origin: 0 0;
}
.stage__frame {
  position: absolute;
}
.stage__img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.stage__img.stage__after {
  position: absolute;
  inset: 0;
  filter: url('#curate-colors');
}
.stage__filter {
  position: absolute;
}
.stage__marks {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
}
.stage__marks * {
  vector-effect: non-scaling-stroke;
}
/* Marks lie on the photo, so they look the same in both themes. */
.mark-edge {
  stroke: #faf8f3;
}
.mark-box {
  stroke: #316f2b;
}
.mark-dark {
  stroke: #1c1b1a;
}
.mark-light {
  stroke: #ffffff;
}
.mark-line {
  stroke: #e0218a;
}
.stage.is-drawing {
  cursor: crosshair;
}
.stage__tag {
  position: absolute;
  margin: 0;
  padding: 2px var(--space-2);
  background-color: var(--bg-surface);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-tag);
  color: var(--ink-primary);
  font-size: var(--text-meta);
  line-height: var(--lh-meta);
  font-weight: 600;
  white-space: nowrap;
  pointer-events: none;
}
.stage__length {
  transform: translate(-50%, 10px);
}
.stage__hint {
  top: var(--space-2);
  left: 50%;
  transform: translateX(-50%);
}
.stage__end,
.stage__slider {
  position: absolute;
  transform: translate(-50%, -50%);
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  padding: 0;
  border: 0;
  background: none;
  touch-action: none;
}
.stage__end {
  cursor: grab;
}
.stage__end:active {
  cursor: grabbing;
}
/* Hollow, so the point it marks stays in view. */
.stage__end::before {
  content: '';
  width: 18px;
  height: 18px;
  border: 2px solid #ffffff;
  border-radius: 50%;
  box-shadow: 0 0 0 1.5px #1c1b1a, inset 0 0 0 1.5px #1c1b1a;
}
.stage__divider {
  position: absolute;
  width: 2px;
  margin-left: -1px;
  background-color: #ffffff;
  box-shadow: 0 0 0 1px #1c1b1a;
  pointer-events: none;
}
.stage__before {
  top: var(--space-2);
  right: var(--space-2);
}
.stage__then {
  top: var(--space-2);
  left: var(--space-2);
}
.stage__slider {
  color: var(--ink-primary);
  background-color: var(--bg-surface);
  border: 2px solid var(--border-control);
  border-radius: 50%;
  cursor: ew-resize;
}
.stage__none {
  position: absolute;
  inset: 0;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: var(--space-2);
  margin: 0;
  color: var(--ink-muted);
}
.stage__tools {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
}
.stage__switches {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
}
.stage__tool {
  gap: 6px;
  padding-inline: 10px;
  white-space: nowrap;
}
kbd {
  display: inline-grid;
  place-items: center;
  min-width: 20px;
  height: 20px;
  border: 1px solid currentColor;
  border-radius: var(--radius-tag);
  font: 600 var(--text-meta) / 1 var(--font-mono);
}
.stage__zoom {
  display: flex;
  gap: var(--space-1);
  margin-left: auto;
}
@media (max-width: 999px) {
  kbd {
    display: none;
  }
}
/* On a phone the switches and the zoom fill at most two rows, and nothing is cut off. */
@media (max-width: 640px) {
  .stage__tool > svg {
    display: none;
  }
  .stage__tools {
    flex-wrap: wrap;
    gap: var(--space-1);
  }
  .stage__switches {
    display: contents;
  }
  .stage__tool {
    flex: 1 1 auto;
    padding-inline: 6px;
  }
}
</style>
