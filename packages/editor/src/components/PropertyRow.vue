<script setup lang="ts">
import { computed, useId, onScopeDispose, ref, watch } from 'vue'
import AppInput from './common/AppInput.vue'
import AppButton from './common/AppButton.vue'
import NumericValue from './NumericValue.vue'
import { numericProperty, propertyAt, variableReferences } from '../property.ts'
import type { TimelineTrack } from '../timeline.ts'
import type { TrackProvenance } from '../provenance.ts'
import type { Edit } from '../communication/protocol.ts'

const props = defineProps<{
  track: TimelineTrack
  movement?: string
  source: TrackProvenance
  time: number
  element?: HTMLElement
  active: boolean
  selectedOffset?: number
  selected: boolean
}>()
const emit = defineEmits<{
  edit: [edits: Edit[]]
  seek: [time: number]
  select: []
  variable: [path: string]
}>()

const id = useId()
const point = computed(() =>
  propertyAt(props.track, props.source, props.time, props.selectedOffset),
)
const name = computed(() => props.track.property)
const value = computed(() => {
  const { evaluated } = point.value
  if (props.movement) {
    return props.movement
  }
  if (evaluated !== undefined) {
    return evaluated
  }
  if (props.active && props.element) {
    return getComputedStyle(props.element).getPropertyValue(name.value)
  }
  return props.track.fromValue ?? ''
})
const sourceText = computed(() => point.value.existing?.text ?? value.value)
const expression = computed(() => sourceText.value.includes('${'))
const draft = ref<string>()
const editing = computed(() => draft.value !== undefined)
const linked = ref(true)
const preview = ref<string>()
const axes = computed(() => numericProperty(name.value, value.value, props.element))
const shown = computed(() =>
  preview.value ? numericProperty(name.value, preview.value, props.element) : axes.value,
)
const color = computed(() => {
  if (!name.value.endsWith('color') || !CSS.supports('color', value.value)) {
    return undefined
  }
  const context = document.createElement('canvas').getContext('2d')!
  context.fillStyle = value.value
  context.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data
  const hex = '#' + [r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')
  return { hex, alpha: a.toString(16).padStart(2, '0') }
})

function inputValue(event: Event) {
  const text = (event.target as HTMLInputElement).value
  return color.value && color.value.alpha !== 'ff' ? text + color.value.alpha : text
}

const variables = computed(() => {
  const path = point.value.existing?.path ?? props.source.frameDestination
  return path && (expression.value || editing.value)
    ? [...variableReferences(props.source.fields, path, draft.value ?? sourceText.value)]
    : []
})
let animation: Animation | undefined

function clear() {
  animation?.cancel()
  preview.value = undefined
}

watch([() => props.time, sourceText], () => {
  draft.value = undefined
  clear()
})
onScopeDispose(clear)

function live(text: string) {
  clear()
  preview.value = text
  if (props.element) {
    const property = name.value.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
    animation = props.element.animate([{ [property]: text }, { [property]: text }], {
      fill: 'both',
      duration: 1,
    })
  }
}

function save(text: string) {
  clear()
  draft.value = undefined
  emit('edit', point.value.change(text))
}

function number(index: number, next: number, commit: boolean) {
  const parts = axes.value!
  if (name.value === 'opacity') {
    next = Math.max(0, Math.min(next, 1 / parts[index].factors[parts[index].unit]))
  }
  const text = parts
    .map((axis, i) => {
      let result = axis.number
      if (i === index) {
        result = next
      } else if (name.value === 'scale' && linked.value && parts[index].number !== 0) {
        result *= next / parts[index].number
      }
      return Number(result.toFixed(10)) + axis.unit
    })
    .join(' ')
  if (commit) {
    save(text)
  } else {
    live(text)
  }
}

function toggle() {
  emit('edit', point.value.toggle(value.value))
}

const action = computed(() =>
  point.value.fixed
    ? 'Add endpoint keys'
    : point.value.frame
      ? 'Delete current key'
      : 'Add current key',
)
</script>

<template>
  <div class="property" :class="{ selected }" :data-property="name" @focusin="emit('select')">
    <div class="row">
      <div class="fields">
        <template v-if="expression || editing">
          <span>{{ name }}</span> <output :aria-label="name + ' result'">{{ value }}</output>
        </template>
        <template v-else-if="axes">
          <NumericValue
            v-for="(axis, i) in shown"
            :key="i"
            :name="name + (axes.length === 1 ? '' : i ? ' Y' : ' X')"
            :axis="axis"
            :disabled="!point.editable"
            :rotate="name === 'rotate'"
            @start="emit('select')"
            @input="number(i, $event, false)"
            @commit="number(i, $event, true)"
            @cancel="clear"
          />
          <AppButton
            v-if="name === 'scale'"
            compact
            :aria-pressed="linked"
            @click="linked = !linked"
          >Link axes</AppButton>
        </template>
        <label v-else class="plain" :for="id">{{ name }}
          <AppInput
            :id="id"
            compact
            :type="color ? 'color' : 'text'"
            :aria-label="name"
            :value="color?.hex ?? value"
            :disabled="!point.editable"
            @input="live(inputValue($event))"
            @change="save(inputValue($event))"
          />
        </label>
      </div>
      <AppButton
        compact
        icon
        :aria-label="name + ' expression'"
        :aria-pressed="editing || expression"
        :disabled="!point.editable"
        @click="draft = editing ? undefined : sourceText"
      >ƒx</AppButton>
      <AppButton
        compact
        icon
        :class="{ hidden: point.fixed }"
        :disabled="point.previous === undefined"
        :aria-label="name + ' previous key'"
        @click="emit('seek', point.previous!)"
      >‹</AppButton>
      <AppButton
        compact
        icon
        :aria-label="action + ' ' + name"
        :title="point.shadowed
          ? 'This expression resolves to a different variable here.'
          : point.frame && !point.enabled
            ? 'A style track requires its destination'
            : action"
        :disabled="!point.enabled || editing"
        @click="toggle"
      >
        <span class="diamond" :class="{ fixed: point.fixed, filled: point.frame }" />
      </AppButton>
      <AppButton
        compact
        icon
        :class="{ hidden: point.fixed }"
        :disabled="point.next === undefined"
        :aria-label="name + ' next key'"
        @click="emit('seek', point.next!)"
      >›</AppButton>
      <AppButton
        compact
        icon
        :aria-label="'Reset ' + name"
        :disabled="!point.editable || expression || editing"
        @click="
          save(
            name === 'scale' || name === 'opacity'
              ? '1'
              : name === 'rotate'
                ? '0deg'
                : color
                  ? '#000000'
                  : '0px',
          )
        "
      >↺</AppButton>
    </div>
    <div class="formula" :class="{ open: expression || editing }" :inert="!expression && !editing">
      <div>
        <Transition name="expression"><form v-if="editing" @submit.prevent="save(draft!)">
            <AppInput
              v-model="draft"
              :aria-label="name + ' source expression'"
              required
              @keydown.esc="draft = undefined"
            />
            <AppButton compact type="submit">Apply</AppButton><AppButton
              compact
              @click="draft = undefined"
            >Cancel</AppButton>
          </form></Transition>
        <code v-if="expression && !editing">{{ sourceText }}</code>
        <AppButton
          v-for="[key,path] in variables"
          :key="path"
          compact
          :aria-label="'Go to ' + key"
          @click="emit('variable', path)"
        >{{ key }}</AppButton>
        <AppButton v-if="expression" compact @click="save(value)">Use value</AppButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.property {
  padding: 4px;
  border-radius: 6px;

  &.selected {
    background: var(--liva-surface-control-hover);
  }
}

.row {
  display: grid;
  grid-template-columns: minmax(150px,1fr) repeat(5,24px);
  align-items: center;
}

.plain {
  display: grid;
  grid-template-columns: 1fr 1fr;
  align-items: center;
  margin: 0;
  overflow-wrap: anywhere;
}

.fields {
  overflow-wrap: anywhere;
}

.hidden {
  visibility: hidden;
}

.diamond {
  inline-size: 11px;
  block-size: 11px;
  rotate: 45deg;
  border: 1.5px solid currentcolor;

  &.fixed {
    border-style: dashed;
  }

  &.filled {
    background: currentcolor;
  }
}

.expression-leave-active {
  transition: opacity .18s;
}

.expression-leave-to {
  opacity: 0;
}

.formula {
  display: grid;
  grid-template-rows: 0fr;
  visibility: hidden;
  transition:
    grid-template-rows .18s,
    visibility 0s .18s;

  &.open {
    grid-template-rows: 1fr;
    visibility: visible;
    transition: grid-template-rows .18s;
  }

  &>div {
    overflow: hidden;
    overflow-wrap: anywhere;
  }
}
</style>
