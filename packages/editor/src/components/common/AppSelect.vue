<script setup lang="ts" generic="Value extends string | number">
defineProps<{ ariaLabel?: string; compact?: boolean }>()

// With no model, the caller supplies the native value and handles the change event.
const model = defineModel<Value>()
</script>

<template>
  <select
    v-if="model !== undefined"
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
