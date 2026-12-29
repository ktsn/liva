<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue'
import { calculate } from '../property.ts'
import AppInput from './common/AppInput.vue'
import AppSelect from './common/AppSelect.vue'

const props = defineProps<{
  name: string
  axis: { number: number; unit: string; factors: Record<string, number>; position: boolean }
  rotate: boolean
  disabled: boolean
}>()
const emit = defineEmits<{
  input: [value: number]
  commit: [value: number]
  cancel: []
  start: []
}>()
const preferred = ref<string>()
const unit = computed(() =>
  preferred.value !== undefined && Object.hasOwn(props.axis.factors, preferred.value)
    ? preferred.value
    : Object.keys(props.axis.factors)[0],
)
const factor = computed(() => props.axis.factors[unit.value] / props.axis.factors[props.axis.unit])
const amount = computed(() => props.axis.number / factor.value)
const display = computed(() => {
  // Unitless positions use the same empty suffix as fractional ratios.
  if ((!unit.value && !props.axis.position) || ['turn', 'rad', 'em', 'rem'].includes(unit.value)) {
    return Number(amount.value.toFixed(6))
  }

  // Remove conversion noise at the precision used for edits (1.005 × → 100.5%).
  const converted = Number(amount.value.toFixed(10))
  return Number(converted.toFixed(0)) || 0
})
const typed = ref<string>()
let initial = 0
function focus() {
  initial = amount.value
  emit('start')
}
function escape(input: HTMLInputElement) {
  typed.value = undefined
  emit('cancel')
  input.blur()
}

const ring = ref({ x: 0, y: 0, angle: 0, open: false })
let cancel: (() => void) | undefined

function type(input: HTMLInputElement, commit: boolean) {
  typed.value = commit ? undefined : input.value
  const value = calculate(input.value, initial)
  input.setCustomValidity(value === undefined ? 'Enter a finite number or calculation.' : '')
  if (value !== undefined) {
    if (commit) {
      emit('commit', value * factor.value)
    } else {
      emit('input', value * factor.value)
    }
  } else if (commit) {
    input.reportValidity()
    emit('cancel')
  }
}

function start(event: PointerEvent) {
  if (event.button !== 0 || props.disabled) {
    return
  }
  const handle = event.currentTarget as HTMLElement
  const input = handle instanceof HTMLInputElement
  if (input && typed.value !== undefined) {
    return
  }
  event.preventDefault()
  emit('start')
  handle.setPointerCapture(event.pointerId)
  const box = handle.getBoundingClientRect()
  const x = Math.min(innerWidth - 66, Math.max(66, box.left + box.width / 2))
  const y = Math.min(innerHeight - 66, Math.max(66, box.top + box.height / 2))
  const rotation = input && props.rotate
  const origin = amount.value
  const events = new AbortController()
  const { signal } = events
  let previous: number | undefined
  let angle = 0
  let value: number | undefined

  function finish(commit: boolean) {
    events.abort()
    cancel = undefined
    ring.value.open = false
    if (value !== undefined) {
      if (commit) {
        emit('commit', value)
      } else {
        emit('cancel')
      }
    } else if (input && commit) {
      handle.focus()
      handle.select()
    }
  }

  cancel = () => finish(false)
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') {
        finish(false)
      }
    },
    { signal },
  )
  window.addEventListener('blur', cancel, { signal })
  handle.addEventListener('lostpointercapture', cancel, { signal })
  handle.addEventListener('pointerup', () => finish(true), { signal })
  handle.addEventListener(
    'pointermove',
    (e) => {
      const dx = e.clientX - event.clientX
      if (value === undefined && Math.hypot(dx, e.clientY - event.clientY) < 2) {
        return
      }
      const speed = e.shiftKey ? 10 : e.altKey ? 0.1 : 1
      let delta = dx * speed
      if (rotation) {
        const next = Math.atan2(e.clientY - y, e.clientX - x)
        if (previous !== undefined) {
          const diff = next - previous
          angle += Math.atan2(Math.sin(diff), Math.cos(diff)) * speed
        }
        previous = next
        delta = (angle * 180) / Math.PI / props.axis.factors[unit.value]
        ring.value = { x, y, angle: next, open: true }
      }
      value = (origin + delta) * factor.value
      emit('input', value)
    },
    { signal },
  )
}

