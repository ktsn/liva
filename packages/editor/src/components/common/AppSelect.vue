<script setup lang="ts" generic="Value extends string | number">
import { computed } from 'vue'

defineProps<{ ariaLabel?: string; compact?: boolean }>()

// With no model, the caller supplies the native value and handles the change event.
const model = defineModel<Value>()
const hasModel = computed(() => model.value !== undefined)
</script>

<template>
  <select
    v-if="hasModel"
    v-model="model"
    :aria-label="ariaLabel"
    class="editor-select"
    :class="{ 'compact-control': compact }"
  >
    <slot />
  </select>
  <select
    v-else
    :aria-label="ariaLabel"
    class="editor-select"
    :class="{ 'compact-control': compact }"
  >
    <slot />
  </select>
</template>

<style scoped>
@layer common {
  .editor-select {
    font: inherit;
    inline-size: 100%;
    border: 0;
    border-radius: 5px;
    background: transparent;
    padding: 7px;
    color: var(--liva-text);

    &:focus-visible {
      outline: none;
    }

    &:enabled:is(:hover, :focus, :open) {
      background: var(--liva-surface-control-hover);
    }

    &:enabled:active,
    &:enabled:focus-visible {
      background: var(--liva-surface-control-active);
    }

    &.compact-control {
      block-size: var(--liva-compact-control-size);
      padding-block: 0;
    }
  }
}
</style>
