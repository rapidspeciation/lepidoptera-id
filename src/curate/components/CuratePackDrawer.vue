<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { AlertTriangle, Check, Dna, Download, FileText, Mail, Pin, RotateCw, Trash2, X } from 'lucide-vue-next'
import { formatDecimalMb } from '../../i18n'
import { navigateTo, packSnapshot } from '../../lib/appState'
import { useDialogLayer } from '../../lib/ui/focusTrap'
import { useCurateI18n } from '../i18n'
import { CURATE_PACK_IDS, type CuratePackId } from '../pipeline/curatePacks'
import type { CurateStore } from '../store/curateStore'

const props = defineProps<{ store: CurateStore }>()
const emit = defineEmits<{ close: [] }>()
const { c, m, locale } = useCurateI18n()
const { packs } = props.store

const root = ref<HTMLElement | null>(null)
const closeBtn = ref<HTMLElement | null>(null)
const mirrorInput = ref<HTMLInputElement | null>(null)
const { onKeydown } = useDialogLayer(ref(true), () => emit('close'), root, closeBtn)
onMounted(() => void packs.refresh().catch(() => {}))

const ICONS = { curate_attributes: RotateCw, curate_museum_sex: Dna, curate_ocr_envelope: Mail, curate_ocr_pinlabel: Pin }
const mb = (bytes: number) => formatDecimalMb(bytes, locale.value)
const core = computed(() => packSnapshot.value.models)
const working = computed(() => props.store.batch.state !== 'idle')
const size = (id: CuratePackId) => {
  const { installed, missing, total } = packs.states[id]
  if (installed) return mb(total)
  return missing < total ? c('packShared', { size: mb(missing), total: mb(total) }) : c('packSize', { size: mb(missing) })
}
const share = (id: CuratePackId) => {
  const p = packs.states[id].progress
  return p ? Math.min(100, (100 * p.done) / Math.max(1, p.total)) : 0
}
const doing = (id: CuratePackId) => {
  const p = packs.states[id].progress!
  if (p.phase === 'waiting') return c('packWaiting')
  return p.phase === 'verifying' ? c('packVerifying') : `${mb(p.done)} / ${mb(p.total)}`
}

async function install(id: CuratePackId): Promise<void> {
  if (await packs.install(id)) {
    if (props.store.session.value) void props.store.runBatch()
  } else if (packs.states[id].error === 'sourceMissing') void nextTick(() => mirrorInput.value?.focus())
}

const address = ref(packs.mirror.value)
const badAddress = ref(false)
function saveMirror(): void { badAddress.value = !packs.setMirror(address.value) }

/** The dialog takes its own step out of the browser history first, or it would undo the change of page. */
function openCore(): void {
  emit('close')
  setTimeout(() => navigateTo('packs'), 150)
}

let pressed = false
const onDown = (e: PointerEvent) => { pressed = e.target === e.currentTarget }
const onUp = (e: PointerEvent) => { if (pressed && e.target === e.currentTarget) emit('close') }
</script>

