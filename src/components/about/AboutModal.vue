<script setup lang="ts">
import { ref, toRef } from 'vue'
import { ExternalLink, X } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import { useDialogLayer } from '../../lib/ui/focusTrap'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const { t } = useI18n()
const iconUrl = `${import.meta.env.BASE_URL}icons/icon.svg`
const dialogRef = ref<HTMLElement | null>(null)
const closeBtnRef = ref<HTMLButtonElement | null>(null)
let backdropDown = false

/** iNaturalist observation of the CC BY photo the app icon was drawn from. */
const ICON_SOURCES = [
  { photoId: '26210878', author: 'Roger Rittmaster', url: 'https://www.inaturalist.org/observations/17276688' },
]

const { onKeydown } = useDialogLayer(toRef(props, 'open'), () => emit('close'), dialogRef, closeBtnRef)

function onBackdropDown(e: PointerEvent) {
  backdropDown = e.target === e.currentTarget
}
function onBackdropUp(e: PointerEvent) {
  if (backdropDown && e.target === e.currentTarget) emit('close')
  backdropDown = false
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="modal-backdrop"
      @pointerdown="onBackdropDown"
      @pointerup="onBackdropUp"
      @keydown="onKeydown"
    >
      <div
        ref="dialogRef"
        class="about-dialog card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-dialog-title"
      >
        <div class="about-dialog__head">
          <div class="about-brand">
            <img :src="iconUrl" alt="" width="36" height="36" class="about-brand__mark" />
            <div>
              <h2 id="about-dialog-title" class="text-section about-brand__title">
                {{ t('about.heading') }}
              </h2>
              <p class="text-meta" style="margin: 2px 0 0">{{ t('app.subtitle') }}</p>
            </div>
          </div>
          <button
            ref="closeBtnRef"
            type="button"
            class="icon-btn"
            :aria-label="t('install.close')"
            @click="emit('close')"
          >
            <X :size="20" :stroke-width="2" aria-hidden="true" />
          </button>
        </div>

        <div class="about-body">
          <section class="about-section">
            <h3 class="about-section__title">{{ t('about.architectureHeading') }}</h3>
            <p class="about-section__text">{{ t('about.architectureBody') }}</p>
          </section>

          <section class="about-section">
            <h3 class="about-section__title">{{ t('about.privacyHeading') }}</h3>
            <p class="about-section__text">{{ t('about.privacyBody') }}</p>
          </section>

          <section class="about-section">
            <h3 class="about-section__title">{{ t('about.sexCoverageHeading') }}</h3>
            <p class="about-section__text">{{ t('about.sexCoverageBody') }}</p>
          </section>

          <section class="about-section fact-box">
            <h3 class="about-section__title" style="margin-bottom: 6px">{{ t('about.licensesHeading') }}</h3>
            <p class="about-section__text" style="margin-bottom: 12px">
              <strong>{{ t('app.dinov3Notice') }}</strong>
              {{ ' ' }}
              {{ t('about.dinov3FullNotice').replace(/^Built with DINOv3\.\s*/i, '') }}
            </p>
            <div class="about-links">
              <a
                href="./licenses/DINOv3-LICENSE.txt"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn--subtle"
              >
                <span>{{ t('about.viewDinoLicense') }}</span>
                <ExternalLink :size="16" :stroke-width="2" aria-hidden="true" />
              </a>
              <a
                href="./licenses/THIRD-PARTY.txt"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn--subtle"
              >
                <span>{{ t('about.viewThirdParty') }}</span>
                <ExternalLink :size="16" :stroke-width="2" aria-hidden="true" />
              </a>
            </div>
          </section>

          <section class="about-section">
            <h3 class="about-section__title">{{ t('about.iconHeading') }}</h3>
            <p class="about-section__text">
              <em>Greta oto</em>. {{ t('about.iconCredit') }}
            </p>
            <div class="about-links about-icon-links">
              <a
                v-for="src in ICON_SOURCES"
                :key="src.photoId"
                :href="src.url"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn--subtle"
              >
                <span>{{ src.author }} · #{{ src.photoId }}</span>
                <ExternalLink :size="16" :stroke-width="2" aria-hidden="true" />
              </a>
              <a
                href="https://creativecommons.org/licenses/by/4.0/"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn--subtle"
              >
                <span>CC BY 4.0</span>
                <ExternalLink :size="16" :stroke-width="2" aria-hidden="true" />
              </a>
            </div>
          </section>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  background-color: var(--scrim);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
}

.about-dialog {
  width: 100%;
  max-width: 600px;
  max-height: min(88dvh, 720px);
  overflow-y: auto;
  border-radius: var(--radius-dialog);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.about-dialog__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
}

.about-brand {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.about-brand__mark {
  width: 36px;
  height: 36px;
  border-radius: 6px;
}

.about-brand__title {
  color: var(--ink-primary);
}

.about-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.about-section__title {
  font-size: var(--text-control);
  line-height: var(--lh-control);
  font-weight: 700;
  color: var(--ink-primary);
  margin: 0 0 4px;
}

.about-section__text {
  font-size: var(--text-control);
  line-height: var(--lh-body);
  color: var(--ink-secondary);
  margin: 0;
}

.about-icon-links {
  margin-top: var(--space-2);
}

.about-links {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>
