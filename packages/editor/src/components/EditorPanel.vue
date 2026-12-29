<script setup lang="ts">
import { historyRows } from '../history.ts'
import AppSelect from './common/AppSelect.vue'
import AppButton from './common/AppButton.vue'
import { computed, onMounted, onScopeDispose, ref, shallowRef, useTemplateRef } from 'vue'
import type { EditorController } from '../controller.ts'
import EditorForm from './EditorForm.vue'

defineOptions({ inheritAttrs: false })

const { controller, scale = 1 } = defineProps<{
  controller: EditorController
  motionsHost?: HTMLElement | null
  surface?: HTMLElement | null
  scale?: number
  timelineHost?: HTMLElement | null
}>()
const summary = useTemplateRef<HTMLElement>('summary')
const instances = useTemplateRef<HTMLUListElement>('instances')
const picking = ref(false)
const disconnectHistory = controller.connectHistory()
const highlight = ref<{ left: number; top: number; width: number; height: number }>()

function show(id?: string) {
  const box = id ? controller.entries.get(id)?.binding.bounds() : undefined
  highlight.value = box && {
    left: box.left * scale,
    top: box.top * scale,
    width: box.width * scale,
    height: box.height * scale,
  }
}

function pick(event: MouseEvent, commit = false) {
  const x = event.offsetX / scale
  const y = event.offsetY / scale
  let hit
  let area = Infinity
  for (const entry of controller.entries.values()) {
    const box = entry.binding.bounds()
    if (
      box &&
      x >= box.left &&
      x <= box.right &&
      y >= box.top &&
      y <= box.bottom &&
      box.width * box.height < area
    ) {
      hit = entry.id
      area = box.width * box.height
    }
  }
  show(hit)
  if (commit && hit) {
    select(hit)
    const index = state.value.entries.findIndex((entry) => entry.id === hit)
    instances.value!.children[index].scrollIntoView({ block: 'nearest' })
    cancelPick()
  }
}

function focusRow(index: number) {
  const button = instances.value!.children[index]?.firstElementChild as
    | HTMLButtonElement
    | undefined
  button?.focus()
}

function cancelPick() {
  picking.value = false
  show()
}

const inspectionVersion = ref(0)

function snapshot() {
  return {
    entries: [...controller.entries.values()].map((entry) => ({
      id: entry.id,
      label: `${entry.label} · ${entry.binding.definition.name}`,
    })),
    history: controller.history,
    selectedId: controller.historical?.id ?? controller.selected?.id ?? '',
    inspection: controller.inspection,
    stale: controller.stale,
    error: controller.errorMessage,
    active: controller.previewActive,
  }
}

// Keep runtime and DOM objects out of Vue's deep reactive proxies.
const state = shallowRef(snapshot())
const rows = computed(() =>
  historyRows(state.value.history).map((runs) => {
    const active = runs.find((group) => group.some((item) => item.id === state.value.selectedId))
    const latest = runs[0]
    const phases = [...new Set(latest.map((item) => item.phase).filter(Boolean))]
    return { latest, active, runs, item: latest[0], phases }
  }),
)

// The controller keeps a removed selection during remounts. Keep the list reachable in the meantime.
const tabStop = computed(() =>
  Math.max(
    0,
    state.value.entries.findIndex((entry) => entry.id === state.value.selectedId),
  ),
)

const unsubscribe = controller.subscribe(() => {
  const next = snapshot()

  if (next.inspection !== state.value.inspection || next.selectedId !== state.value.selectedId) {
    inspectionVersion.value++
  }

  const wasEmpty = !state.value.entries.length
  state.value = next

  if (wasEmpty) {
    selectFirst()
  }
})

function select(id: string, reveal = false) {
  if (controller.selected?.id !== id || (!controller.inspection && controller.errorMessage)) {
    void controller.select(id).catch((error) => controller.report(error))
  }

  if (reveal) {
    controller.revealSelected()
  }
}

// Instances may first appear after an asynchronous route has mounted.
function selectFirst() {
  const first = state.value.entries[0]

  if (
    first &&
    !controller.historical &&
    !controller.entries.has(state.value.selectedId) &&
    !controller.draft.length
  ) {
    select(first.id)
  }
}

function escape(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    if (picking.value) {
      cancelPick()
    } else if (controller.historical && !controller.draft.length) {
      select('')
    }
  }
}

onMounted(() => {
  selectFirst()
  window.addEventListener('keydown', escape)
})

onScopeDispose(() => {
  window.removeEventListener('keydown', escape)
  controller.endPreview()
  unsubscribe()
  disconnectHistory()
})
</script>