<template>
  <Teleport to="body">
    <div class="packs-back" @pointerdown="onDown" @pointerup="onUp" @keydown="onKeydown">
      <div ref="root" class="packs" role="dialog" aria-modal="true" aria-labelledby="curate-packs">
        <div class="packs__head">
          <h2 id="curate-packs" class="text-section">{{ c('modelsTitle') }}</h2>
          <button ref="closeBtn" type="button" class="icon-btn" :aria-label="c('close')" @click="emit('close')"><X :size="20" aria-hidden="true" /></button>
        </div>

        <div class="packs__core card" :class="core.full || core.small ? 'card--ok' : 'card--warn'">
          <span class="packs__text"><strong>{{ c('core') }}</strong><span class="text-meta">{{ c(core.full ? 'coreFull' : core.small ? 'coreSmall' : 'coreNone') }}</span></span>
          <button type="button" class="btn" @click="openCore">{{ c('coreOpen') }}</button>
        </div>

        <ul>
          <li v-for="id in CURATE_PACK_IDS" :key="id" class="packs__item card" :class="{ 'card--ok': packs.states[id].installed, 'card--danger': packs.states[id].error }" :data-pack="id">
            <component :is="ICONS[id]" :size="22" class="packs__icon" aria-hidden="true" />
            <div class="packs__text">
              <strong>{{ m().packName[id] }}</strong>
              <p>{{ m().packWhat[id] }}</p>
              <div v-if="id === 'curate_museum_sex'" class="packs__notes">
                <span class="badge badge--warn">{{ c('provisional') }}</span>
                <span class="badge" :class="core.full ? 'badge--ok' : 'badge--warn'"><component :is="core.full ? Check : AlertTriangle" :size="14" aria-hidden="true" />{{ c('packNeedsFull') }}</span>
              </div>
              <span class="packs__facts text-meta">
                <span>{{ size(id) }}</span>
                <a :href="packs.licenseUrl(id)" target="_blank" rel="noopener"><FileText :size="14" aria-hidden="true" />{{ c('packLicense') }}</a>
              </span>
              <template v-if="packs.states[id].progress">
                <div class="packs__track" role="progressbar" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="Math.round(share(id))" :aria-label="m().packName[id]"><div class="progress-fill" :style="{ width: `${share(id)}%` }" /></div>
                <span class="text-meta packs__num">{{ doing(id) }}</span>
              </template>
              <p v-else-if="packs.states[id].error" class="packs__error" role="alert"><AlertTriangle :size="16" aria-hidden="true" />{{ m().packError[packs.states[id].error!] }}</p>
            </div>
            <div class="packs__do">
              <button v-if="packs.states[id].progress" type="button" class="btn" @click="packs.cancel(id)">{{ c('cancel') }}</button>
              <template v-else-if="packs.states[id].installed">
                <span class="badge badge--ok"><Check :size="14" aria-hidden="true" />{{ c('packInstalled') }}</span>
                <button type="button" class="btn btn--subtle" :disabled="working" :aria-label="`${c('packRemove')}: ${m().packName[id]}`" @click="packs.remove(id)"><Trash2 :size="16" aria-hidden="true" />{{ c('packRemove') }}</button>
              </template>
              <button v-else type="button" class="btn btn--primary" :aria-label="`${c('packInstall')}: ${m().packName[id]}`" @click="install(id)"><Download :size="18" aria-hidden="true" />{{ c('packInstall') }}</button>
            </div>
          </li>
        </ul>

        <form class="packs__mirror" @submit.prevent="saveMirror">
          <label for="curate-mirror"><strong>{{ c('mirror') }}</strong> <span class="text-meta">{{ c('mirrorHint') }}</span></label>
          <div>
            <input id="curate-mirror" ref="mirrorInput" v-model="address" type="text" inputmode="url" spellcheck="false" placeholder="https://" :aria-invalid="badAddress" @input="badAddress = false" />
            <button type="submit" class="btn" :disabled="address.trim() === packs.mirror.value">{{ c('mirrorUse') }}</button>
          </div>
          <p v-if="badAddress" class="packs__error" role="alert"><AlertTriangle :size="16" aria-hidden="true" />{{ c('mirrorBad') }}</p>
        </form>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.packs-back {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  justify-content: flex-end;
  background-color: var(--scrim);
}
.packs {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  width: min(600px, 100%);
  padding: var(--space-3) var(--space-4);
  overflow-y: auto;
  background-color: var(--bg-canvas);
  border-left: 1px solid var(--border-control);
}
.packs__head,
.packs__core {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.packs__core {
  padding: var(--space-2) var(--space-3);
}
.packs ul {
  display: grid;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.packs__item {
  display: flex;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
}
.packs__icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--accent-primary);
}
.packs__text {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 2px;
  align-content: start;
}
.packs__text p {
  margin: 0;
  color: var(--ink-secondary);
  font-size: var(--text-control);
  line-height: var(--lh-control);
}
.packs__notes,
.packs__facts,
.packs__facts a,
.packs .packs__error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1) var(--space-2);
}
.packs__notes {
  margin: 2px 0;
}
.packs__facts {
  justify-content: space-between;
}
.packs__facts a {
  gap: 4px;
  padding: 4px 0;
  color: var(--accent-primary);
}
.packs__track {
  height: 8px;
  border: 1px solid var(--border-control);
  border-radius: 4px;
  background-color: var(--bg-recessed);
  overflow: hidden;
}
.packs__track .progress-fill {
  transition: width var(--motion-fast) linear;
}
.packs__num {
  font-variant-numeric: tabular-nums;
}
.packs .packs__error {
  margin: 0;
  color: var(--semantic-danger);
  font-weight: 600;
}
.packs__do {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--space-2);
}
.packs__mirror div {
  display: flex;
  gap: var(--space-2);
  margin-top: var(--space-1);
}
.packs__mirror input {
  flex: 1;
  min-width: 0;
  min-height: var(--touch-target);
  padding: 0 var(--space-3);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  font: 400 var(--text-control) / var(--lh-control) var(--font-sans);
}
.packs__mirror input[aria-invalid='true'] {
  border-color: var(--semantic-danger);
}
@media (max-width: 480px) {
  .packs__item {
    flex-wrap: wrap;
  }
  .packs__do {
    flex: 1 0 100%;
    flex-direction: row;
    justify-content: flex-end;
  }
}
</style>
