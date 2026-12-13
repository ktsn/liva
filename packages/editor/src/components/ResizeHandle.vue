<script setup lang="ts">
import AppButton from './common/AppButton.vue'
const { axis } = defineProps<{ axis: 'x' | 'y' | 'both' }>()
const emit = defineEmits<{ start: []; move: [x: number, y: number] }>()
let startX = 0
let startY = 0

function start(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary) {
    return
  }

  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  startX = event.clientX
  startY = event.clientY
  emit('start')
}

function move(event: PointerEvent) {
  const handle = event.currentTarget as HTMLElement

  if (!handle.hasPointerCapture(event.pointerId)) {
    return
  }

  emit('move', axis === 'y' ? 0 : event.clientX - startX, axis === 'x' ? 0 : event.clientY - startY)
}

function step(event: KeyboardEvent) {
  const x =
    axis !== 'y' ? Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft') : 0
  const y = axis !== 'x' ? Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp') : 0

  if (!x && !y) {
    return
  }

  event.preventDefault()
  emit('start')
  // Two display pixels still move a whole CSS pixel at 200% zoom.
  emit('move', x * 2, y * 2)
}
</script>

<template>
  <AppButton
    class="handle"
    type="button"
    :class="axis"
    @pointerdown="start"
    @pointermove="move"
    @keydown="step"
  />
</template>

<style scoped>
.handle {
  display: grid;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: var(--liva-border-panel);
  touch-action: none;

  &.x {
    cursor: ew-resize;
  }

  &.y {
    cursor: ns-resize;
  }

  &.both {
    cursor: nwse-resize;
  }

  &:hover,
  &:focus-visible,
  &:active {
    background: var(--liva-accent);
  }
}
</style>
