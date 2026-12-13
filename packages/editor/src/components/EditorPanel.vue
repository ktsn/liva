<script setup lang="ts">
import AppSelect from './common/AppSelect.vue'
import { onMounted, onScopeDispose, ref, shallowRef } from 'vue'
import type { EditorController } from '../controller.ts'
import EditorForm from './EditorForm.vue'

defineOptions({ inheritAttrs: false })

const { controller } = defineProps<{
  controller: EditorController
  timelineHost?: HTMLElement | null
}>()
const inspectionVersion = ref(0)

function snapshot() {
  return {
    entries: [...controller.entries.values()].map((entry) => ({
      id: entry.id,
      label: `${entry.label} · ${entry.binding.definition.name}`,
    })),
    selectedId: controller.selected?.id ?? '',
    inspection: controller.inspection,
    draft: controller.draft,
    message: controller.message,
    stale: controller.stale,
    active: controller.previewActive,
  }
}

// Keep runtime and DOM objects out of Vue's deep reactive proxies.
const state = shallowRef(snapshot())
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
  void controller.select(id).catch((error) => controller.report(error))

  if (reveal) {
    controller.revealSelected()
  }
}

// Instances may first appear after an asynchronous route has mounted.
function selectFirst() {
  const first = state.value.entries[0]

  if (!controller.selected && first) {
    select(first.id)
  }
}

onMounted(selectFirst)

onScopeDispose(() => {
  controller.endPreview()
  unsubscribe()
})
</script>

<template>
  <section aria-label="Liva motion editor" class="panel">
    <div class="top">
      <AppSelect
        class="instance"
        :value="state.selectedId"
        aria-label="Preview instance"
        @change="select(($event.target as HTMLSelectElement).value, true)"
      >
        <option value="">Choose an instance…</option>
        <option v-for="entry in state.entries" :key="entry.id" :value="entry.id">
          {{ entry.label }}
        </option>
      </AppSelect>
    </div>
    <EditorForm
      v-if="state.inspection"
      :key="inspectionVersion"
      :inspection="state.inspection"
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

.instance {
  inline-size: 100%;
}

.top {
  padding: 10px 14px;
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
}
</style>