onScopeDispose(() => cancel?.())
</script>

<template>
  <div class="numeric">
    <span class="name" @pointerdown="start"><slot>{{ name }}</slot></span>
    <div class="field">
      <AppInput
        class="number"
        compact
        :aria-label="name"
        :disabled="disabled"
        :value="typed ?? display"
        :title="name + ' ' + display + unit"
        @pointerdown="start"
        @focus="focus"
        @input="type($event.target as HTMLInputElement, false)"
        @blur="typed !== undefined && type($event.target as HTMLInputElement, true)"
        @keydown.enter="($event.target as HTMLInputElement).blur()"
        @keydown.esc="escape($event.target as HTMLInputElement)"
      />
      <AppSelect
        v-if="Object.keys(axis.factors).length > 1"
        class="unit"
        compact
        :aria-label="name + ' unit'"
        :value="unit"
        @change="preferred = ($event.target as HTMLSelectElement).value"
      >
        <option v-for="(_, u) in axis.factors" :key="u" :value="u">{{
          u === 'deg' ? '°' : u || '×'
        }}</option>
      </AppSelect>
      <span v-else class="unit">{{ unit }}</span>
    </div>
    <Teleport v-if="rotate" to="body">
      <div
        aria-hidden="true"
        class="ring"
        :class="{ open: ring.open }"
        :style="
          { insetInlineStart: ring.x + 'px', insetBlockStart: ring.y + 'px', rotate: ring.angle + 'rad' }
        "
      />
    </Teleport>
  </div>
</template>

<style scoped>
.name,
.number {
  cursor: ew-resize;
  touch-action: none;
  user-select: none;
}

.name {
  overflow-wrap: anywhere;
}

.number {
  padding-inline: 4px;
  background: transparent;
  text-align: end;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;

  &:focus {
    outline: 1px solid var(--liva-focus);
    cursor: text;
    text-overflow: clip;
    user-select: text;
  }
}

.unit {
  padding-inline: 2px;

  &:focus-visible {
    outline: 1px solid var(--liva-focus);
  }
}

.field {
  display: grid;
  grid-column: 2;
  grid-row: 1;
  grid-template-columns: minmax(0, 1fr) 40px;
  border-radius: 5px;
  background: var(--liva-surface-control-hover);
  align-items: center;
}

.numeric {
  display: contents;

  &.axis {
    container-type: inline-size;
    display: grid;
    align-items: center;

    & .field {
      display: contents;
    }

    grid-template-columns: auto minmax(0, 1fr) auto;
    border-radius: 5px;
    background: var(--liva-surface-control-hover);

    & .name {
      padding-inline-start: 6px;
      color: var(--liva-text-muted);
    }

    & select.unit {
      inline-size: 36px;
      text-align-last: end;
    }
  }
}

@container (inline-size < 114px) {
  .numeric.axis {
    & .name {
      padding-inline-start: 3px;
    }

    & .number {
      padding-inline: 1px;
    }

    & select.unit {
      appearance: none;
      inline-size: 20px;
      text-align-last: center;
      cursor: pointer;
    }
  }
}

.ring {
  position: fixed;
  z-index: 100;
  pointer-events: none;
  inline-size: 116px;
  block-size: 116px;
  border: 2px solid currentcolor;
  border-radius: 50%;
  translate: -50% -50%;
  scale: .7;
  opacity: 0;
  transition:
    opacity .16s,
    scale .16s;
  box-shadow: 0 0 0 3px #fff9;

  &.open {
    opacity: 1;
    scale: 1;
  }

  &::after {
    content: '';
    position: absolute;
    inset-inline-end: -5px;
    inset-block-start: calc(50% - 4px);
    inline-size: 8px;
    block-size: 8px;
    border-radius: 50%;
    background: currentcolor;
  }
}
</style>
