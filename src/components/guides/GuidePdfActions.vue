<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Download, FileDown, Loader2, Share2 } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import { isOnline, packManager, packSnapshot } from '../../lib/appState'
import {
  canSharePdf, downloadFile, exportGuidePdf, sharePreparedPdf, type ExportMode, type PreparedPdf,
} from '../../lib/confirmar/exportGuidePdf'
import { loadNativeGuides } from '../../lib/confirmar/nativeGuides'

/**
 * One row with "Export PDF" and, where the device can share files, "Share PDF". The default slot goes
 * first in the row. Messages stand below it, so the buttons never move.
 */
const props = defineProps<{
  cardId: string
  /** On the small guide cards, the offline note waits until someone asks for a PDF. */
  onCard?: boolean
  /** "PDF" and "Share", where the row is narrow. */
  short?: boolean
}>()
const emit = defineEmits<{ (e: 'open-packs'): void }>()

const { locale, t, fmtMb } = useI18n()

const busy = ref<ExportMode | null>(null)
const message = ref<'offline' | 'failed' | 'saved' | null>(null)
/** Finished, but the phone wants a new tap before it opens the share sheet. */
const ready = ref<PreparedPdf | null>(null)
const shareable = canSharePdf()

/** Offline without the panels, a PDF cannot be drawn. */
const blocked = ref(false)
watch(
  () => [props.cardId, isOnline.value, packSnapshot.value.guides.cachedBytes],
  async (_now, _before, onCleanup) => {
    // A slow answer from before a reconnection must not bring the offline note back.
    let stale = false
    onCleanup(() => { stale = true })
    const missing = !isOnline.value && !(await packManager.guides.isGuideCached(props.cardId).catch(() => false))
    if (stale) return
    blocked.value = missing
    if (!missing && message.value === 'offline') message.value = null
  },
  { immediate: true },
)
let request = 0
watch(() => [props.cardId, locale.value], () => {
  request++
  busy.value = null
  message.value = null
  ready.value = null
})

const showOffline = computed(() => message.value === 'offline' || (blocked.value && !props.onCard))

async function run(mode: ExportMode) {
  if (busy.value) return
  if (ready.value) {
    if (mode === 'share') return shareReady()
    downloadFile(ready.value.file)
    message.value = 'saved'
    return
  }
  if (blocked.value) {
    message.value = 'offline'
    return
  }
  busy.value = mode
  message.value = null
  const current = ++request
  try {
    const doc = await loadNativeGuides()
    const result = await exportGuidePdf(doc.guides[props.cardId], locale.value, mode, {
      online: isOnline.value,
      isGuideCached: packManager.guides.isGuideCached,
    })
    if (current !== request) return
    if (!result.ok) {
      // Back online while the click was still checking the saved files: that answer no longer holds.
      if (result.code === 'offline_uncached') message.value = isOnline.value ? null : 'offline'
      else message.value = 'failed'
    } else if (result.outcome === 'downloaded') message.value = 'saved'
    else if (result.outcome === 'needs_tap') ready.value = result.prepared
  } catch (err) {
    console.warn('Guide PDF export failed', err)
    if (current === request) message.value = 'failed'
  } finally {
    if (current === request) busy.value = null
  }
}

async function shareReady() {
  const prepared = ready.value
  if (!prepared) return
  message.value = null
  const outcome = await sharePreparedPdf(prepared)
  if (ready.value !== prepared) return
  if (outcome === 'shared') ready.value = null
  if (outcome === 'failed') {
    ready.value = null
    downloadFile(prepared.file)
    message.value = 'saved'
  }
}
</script>

<template>
  <div class="pdf-actions" :class="{ 'pdf-actions--card': onCard }">
    <div class="pdf-actions__row">
      <slot />
      <button
        type="button"
        class="btn btn--subtle pdf-export-btn"
        :aria-label="t('nativeGuide.exportPdf')"
        :aria-disabled="blocked || Boolean(busy)"
        :aria-busy="busy === 'download'"
        @click="run('download')"
      >
        <Loader2 v-if="busy === 'download'" :size="16" class="pdf-spin" aria-hidden="true" />
        <FileDown v-else :size="16" :stroke-width="2" aria-hidden="true" />
        <span>{{ short ? t('nativeGuide.pdfShort') : t('nativeGuide.exportPdf') }}</span>
      </button>
      <button
        v-if="shareable"
        type="button"
        class="btn btn--subtle pdf-share-btn"
        :aria-label="t('nativeGuide.sharePdf')"
        :title="t('nativeGuide.sharePdf')"
        :aria-disabled="blocked || Boolean(busy)"
        :aria-busy="busy === 'share'"
        @click="run('share')"
      >
        <Loader2 v-if="busy === 'share'" :size="16" class="pdf-spin" aria-hidden="true" />
        <Share2 v-else :size="16" :stroke-width="2" aria-hidden="true" />
        <span class="pdf-share-btn__label">{{ short ? t('nativeGuide.shareShort') : t('nativeGuide.sharePdf') }}</span>
      </button>
    </div>
    <div v-if="showOffline || message || ready" class="pdf-message text-meta" role="status">
      <template v-if="showOffline">
        <span>{{ t('nativeGuide.pdfOffline', { size: fmtMb(packSnapshot.guides.totalBytes) }) }}</span>
        <button type="button" class="btn btn--subtle" @click="emit('open-packs')">
          <Download :size="16" :stroke-width="2" aria-hidden="true" />
          <span>{{ t('packs.heading') }}</span>
        </button>
      </template>
      <span v-else-if="message">{{ message === 'saved' ? t('nativeGuide.pdfSaved') : t('nativeGuide.pdfFailed') }}</span>
      <button v-if="ready" type="button" class="btn pdf-ready-btn" @click="shareReady">
        <Share2 :size="16" :stroke-width="2" aria-hidden="true" />
        <span>{{ t('nativeGuide.pdfReady') }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.pdf-actions {
  container: pdf-actions / inline-size;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--space-2);
}

/* Beside the credits, the group is as wide as its buttons and the messages stay below them. */
.pdf-actions:not(.pdf-actions--card) {
  container-type: normal;
  align-items: flex-end;
  max-width: 340px;
}

.pdf-actions__row {
  display: flex;
  gap: 6px;
}

.pdf-actions .btn {
  white-space: nowrap;
}

.pdf-actions--card .pdf-actions__row > :slotted(.btn),
.pdf-actions--card .pdf-actions__row > .btn {
  gap: 6px;
  padding-inline: 10px;
  font-size: var(--text-meta);
}

.btn[aria-disabled='true'] {
  color: var(--ink-muted);
  cursor: not-allowed;
}

.pdf-message {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: var(--space-2);
  text-align: right;
}

.pdf-ready-btn {
  border-color: var(--accent-primary);
  color: var(--accent-primary);
  font-weight: 600;
}

/* Three buttons on a narrow card: the share icon stands alone */
@container pdf-actions (max-width: 309px) {
  .pdf-share-btn__label {
    display: none;
  }
}

.pdf-spin {
  animation: pdf-spin 0.9s linear infinite;
}

@keyframes pdf-spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .pdf-spin { animation: none; }
}
</style>
