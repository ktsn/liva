<script setup lang="ts" generic="Value extends string | number">
defineProps<{ ariaLabel?: string; compact?: boolean }>()

// With no model, the caller controls the native value or checked state and handles DOM events.
const model = defineModel<Value>()
</script>

<template>
  <input
    v-if="model !== undefined"
    v-model="model"
    :aria-label="ariaLabel"
    class="editor-input"
    :class="{ 'compact-control': compact }"
  />
  <input
    v-else
    :aria-label="ariaLabel"
    class="editor-input"
    :class="{ 'compact-control': compact }"
  />
</template>

<style scoped>
@layer common {
  .editor-input {
    font: inherit;
    inline-size: 100%;
    border: 0;
    border-radius: 5px;
    background: transparent;
    padding: 7px;
    color: var(--liva-text);
    accent-color: var(--liva-accent);

    &:focus-visible {
      outline: none;
    }

    &:enabled:is(:hover, :focus) {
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
