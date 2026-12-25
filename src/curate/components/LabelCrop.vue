<script setup lang="ts">
/** The label itself, cut out of the original photo and set upright, so the text read from it can be checked at once. */
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useCurateI18n } from '../i18n'
import { decodePhoto, drawUpright } from '../io/thumbnailStream'
import { OCR_EDGE } from '../pipeline/labelOcr'
import type { OcrField, SpecimenRecord } from '../types'

const props = defineProps<{ record: SpecimenRecord; file: File | null }>()
const { c, m, day } = useCurateI18n()
const canvas = ref<HTMLCanvasElement | null>(null)
const photo = shallowRef<HTMLCanvasElement | null>(null)
/** Field zoomed in on. Without one the whole label shows. */
const chosen = ref('')
let turn = 0

const fields = computed(() => {
  const o = props.record.ocr
  if (!o) return []
  const list: [string, string, OcrField | null, string?][] = [
    ['id', c('labelNumber'), o.catalogNumber], ['species', c('labelSpecies'), o.scientificName], ['sex', c('sex'), o.sex, o.sex ? m().sexName[o.sex.value] : ''],
    ['locality', c('locality'), o.locality], ['date', c('collected'), o.date, o.date ? day(o.date.value) : ''],
  ]
  return list.flatMap(([key, label, f, shown]) => (f ? [{ key, label, text: shown || f.value, f }] : []))
})
watch(() => [props.record.id, props.file, props.record.ocr?.pack] as const, async ([, file]) => {
  const mine = ++turn
  photo.value = null
  chosen.value = ''
  if (!file || !props.record.ocr?.lines.length) return
  try {
    const p = await decodePhoto(file, props.record.kind)
    const drawn = drawUpright(p, OCR_EDGE)
    p.bitmap.close()
    if (mine === turn) photo.value = drawn
  } catch { /* the text alone still helps */ }
}, { immediate: true })
onBeforeUnmount(() => { turn++; photo.value = null })

watch([canvas, photo, chosen, () => props.record.ocr], () => {
  const [out, src, o] = [canvas.value, photo.value, props.record.ocr]
  if (!out || !src || !o) return
  const one = fields.value.find((x) => x.key === chosen.value)?.f.box
  const boxes = one ? [one] : [...o.lines.map((l) => l.box), ...(o.sex?.box ? [o.sex.box] : [])]
  if (!boxes.length) return
  const [x0, y0, x1, y1] = [0, 1, 2, 3].map((i) => Math[i < 2 ? 'min' : 'max'](...boxes.map((b) => b[i])) * (i % 2 ? src.height : src.width))
  const pad = Math.max(12, 0.3 * Math.min(x1 - x0, y1 - y0))
  const [left, top] = [Math.max(0, x0 - pad), Math.max(0, y0 - pad)]
  const [w, h] = [Math.min(src.width, x1 + pad) - left, Math.min(src.height, y1 + pad) - top]
  const t = o.turn ?? 0
  out.width = Math.round(t % 180 ? h : w)
  out.height = Math.round(t % 180 ? w : h)
  const g = out.getContext('2d')
  if (!g) return
  g.translate(out.width / 2, out.height / 2)
  g.rotate((t * Math.PI) / 180)
  g.drawImage(src, left, top, w, h, -w / 2, -h / 2, w, h)
}, { flush: 'post' })
</script>

<template>
  <div class="label card">
    <canvas v-show="photo" ref="canvas" class="label__crop" role="img" :aria-label="c('labelPhoto')" />
    <div v-if="fields.length" class="label__fields">
      <button v-for="x in fields" :key="x.key" type="button" class="label__field" :class="{ 'is-on': chosen === x.key }" :aria-pressed="chosen === x.key" :disabled="!x.f.box || !photo" :title="x.text" @click="chosen = chosen === x.key ? '' : x.key">
        <span class="fact-box__label">{{ x.label }}</span><span class="label__text" :class="{ 'taxon-italic': x.key === 'species' }">{{ x.text }}</span>
      </button>
    </div>
    <p v-if="!fields.length" class="text-meta label__none">{{ record.ocr?.lines.length ? record.ocr.lines.map((l) => l.text).join(' · ') : c('labelNothing') }}</p>
  </div>
</template>

<style scoped>
.label {
  padding: var(--space-2) var(--space-3);
}
.label__crop {
  display: block;
  width: 100%;
  max-height: 260px;
  object-fit: contain;
  margin-bottom: var(--space-2);
  border-radius: var(--radius-tag);
  background-color: var(--bg-canvas);
}
.label__fields {
  display: grid;
}
.label__field {
  display: flex;
  gap: var(--space-3);
  align-items: baseline;
  width: 100%;
  min-height: 36px;
  padding: var(--space-1) var(--space-2);
  border: 0;
  border-top: 1px solid var(--border-subtle);
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: zoom-in;
}
.label__field:disabled {
  cursor: default;
}
.label__field .fact-box__label {
  flex: 0 0 110px;
}
.label__field:not(:disabled):hover .label__text {
  text-decoration: underline;
}
.label__field.is-on {
  box-shadow: inset 3px 0 0 var(--accent-primary);
  cursor: zoom-out;
}
.label__text {
  overflow-wrap: anywhere;
}
.label__none {
  margin: 0;
}
/* Below the photo of a wide screen: the label on the left, its fields in two columns beside it. */
@media (min-width: 1000px) {
  .label {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: 6px var(--space-2);
  }
  .label__crop {
    flex: 0 1 36%;
    width: auto;
    min-width: 0;
    max-height: 100px;
    margin: 0;
  }
  .label__fields {
    flex: 1;
    min-width: 0;
    grid-template-columns: 1fr 1fr;
  }
  .label__field {
    flex-direction: column;
    gap: 0;
    min-width: 0;
    min-height: 38px;
    padding: 0 var(--space-2);
  }
  .label__field:nth-child(-n + 2) {
    border-top: 0;
  }
  .label__field:nth-child(even) {
    border-left: 1px solid var(--border-subtle);
  }
  .label__field:last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }
  .label__field .fact-box__label {
    flex: none;
  }
  .label__text {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--text-control);
    line-height: var(--lh-control);
  }
}
</style>
