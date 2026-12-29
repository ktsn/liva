<script setup lang="ts">
import { useId } from 'vue'
import AppInput from './common/AppInput.vue'

const id = useId()

defineProps<{
  label: string
  name: string
  min: number
  max: number
  step: number
  limit?: number
}>()
const value = defineModel<number>({ required: true })
</script>

<template>
  <div class="parameter">
    <label :for="id">{{ label }}</label>
    <AppInput
      v-model.number="value"
      compact
      type="range"
      :aria-label="label + ' slider'"
      :min="min"
      :max="Math.max(max, value)"
      :step="step"
    />
    <AppInput
      :id="id"
      v-model.number="value"
      class="value"
      compact
      type="number"
      :aria-label="name"
      :min="min"
      :max="limit"
      required
      step="any"
    />
  </div>
</template>

<style scoped>
.parameter {
  display: grid;
  grid-template-columns: 6em minmax(50px, 1fr) 7em;
  align-items: center;
  gap: 4px;
}

.value {
  background: var(--liva-surface-control-hover);

  &:focus {
    outline: 1px solid var(--liva-focus);
  }
}
</style>
