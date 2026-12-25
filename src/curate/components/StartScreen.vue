<script setup lang="ts">
import { ref } from 'vue'
import { Boxes, ChevronRight, FlaskConical, FolderOpen, ImagePlus, Trash2 } from 'lucide-vue-next'
import { useCurateI18n } from '../i18n'
import { canPickFolder, filesFromDrop, filesFromInput, type OpenedFolder } from '../io/folderAccess'
import type { CurateSession } from '../types'

defineProps<{ saved: readonly CurateSession[]; busy: boolean }>()
const emit = defineEmits<{ pick: []; files: [src: OpenedFolder]; demo: []; models: []; resume: [s: CurateSession]; remove: [id: string]; fail: [] }>()
const { c, countPhotos, day, n } = useCurateI18n()

const folderInput = ref<HTMLInputElement | null>(null)
const over = ref(false)
const asking = ref<string | null>(null)

function choose(): void {
  if (canPickFolder()) emit('pick')
  else folderInput.value?.click()
}
function onInput(e: Event): void {
  const input = e.target as HTMLInputElement
  if (input.files?.length) emit('files', filesFromInput(input.files))
  input.value = ''
}
async function onDrop(e: DragEvent): Promise<void> {
  over.value = false
  if (!e.dataTransfer) return
  try { emit('files', await filesFromDrop(e.dataTransfer)) } catch { emit('fail') }
}
const nameOf = (s: CurateSession) => s.name || c('untitled')
</script>

<template>
  <div class="start">
    <section class="start__main">
      <h1 class="text-title">{{ c('title') }}</h1>
      <p class="start__intro">{{ c('intro') }}</p>
      <div
        class="start__drop" :class="{ 'is-over': over }"
        @dragenter.prevent="over = true" @dragover.prevent="over = true" @dragleave.self="over = false" @drop.prevent="onDrop"
      >
        <ImagePlus :size="40" :stroke-width="1.5" class="start__icon" aria-hidden="true" />
        <p class="start__cue">{{ busy ? c('opening') : c('dropHere') }}</p>
        <button type="button" class="btn btn--primary" :disabled="busy" @click="choose"><FolderOpen :size="20" aria-hidden="true" />{{ c('chooseFolder') }}</button>
        <p class="text-meta start__formats">{{ c('dropFormats') }}</p>
        <input ref="folderInput" type="file" webkitdirectory multiple hidden @change="onInput" />
      </div>
      <div class="start__more">
        <button type="button" class="btn start__demo" :disabled="busy" @click="emit('demo')"><FlaskConical :size="18" aria-hidden="true" />{{ c('loadDemo') }}</button>
        <button type="button" class="btn" @click="emit('models')"><Boxes :size="18" aria-hidden="true" />{{ c('models') }}</button>
      </div>
    </section>

    <section class="card start__saved">
      <h2 class="text-section">{{ c('savedSessions') }}</h2>
      <p v-if="!saved.length" class="start__none">{{ c('noSaved') }}</p>
      <ul v-else>
        <li v-for="s in saved" :key="s.id" class="start__session action-tile">
          <div v-if="asking === s.id" class="start__ask">
            <p>{{ c('deleteConfirm', { name: nameOf(s) }) }}</p>
            <button type="button" class="btn btn--danger" @click="asking = null; emit('remove', s.id)">{{ c('deleteYes') }}</button>
            <button type="button" class="btn" @click="asking = null">{{ c('cancel') }}</button>
          </div>
          <template v-else>
            <button type="button" class="start__open" :aria-label="c('openSaved', { name: nameOf(s) })" @click="emit('resume', s)">
              <FolderOpen :size="22" aria-hidden="true" />
              <span class="start__text">
                <strong>{{ nameOf(s) }}</strong>
                <span class="text-meta">{{ s.reviewed ? c('savedReviewed', { done: n(s.reviewed), total: n(s.total) }) : countPhotos(s.total) }} · {{ day(s.updatedAt) }}</span>
                <span class="start__bar" aria-hidden="true"><span class="progress-fill" :style="{ width: `${(100 * s.reviewed) / Math.max(1, s.total)}%` }" /></span>
              </span>
              <ChevronRight :size="20" aria-hidden="true" />
            </button>
            <button type="button" class="icon-btn start__delete" :aria-label="c('deleteSaved', { name: nameOf(s) })" :title="c('deleteSaved', { name: nameOf(s) })" @click="asking = s.id"><Trash2 :size="18" aria-hidden="true" /></button>
          </template>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.start {
  display: grid;
  grid-template-columns: minmax(0, 1.6fr) minmax(300px, 1fr);
  gap: var(--space-5);
  max-width: 1120px;
  margin: 0 auto;
  padding-top: var(--space-5);
  align-items: start;
}
.start__intro {
  margin: var(--space-2) 0 var(--space-4);
  max-width: 62ch;
  color: var(--ink-secondary);
}
.start__drop {
  display: grid;
  justify-items: center;
  gap: var(--space-3);
  padding: var(--space-6) var(--space-4);
  border: 2px dashed var(--border-control);
  border-radius: var(--radius-dialog);
  background-color: var(--bg-surface);
  text-align: center;
}
.start__drop.is-over {
  border-color: var(--accent-primary);
  background-color: var(--bg-recessed);
}
.start__icon {
  color: var(--accent-primary);
}
.start__drop.is-over > * {
  pointer-events: none;
}
.start__cue,
.start__formats {
  margin: 0;
}
.start__cue {
  font-size: var(--text-section);
  line-height: var(--lh-section);
  font-weight: 600;
}
.start__more {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
.start__demo {
  flex: 1 1 auto;
}
.start__none {
  margin: var(--space-2) 0 0;
  color: var(--ink-secondary);
}
.start__saved ul {
  display: grid;
  gap: var(--space-2);
  margin: var(--space-3) 0 0;
  padding: 0;
  list-style: none;
}
.start__session {
  display: flex;
  align-items: center;
  overflow: hidden;
}
.start__open {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 0;
  background: none;
  color: var(--ink-primary);
  font: 400 var(--text-control) / var(--lh-control) var(--font-sans);
  text-align: left;
  cursor: pointer;
}
.start__open > svg {
  flex-shrink: 0;
  color: var(--accent-primary);
}
.start__text {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 4px;
}
.start__text strong {
  overflow-wrap: anywhere;
}
.start__bar {
  height: 4px;
  border-radius: 2px;
  background-color: var(--bg-recessed);
  overflow: hidden;
}
.start__bar .progress-fill {
  display: block;
}
.start__delete {
  margin-right: var(--space-2);
  border-color: transparent;
  color: var(--ink-muted);
}
.start__delete:hover {
  color: var(--semantic-danger);
}
.start__ask {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding: var(--space-3);
}
.start__ask p {
  flex-basis: 100%;
  margin: 0;
}
@media (max-width: 999px) {
  .start {
    grid-template-columns: minmax(0, 1fr);
    padding-top: var(--space-3);
  }
}
</style>
