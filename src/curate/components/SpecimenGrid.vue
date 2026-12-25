<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CurateStore } from '../store/curateStore'
import SpecimenCard from './SpecimenCard.vue'

const props = defineProps<{ store: CurateStore }>()
const emit = defineEmits<{ open: [id: string] }>()

/** Cards are added in steps while scrolling, so a folder of 5,000 photos opens at once. */
const STEP = 120
const limit = ref(STEP)
const grid = ref<HTMLElement | null>(null)
const sentinel = ref<HTMLElement | null>(null)
const cards = computed(() => props.store.shown.value.slice(0, limit.value))
const groupSizes = computed(() => {
  const sizes = new Map<string, number>()
  for (const r of props.store.records.value) if (r.duplicateGroup) sizes.set(r.duplicateGroup, (sizes.get(r.duplicateGroup) ?? 0) + 1)
  return sizes
})

let photos: IntersectionObserver | null = null
let more: IntersectionObserver | null = null
const watched = new Map<Element, string>()

function sync(): void {
  if (!grid.value) return
  const now = new Set<Element>(grid.value.children)
  for (const [el, id] of watched) {
    if (now.has(el) && (el as HTMLElement).dataset.id === id) continue
    photos?.unobserve(el)
    watched.delete(el)
    props.store.watchCard(id, false)
  }
  for (const el of now) {
    const id = (el as HTMLElement).dataset.id
    if (!id || watched.has(el)) continue
    watched.set(el, id)
    if (photos) photos.observe(el)
    else props.store.watchCard(id, true)
  }
}

onMounted(() => {
  if (typeof IntersectionObserver !== 'undefined') {
    photos = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const id = watched.get(e.target)
        if (id) props.store.watchCard(id, e.isIntersecting)
      }
    }, { rootMargin: '600px' })
    more = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting) || limit.value >= props.store.shown.value.length) return
      limit.value += STEP
      // Asks again, for a screen so tall that the end is still in view.
      void nextTick(() => { if (sentinel.value) { more?.unobserve(sentinel.value); more?.observe(sentinel.value) } })
    }, { rootMargin: '1200px' })
    if (sentinel.value) more.observe(sentinel.value)
  }
  sync()
})
watch(cards, sync, { flush: 'post' })
watch(() => [props.store.filter.value, props.store.sort.value, props.store.search.value], () => { limit.value = STEP })
onBeforeUnmount(() => {
  photos?.disconnect()
  more?.disconnect()
  for (const id of watched.values()) props.store.watchCard(id, false)
  watched.clear()
})
</script>

<template>
  <div>
    <div ref="grid" class="spec-grid">
      <SpecimenCard
        v-for="r in cards"
        :key="r.id"
        :record="r"
        :thumb="store.thumbUrls.get(r.id)"
        :partner="r.dvPartner ? store.byId.value.get(r.dvPartner) : undefined"
        :alike="r.duplicateGroup ? groupSizes.get(r.duplicateGroup) ?? 0 : 0"
        @open="emit('open', $event)"
      />
    </div>
    <div ref="sentinel" class="spec-grid__end" aria-hidden="true" />
  </div>
</template>

<style scoped>
.spec-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(228px, 1fr));
  gap: var(--space-4);
}
.spec-grid__end {
  height: 1px;
}
@media (max-width: 767px) {
  .spec-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-2);
  }
}
</style>
