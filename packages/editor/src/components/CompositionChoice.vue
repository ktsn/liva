<script setup lang="ts">
import { computed } from 'vue'
import AppButton from './common/AppButton.vue'
import type { Composition, Layer } from '@liva-ui/runtime'

const props = defineProps<{
  layer: Layer
  from: Composition
  value: Composition
  disabled: boolean
}>()
const emit = defineEmits<{ choose: [value: Composition] }>()
const name = computed(() => props.layer.name)
const nodes = computed<(string | boolean)[]>(
  () =>
    props.layer.states?.map((state) => state.name) ?? (props.layer.when ? [false, true] : [true]),
)
const source = computed(() =>
  nodes.value.indexOf(props.from.states[name.value] ?? props.from.layers[name.value]),
)
const target = computed(() => props.value.states[name.value] ?? props.value.layers[name.value])

function choose(value: string | boolean) {
  const { layers, states } = props.value
  emit(
    'choose',
    typeof value === 'boolean'
      ? { layers: { ...layers, [name.value]: value }, states }
      : { layers, states: { ...states, [name.value]: value } },
  )
}

function label(value: string | boolean) {
  return typeof value === 'string' ? value : value ? 'On' : 'Off'
}
</script>

<template>
  <div class="layer">
    <strong>{{ name }}</strong>
    <div class="nodes">
      <div v-for="(node, index) in nodes" :key="String(node)" class="slot">
        <AppButton
          class="node"
          :class="{ current: index === source, destination: node === target && index !== source }"
          :aria-label="name + ' ' + label(node)"
          :aria-pressed="node === target"
          :disabled="disabled || (!layer.when && !layer.states?.length)"
          @click="choose(node)"
        >{{ label(node) }}</AppButton>
        <button
          v-if="index !== source"
          type="button"
          class="route"
          tabindex="-1"
          :disabled="disabled || (!layer.when && !layer.states?.length)"
          :class="{ reverse: index < source, chosen: node === target }"
          :aria-label="'Go to ' + name + ' ' + label(node)"
          :style="
            { '--distance': Math.abs(index - source), '--start': Math.min(source - index, 0) }
          "
          @click="choose(node)"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.layer {
  display: flex;
  gap: 12px;
  align-items: center;
  padding-block: 8px;
  border-block-end: 1px solid var(--liva-border-panel);
}

.layer strong {
  inline-size: 108px;
  overflow-wrap: anywhere;
  flex: none;
}

.nodes {
  display: flex;
  flex: 1;
  min-inline-size: 0;
}

.slot {
  position: relative;
  flex: 1 0 88px;
  display: grid;
  min-inline-size: 0;
  padding: 20px 5px 2px;
}

.node {
  border: 1px solid var(--liva-border-control);
  background: white;
  overflow-wrap: anywhere;

  &.current {
    background: #264238;
    color: white;
    border-color: #264238;
  }

  &.destination {
    border-color: #2377c4;
    background: #eaf4ff;
    color: #194e83;
  }
}

.route {
  background: transparent;
  pointer-events: none;
  cursor: pointer;
  position: absolute;
  inset-inline-start: calc(50% + var(--start) * 100%);
  inline-size: calc(var(--distance)*100%);
  inset-block-end: calc(100% - 20px);
  block-size: 16px;
  border: 0;
  border-block-start: 1px solid currentcolor;
  border-inline: 1px solid currentcolor;
  color: #768692;
  padding: 0;

  &::before {
    content: '';
    position: absolute;
    inset-inline-end: -10px;
    inset-block: -3px 0;
    inline-size: 20px;
    pointer-events: auto;
  }

  &.reverse::before {
    inset-inline: -10px auto;
  }

  &::after {
    content: '';
    position: absolute;
    inset-inline-end: -4px;
    inset-block-end: 0;
    border-inline: 3px solid transparent;
    border-block-start: 5px solid currentcolor;
  }

  &.reverse::after {
    inset-inline: -4px auto;
  }

  &:hover,
  &.chosen {
    color: #1769bd;
  }

  &:disabled {
    opacity: .35;
    cursor: default;
  }
}
</style>