<template>
  <section aria-label="Liva motion editor" class="panel">
    <Teleport :to="motionsHost" :disabled="!motionsHost">
      <div>
        <div class="top" data-testid="motions-header"><strong>Motions</strong>
          <AppButton
            aria-label="Pick motion"
            compact
            icon
            title="Pick motion"
            :aria-pressed="picking"
            @click="picking = !picking"
          >
            <svg
              aria-hidden="true"
              fill="none"
              height="16"
              stroke="currentColor"
              stroke-width="1.4"
              viewBox="0 0 16 16"
              width="16"
            ><path d="M6 13H2V2H13V6M7 7L15 10L12 11L11 15Z" /></svg>
          </AppButton></div>
        <ul ref="instances" aria-label="Preview instance" class="instance">
          <li v-for="(entry, index) in state.entries" :key="entry.id">
            <AppButton
              class="motion"
              :aria-pressed="entry.id === state.selectedId"
              :tabindex="index === tabStop ? 0 : -1"
              @pointerenter="show(entry.id)"
              @pointerleave="show()"
              @keydown.up.prevent="focusRow(index - 1)"
              @keydown.down.prevent="focusRow(index + 1)"
              @click="select(entry.id, true)"
            >{{ entry.label }}</AppButton>
          </li>
        </ul>
        <div ref="summary" />
        <section aria-label="History" class="history">
          <strong class="history-title">History</strong>
          <ul class="instance">
            <li
              v-for="{ item, latest, active, runs, phases } in rows"
              :key="item.id"
              class="history-row"
            >
              <AppButton
                class="motion"
                :aria-pressed="!!active"
                @click="select(active === latest ? '' : item.id)"
              >
                <span
                >{{ item.name }}{{ latest.length > 1 ? ' +' + (latest.length - 1) : '' }}</span>
                <span class="component-name">{{ item.label }}</span>
                <span v-if="phases.length" class="direction">{{ phases.join(' + ') }}</span>
              </AppButton>
              <AppSelect
                v-if="runs.length > 1"
                aria-label="Recording"
                class="occurrence"
                compact
                :value="active?.[0].id ?? latest[0].id"
                @change="select(($event.target as HTMLSelectElement).value)"
              >
                <option v-for="(run, index) in runs" :key="run[0].id" :value="run[0].id">
                  {{ index === 0 ? 'Latest' : '#' + (runs.length - index) }} · {{ run.length }} motions
                </option>
              </AppSelect>
            </li>
          </ul>
        </section>
      </div>
    </Teleport>
    <Teleport v-if="surface" :to="surface">
      <button
        v-if="picking"
        type="button"
        aria-label="Select motion under pointer"
        class="picker"
        @pointermove="pick($event)"
        @pointerleave="show()"
        @click="pick($event, true)"
      />
      <div
        v-if="highlight"
        class="highlight"
        data-testid="motion-highlight"
        :style="{
          left: highlight.left + 'px',
          top: highlight.top + 'px',
          width: highlight.width + 'px',
          height: highlight.height + 'px',
        }"
      />
    </Teleport>
    <p v-if="state.error" role="alert">{{ state.error }}</p>
    <EditorForm
      v-if="state.inspection"
      :key="inspectionVersion"
      :inspection="state.inspection"
      :summary-host="summary"
      :controller="controller"
      :timeline-host="timelineHost"
      :active="state.active"
      :stale="state.stale"
    />
  </section>
</template>

<style scoped>
.panel {
  background: var(--liva-surface-panel);
  overflow: auto;
}

.picker,
.highlight {
  position: absolute;
}

.picker {
  inset: 0;
  cursor: crosshair;
  border: 0;
  background: transparent;
}

.highlight {
  pointer-events: none;
  background: #3181dd26;
  outline: 2px solid #2470c5;
  outline-offset: 1px;
}

.instance {
  display: grid;
  row-gap: var(--liva-toolbar-spacing);
  list-style: none;
  padding-inline: 7px;
  padding-block: 0 7px;
  margin: 0;
}

.motion {
  display: block;
  inline-size: 100%;
  padding: 5px;
  text-align: start;
  overflow-wrap: anywhere;
}

.history-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.occurrence {
  max-inline-size: 43%;
  text-overflow: ellipsis;
}

.history {
  border-block-start: 1px solid var(--liva-border-panel);
}

.history-title {
  display: block;
  padding: 10px 12px;
}

.direction {
  color: var(--liva-text-muted);
  font-size: 11px;
}

.component-name {
  display: block;
  color: var(--liva-text-muted);
}

.top {
  padding: 10px 14px;
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
}
</style>
