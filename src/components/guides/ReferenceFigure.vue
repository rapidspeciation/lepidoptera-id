<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChevronLeft, ChevronRight, ImageOff, Loader2 } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import { creditWithoutLicense, licenseInfo, type ReferencePhoto } from '../../lib/media/refPhotos'

/** One reference source (Field or Museum): label, arrows, one large photo and its full credit. */
const props = defineProps<{
  label: string
  photos: readonly ReferencePhoto[]
  index: number
  loading: boolean
  /** The selected taxon, so a photo of another name (its species, for example) says so. */
  taxon: string
}>()

const emit = defineEmits<{
  (e: 'update:index', index: number): void
  (e: 'open', index: number): void
}>()

const { t } = useI18n()

/** How far each photo has fallen back: 1 = the full file failed, show the thumbnail; 2 = nothing loads. */
const fallback = ref<Record<string, 1 | 2>>({})
watch(() => props.photos, () => { fallback.value = {} })

const photo = computed<ReferencePhoto | null>(() => props.photos[props.index] ?? null)
const src = computed(() => {
  const ph = photo.value
  return ph ? (fallback.value[ph.id] ? ph.thumb : ph.url) : ''
})
const broken = computed(() => Boolean(photo.value && fallback.value[photo.value.id] === 2))
const license = computed(() => (photo.value ? licenseInfo(photo.value) : null))

const viewLabel = computed(() => {
  const view = photo.value?.viewLabel?.toLowerCase()
  if (view === 'dorsal') return t('compare.viewDorsal')
  if (view === 'ventral') return t('compare.viewVentral')
  return ''
})

/** A thumbnail already saved on the device shows at once, behind the larger file while that one loads. */
const savedThumb = computed(() => {
  const ph = photo.value
  if (!ph?.cachedOffline || ph.thumb === ph.url || broken.value) return undefined
  return { backgroundImage: `url(${JSON.stringify(ph.thumb)})` }
})

function step(by: number) {
  const n = props.photos.length
  emit('update:index', (props.index + by + n) % n)
}

function onError(ph: ReferencePhoto) {
  const hadThumb = !fallback.value[ph.id] && ph.thumb !== ph.url
  fallback.value = { ...fallback.value, [ph.id]: hadThumb ? 1 : 2 }
}
</script>

<template>
  <figure class="ref-figure">
    <div class="ref-figure__head">
      <span class="ref-figure__label">{{ label }}</span>
      <span v-if="viewLabel" class="text-meta">{{ viewLabel }}</span>
      <div v-if="photos.length > 1" class="ref-figure__arrows">
        <button
          type="button"
          class="icon-btn"
          :aria-label="`${label}: ${t('compare.previousPhoto')}`"
          @click="step(-1)"
        >
          <ChevronLeft :size="18" :stroke-width="2" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="icon-btn"
          :aria-label="`${label}: ${t('compare.nextPhoto')}`"
          @click="step(1)"
        >
          <ChevronRight :size="18" :stroke-width="2" aria-hidden="true" />
        </button>
        <span class="sr-only" role="status">
          {{ t('compare.photoOfTotal', { current: index + 1, total: photos.length }) }}
        </span>
      </div>
    </div>

    <div v-if="loading || broken || !photo" class="ref-figure__photo ref-figure__photo--empty">
      <template v-if="loading">
        <Loader2 :size="22" :stroke-width="2" class="ref-figure__spin" aria-hidden="true" />
        <span class="text-meta" role="status">{{ t('compare.loadingRef') }}</span>
      </template>
      <template v-else>
        <ImageOff :size="22" :stroke-width="2" aria-hidden="true" />
        <span class="text-meta">{{ t('compare.refUnavailable') }}</span>
      </template>
    </div>
    <button
      v-else
      type="button"
      class="ref-figure__photo"
      :style="savedThumb"
      :aria-label="`${t('compare.openLightbox')}: ${photo.taxon} · ${label}`"
      @click="emit('open', index)"
    >
      <img :key="photo.id" :src="src" :alt="photo.taxon" class="ref-figure__img" @error="onError(photo)" />
    </button>

    <figcaption v-if="photo && !loading" class="ref-figure__credit text-meta">
      <span v-if="photo.taxon !== taxon" class="taxon-italic ref-figure__taxon">{{ photo.taxon }}</span>
      <span class="ref-figure__who">{{ creditWithoutLicense(photo, t('compare.museumCredit')) }}</span>
      <template v-if="license">
        <a v-if="license.url" :href="license.url" target="_blank" rel="noopener noreferrer" class="ref-figure__link">
          {{ license.label ?? t('lightbox.licenseLink') }}
        </a>
        <span v-else>{{ license.label }}</span>
      </template>
      <a v-if="photo.sourceUrl" :href="photo.sourceUrl" target="_blank" rel="noopener noreferrer" class="ref-figure__link">
        {{ t('compare.source') }}
      </a>
    </figcaption>
  </figure>
</template>

<style scoped>
.ref-figure {
  margin: 0;
  min-inline-size: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  background-color: var(--bg-surface);
}

.ref-figure__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0 var(--space-2);
  min-height: calc(var(--touch-target) + 4px);
  padding: 1px 2px 1px var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
}

.ref-figure__label {
  font-size: var(--text-control);
  line-height: var(--lh-control);
  font-weight: 700;
}

.ref-figure__arrows {
  display: flex;
  gap: 2px;
  margin-inline-start: auto;
}

.ref-figure__arrows .icon-btn {
  border-color: transparent;
}

.ref-figure__arrows .icon-btn:hover {
  background-color: var(--bg-recessed);
}

.ref-figure__photo {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: var(--ref-photo-h, 220px);
  padding: 0;
  border: 0;
  overflow: hidden;
  background: var(--bg-recessed) center / contain no-repeat;
  cursor: zoom-in;
}

.ref-figure__photo:focus-visible {
  outline-offset: -3px;
}

.ref-figure__photo--empty {
  flex-direction: column;
  gap: var(--space-2);
  color: var(--ink-muted);
  cursor: default;
}

.ref-figure__img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
  transition: transform var(--motion-fast) ease;
}

@media (hover: hover) and (pointer: fine) {
  .ref-figure__photo:hover .ref-figure__img {
    transform: scale(1.02);
  }
}

.ref-figure__spin {
  color: var(--accent-primary);
  animation: ref-figure-spin 1s linear infinite;
}

@keyframes ref-figure-spin {
  to {
    transform: rotate(360deg);
  }
}

.ref-figure__credit {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0 var(--space-2);
  padding: 2px var(--space-3);
  border-top: 1px solid var(--border-subtle);
  overflow-wrap: anywhere;
}

.ref-figure__credit > * {
  min-inline-size: 0;
}

.ref-figure__taxon {
  flex-basis: 100%;
  padding-block-start: var(--space-1);
  color: var(--ink-primary);
}

.ref-figure__who {
  padding-block: var(--space-1);
}

.ref-figure__credit > .ref-figure__link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: var(--touch-target);
  min-height: var(--touch-target);
  color: var(--semantic-guide);
}
</style>
