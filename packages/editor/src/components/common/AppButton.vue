<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  compact?: boolean
  icon?: boolean
  type?: 'button' | 'submit'
}>()

const buttonType = computed(() => props.type ?? 'button')
</script>

<template>
  <button
    class="editor-button"
    :class="{ 'compact-control': compact, 'icon-button': icon }"
    :type="buttonType"
  >
    <slot />
  </button>
</template>

<style scoped>
/* Keep specialized controls such as resize handles above the button defaults. */
@layer common {
  .editor-button {
    font: inherit;
    cursor: pointer;
    border: 0;
    border-radius: 6px;
    padding: 7px 10px;
    background: transparent;
    color: var(--liva-text);

    &:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    &:focus-visible {
      outline: 2px solid var(--liva-focus);
      outline-offset: 2px;
    }

    &:enabled:hover {
      background: var(--liva-surface-control-hover);
    }

    &:enabled:active,
    &:enabled[aria-pressed='true'] {
      background: var(--liva-surface-control-active);
    }

    &.compact-control {
      block-size: var(--liva-compact-control-size);
      padding-block: 0;
    }
  }

  .icon-button {
    display: grid;
    place-items: center;
    inline-size: 34px;
    block-size: 34px;
    padding: 0;

    &.compact-control {
      inline-size: var(--liva-compact-control-size);
    }
  }
}
</style>
