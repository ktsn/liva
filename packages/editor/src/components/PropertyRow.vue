<script setup lang="ts">
import { computed, useId, onScopeDispose, ref, useTemplateRef, watch } from 'vue'
import AppInput from './common/AppInput.vue'
import AppButton from './common/AppButton.vue'
import NumericValue from './NumericValue.vue'
import { numericProperty, propertyAt, variableReferences } from '../property.ts'
import type { TimelineTrack } from '../timeline.ts'
import type { TrackProvenance } from '../provenance.ts'
import type { Edit } from '../communication/protocol.ts'

const props = defineProps<{
  track: TimelineTrack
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
const expressionButton = useTemplateRef('expressionButton')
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

const editPath = computed(() =>
  point.value.editable ? (point.value.existing?.path ?? props.source.frameDestination) : undefined,
)
// Only the open editor reads this list. A destination change closes it before rendering.
const variables = computed(() => [
  ...variableReferences(props.source.fields, editPath.value!, draft.value!),
])
let animation: Animation | undefined

function clear() {
  animation?.cancel()
  preview.value = undefined
}

watch([() => props.time, sourceText, editPath], () => {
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
  if (editing.value) {
    closeExpression()
  }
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

function closeExpression() {
  draft.value = undefined
  expressionButton.value!.$el.focus()
}

function revealExpression(panel: Element) {
  if (panel.matches(':focus-within')) {
    panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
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
      <template v-if="expression || editing">
        <span>{{ name }}</span> <output
          class="result"
          :title="value"
          :aria-label="name + ' result'"
        >{{ value }}</output>
      </template>
      <template v-else-if="axes">
        <span v-if="axes.length > 1">{{ name }}</span>
        <div class="values" :class="{ paired: axes.length > 1 }">
          <NumericValue
            v-for="(axis, i) in shown"
            :key="i"
            :class="{ axis: axes.length > 1 }"
            :name="name + (axes.length === 1 ? '' : i ? ' Y' : ' X')"
            :axis="axis"
            :disabled="!point.editable"
            :rotate="name === 'rotate'"
            @start="emit('select')"
            @input="number(i, $event, false)"
            @commit="number(i, $event, true)"
            @cancel="clear"
          >{{ axes.length === 1 ? name : i ? 'Y' : 'X' }}</NumericValue>
        </div>
        <AppButton
          v-if="name === 'scale'"
          aria-label="Link axes"
          class="link"
          compact
          icon
          title="Link axes"
          :aria-pressed="linked"
          @click="linked = !linked"
        >
          <svg
            aria-hidden="true"
            fill="none"
            height="16"
            stroke="currentColor"
            stroke-linecap="round"
            stroke-width="1.4"
            viewBox="0 0 16 16"
            width="16"
          >
            <path d="M6 5H4a3 3 0 0 0 0 6h2M10 5h2a3 3 0 0 1 0 6h-2" />
            <path v-if="linked" d="M5 8h6" />
          </svg>
        </AppButton>
      </template>
      <label v-else class="plain" :for="id">{{ name }}
        <AppInput
          :id="id"
          class="value"
          compact
          :type="color ? 'color' : 'text'"
          :aria-label="name"
          :value="color?.hex ?? value"
          :disabled="!point.editable"
          @input="live(inputValue($event))"
          @change="save(inputValue($event))"
        />
      </label>
      <AppButton
        ref="expressionButton"
        class="expression-button"
        compact
        icon
        :aria-label="name + ' expression'"
        :aria-expanded="editing"
        :title="expression ? sourceText : 'Edit expression'"
        :class="{ active: expression || editing }"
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
    </div>
    <Transition
      name="expression"
      @enter="(panel) => panel.querySelector('input')!.focus({ preventScroll: true })"
      @after-enter="revealExpression"
      @before-leave="(panel) => panel.setAttribute('inert', '')"
    >
      <div v-if="editing" class="formula">
        <div class="content">
          <form class="editor" @submit.prevent="save(draft!)">
            <AppInput
              v-model="draft"
              class="source"
              :aria-label="name + ' source expression'"
              required
              @keydown.esc="closeExpression"
            />
            <div v-if="variables.length" class="variables">
              <AppButton
                v-for="[key, path] in variables"
                :key="path"
                class="variable"
                compact
                :aria-label="'Go to ' + key"
                @click="emit('variable', path)"
              >{{ key }} ↗</AppButton>
            </div>
            <div class="actions">
              <AppButton v-if="expression" class="convert" compact @click="save(value)"
              >Use value</AppButton>
              <AppButton class="cancel" compact @click="closeExpression">Cancel</AppButton>
              <AppButton class="apply" compact type="submit">Apply</AppButton>
            </div>
          </form>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.property {
  padding: 4px;
  border-radius: 6px;
  overflow-wrap: anywhere;

  &.selected {
    background: var(--liva-surface-control-hover);
  }
}

.row {
  display: grid;
  grid-template-columns: minmax(56px, max-content) minmax(100px, 1fr) calc(var(--liva-compact-control-size) + 4px) auto repeat(3, 24px);
  align-items: center;
}

.expression-button {
  grid-column: 4;
  margin-inline: 4px 2px;

  &.active {
    color: var(--liva-surface-input);
    background: var(--liva-accent);
  }
}

.plain {
  color: inherit;
  font: inherit;
  margin: 0;
}

.plain,
.values {
  display: contents;
}

.result,
.value,
.paired {
  grid-column: 2;
  grid-row: 1;
  min-block-size: var(--liva-compact-control-size);
}

.result {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  line-height: var(--liva-compact-control-size);
  font-variant-numeric: tabular-nums;
  color: var(--liva-text-muted);
}

.paired {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
}

.link {
  grid-column: 3;
  justify-self: end;

  &[aria-pressed='true'] {
    color: var(--liva-surface-input);
    background: var(--liva-accent);
  }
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

.editor {
  display: grid;
  gap: 6px;
  padding: 6px 4px 4px;
}

.source {
  min-inline-size: 0;
  background: var(--liva-surface-input);
  border: 1px solid var(--liva-border-control);
  font-family: monospace;

  &:focus {
    outline: 2px solid var(--liva-focus);
  }
}

.variables,
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.actions {
  justify-content: end;
  margin-block-start: 4px;
}

.convert {
  margin-inline-end: auto;
}

.variable,
.convert,
.cancel {
  border: 1px solid var(--liva-border-control);
  background: var(--liva-surface-input);

  &:hover {
    background: var(--liva-surface-control-active);
  }
}

.variable {
  border-radius: 12px;
  background: var(--liva-surface-control-hover);
  max-inline-size: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.apply {
  background: var(--liva-accent);
  color: var(--liva-surface-input);

  &:hover {
    background: var(--liva-text);
  }
}

.formula {
  display: grid;
  grid-template-rows: 1fr;

  /* The fractional track shrinks faster than its grid during the transition. */
  overflow: clip;
  transition: grid-template-rows .18s;

  &.expression-enter-from,
  &.expression-leave-to {
    grid-template-rows: 0fr;
  }
}

.content {
  min-block-size: 0;
}
</style>
