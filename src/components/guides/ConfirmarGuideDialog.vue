<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Languages, X } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import { navigateTo } from '../../lib/appState'
import { loadNativeGuides, type NativeGuideDoc } from '../../lib/confirmar/nativeGuides'
import { useDialogLayer } from '../../lib/ui/focusTrap'
import ConfirmarNativeGuide from './ConfirmarNativeGuide.vue'

/** Full-screen reading view of one guide. A null `cardId` means closed. */
const props = defineProps<{ cardId: string | null }>()
const emit = defineEmits<{ (e: 'update:card-id', cardId: string | null): void }>()

const { locale, t } = useI18n()

const doc = ref<NativeGuideDoc | null>(null)
async function loadDoc() {
  doc.value ??= await loadNativeGuides().catch(() => null)
}
watch(() => props.cardId, loadDoc, { immediate: true })

const guide = computed(() => (props.cardId ? (doc.value?.guides[props.cardId] ?? null) : null))
/** The same species pair in other regions of Ecuador. */
const siblings = computed(() =>
  guide.value ? Object.values(doc.value!.guides).filter((g) => g.pairId === guide.value!.pairId) : [],
)

/** "Heliconius erato cyrbia" as "H. e. cyrbia": on phones the full names stand right below the title. */
const shortName = (taxon: string) => {
  const words = taxon.split(' ')
  return [...words.slice(0, -1).map((w) => `${w[0]}.`), words[words.length - 1]].join(' ')
}

const dialogRef = ref<HTMLElement | null>(null)
const closeBtnRef = ref<HTMLButtonElement | null>(null)
const isOpen = computed(() => Boolean(props.cardId))
const close = () => emit('update:card-id', null)
const { onKeydown } = useDialogLayer(isOpen, close, dialogRef, closeBtnRef)

/** Closing steps back in history, so the new page is opened only after that step has landed. */
function openPacks() {
  let gone = false
  const go = () => {
    if (gone) return
    gone = true
    window.removeEventListener('popstate', go)
    navigateTo('packs')
  }
  window.addEventListener('popstate', go)
  setTimeout(go, 200)
  close()
}

let backdropDown = false
function onBackdropDown(e: PointerEvent) {
  backdropDown = e.target === e.currentTarget
}
function onBackdropUp(e: PointerEvent) {
  if (backdropDown && e.target === e.currentTarget) close()
  backdropDown = false
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="cardId"
      class="guide-dialog-backdrop"
      @pointerdown="onBackdropDown"
      @pointerup="onBackdropUp"
      @keydown="onKeydown"
    >
      <div
        ref="dialogRef"
        class="guide-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="guide-dialog-title"
      >
        <header class="guide-dialog__head">
          <h2 id="guide-dialog-title" class="guide-dialog__title">
            <template v-if="guide">
              <span class="guide-dialog__names"><span class="taxon-italic">{{ guide.taxonA }}</span> vs. <span class="taxon-italic">{{ guide.taxonB }}</span></span>
              <span class="guide-dialog__names--short"><span class="taxon-italic">{{ shortName(guide.taxonA) }}</span> vs. <span class="taxon-italic">{{ shortName(guide.taxonB) }}</span></span>
            </template>
            <template v-else>{{ t('confirmar.heading') }}</template>
          </h2>
          <button
            type="button"
            class="btn btn--subtle guide-dialog__lang"
            :lang="locale === 'es' ? 'en' : 'es'"
            @click="locale = locale === 'es' ? 'en' : 'es'"
          >
            <Languages :size="16" :stroke-width="2" aria-hidden="true" />
            <span>{{ locale === 'es' ? 'English' : 'Español' }}</span>
          </button>
          <button ref="closeBtnRef" type="button" class="icon-btn" :aria-label="t('nativeGuide.close')" @click="close">
            <X :size="20" :stroke-width="2" aria-hidden="true" />
          </button>
        </header>

        <div class="guide-dialog__body">
          <div v-if="siblings.length > 1" class="guide-dialog__regions" role="group" :aria-label="t('confirmar.regionSwitch')">
            <span class="text-meta guide-dialog__regions-label">{{ t('confirmar.regionSwitch') }}:</span>
            <button
              v-for="s in siblings"
              :key="s.cardId"
              type="button"
              class="region-pill"
              :class="{ 'is-active': s.cardId === cardId }"
              :aria-pressed="s.cardId === cardId"
              @click="emit('update:card-id', s.cardId)"
            >
              {{ s[locale].region }}
            </button>
          </div>
          <ConfirmarNativeGuide
            :key="cardId"
            :card-id="cardId"
            :has-region-switcher="siblings.length > 1"
            @loaded="loadDoc"
            @open-packs="openPacks"
          />
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.guide-dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
  background-color: var(--scrim);
}

.guide-dialog {
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: 1040px;
  max-height: 100%;
  overflow: hidden;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-dialog);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
}

.guide-dialog__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-2) var(--space-2) var(--space-4);
  border-bottom: 1px solid var(--border-subtle);
}

.guide-dialog__title {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: var(--text-body);
  line-height: var(--lh-control);
}

.guide-dialog__names--short {
  display: none;
}

.guide-dialog__body {
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--space-3);
}

.guide-dialog__regions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}

.region-pill {
  min-height: var(--touch-target);
  padding: 6px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font: inherit;
  font-size: var(--text-meta);
  cursor: pointer;
}

.region-pill.is-active {
  border-color: var(--border-control);
  background-color: var(--bg-recessed);
  box-shadow: var(--selected-bar);
  color: var(--accent-primary);
  font-weight: 600;
}

@media (max-width: 639px) {
  .guide-dialog__names {
    display: none;
  }

  .guide-dialog__names--short {
    display: inline;
    font-size: var(--text-control);
  }

  .guide-dialog__regions {
    margin-bottom: var(--space-2);
  }

  .guide-dialog__regions-label {
    flex: 1 1 100%;
  }

  .region-pill {
    flex: 1 1 auto;
  }
}

@media (max-width: 767px) {
  .guide-dialog-backdrop {
    padding: 0;
  }

  .guide-dialog {
    height: 100%;
    border: 0;
    border-radius: 0;
  }

  .guide-dialog__head {
    padding-left: var(--space-3);
  }

  .guide-dialog__body {
    padding: var(--space-2);
  }
}
</style>
