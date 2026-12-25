<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Download, ImageOff } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import { isOnline, navigateTo, packManager } from '../../lib/appState'
import { panelUrl, type NativeGuide, type NativeGuidePanel } from '../../lib/confirmar/nativeGuides'
import type { ConfirmarTaxonomyCard } from '../../lib/taxonomy/confirmarRouter'

/**
 * Language-neutral strip with both species, which opens the guide. The frame has the strip's own 560 x 260
 * proportions, so nothing is cropped and no band is left empty.
 */
const props = defineProps<{ card: ConfirmarTaxonomyCard; src: string; failed: boolean; guide: NativeGuide | null }>()
const emit = defineEmits<{ (e: 'open'): void; (e: 'failed'): void; (e: 'retry'): void }>()

const { t } = useI18n()
const pairName = computed(() => `${props.card.taxonA} vs. ${props.card.taxonB}`)

/** The saved pictures of step 1, both species, when only the preview strip is missing. */
const stepOne = ref<NativeGuidePanel[]>([])
watch(
  () => [props.failed, props.guide],
  async (_now, _before, onCleanup) => {
    let stale = false
    onCleanup(() => { stale = true })
    const { failed, guide } = props
    const saved = failed && guide && (await packManager.guides.isGuideCached(guide.cardId).catch(() => false))
    if (!stale) stepOne.value = saved ? guide.steps[0].panels : []
  },
  { immediate: true },
)
</script>

<template>
  <div v-if="failed && !stepOne.length" class="guide-preview guide-preview--missing">
    <ImageOff :size="22" :stroke-width="2" aria-hidden="true" />
    <span class="text-meta">{{ isOnline ? t('guides.previewFailed') : t('guides.previewNotSaved') }}</span>
    <button v-if="isOnline" type="button" class="btn btn--subtle" @click="emit('retry')">
      {{ t('packs.retry') }}
    </button>
    <button v-else type="button" class="btn btn--subtle" @click="navigateTo('packs')">
      <Download :size="16" :stroke-width="2" aria-hidden="true" />
      <span>{{ t('packs.heading') }}</span>
    </button>
  </div>
  <button
    v-else
    type="button"
    class="guide-preview"
    :aria-label="`${t('guides.openPlate')}: ${pairName}`"
    @click="emit('open')"
  >
    <span v-if="stepOne.length" class="guide-preview__pair">
      <img
        v-for="(panel, i) in stepOne"
        :key="panel.path"
        :src="panelUrl(panel)"
        :alt="i ? '' : pairName"
        class="guide-preview__img"
        loading="lazy"
        @error="stepOne = []"
      />
    </span>
    <img v-else :src="src" :alt="pairName" class="guide-preview__img action-tile__img" loading="lazy" @error="emit('failed')" />
  </button>
</template>

<style scoped>
.guide-preview {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  aspect-ratio: 560 / 260;
  padding: 0;
  border: 0;
  overflow: hidden;
  background-color: var(--bg-recessed);
  cursor: pointer;
}

.guide-preview:focus-visible {
  outline-offset: -3px;
}

.guide-preview--missing {
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-2);
  color: var(--ink-muted);
  text-align: center;
  cursor: default;
}

.guide-preview__pair {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 2px;
  width: 100%;
  height: 100%;
}

.guide-preview__pair .guide-preview__img {
  object-fit: contain;
}

.guide-preview__img {
  min-height: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
</style>
