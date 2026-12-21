<script setup lang="ts">
import { computed, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { firstTransitionSource, transitionLabel, sameComposition } from '../compositions.ts'
import AppButton from './common/AppButton.vue'
import CompositionChoice from './CompositionChoice.vue'
import type { Composition, CompositionTransition, Layer } from '@liva-ui/runtime'
import type { LifecyclePhase } from '../timeline.ts'

const props = defineProps<{
  layers: readonly Layer[]
  from: Composition
  to: Composition
  live: Composition
  mounted: boolean
  summaryHost?: HTMLElement | null
  phase?: LifecyclePhase
  identities: readonly CompositionTransition[]
}>()
const emit = defineEmits<{
  start: [value: Composition, mounted: boolean]
  destination: [value: Composition, phase?: LifecyclePhase, removed?: readonly string[]]
  follow: []
  transition: [identity: CompositionTransition, to: Composition, removed: string[]]
}>()
function declarationSuffix(layer: Layer, index: number) {
  const declarations = layer.transitions!
  const label = transitionLabel(declarations[index])
  return declarations.some((item, i) => i !== index && transitionLabel(item) === label)
    ? ' #' + (index + 1)
    : ''
}

const transitions = props.layers.flatMap((layer) =>
  (layer.transitions ?? []).map((transition, index) => ({
    identity: { layer: layer.name, index },
    label: `${layer.name}: ${transitionLabel(transition)}${declarationSuffix(layer, index)}`,
    disabled: firstTransitionSource(layer, transition) === undefined,
  })),
)
function choose(identity: CompositionTransition) {
  graph.value!.hidePopover()
  emit(
    'transition',
    identity,
    replacing.value.reduce(restore, props.to),
    replacing.value.map((layer) => layer.name),
  )
}

const graph = useTemplateRef<HTMLElement>('graph')
// A staged destination is only valid for the start it was opened against.
watch(
  () => props.from,
  () => graph.value!.hidePopover(),
)

const toolbar = useTemplateRef<HTMLElement>('toolbar')
const anchor = shallowRef<HTMLElement>()
watch(anchor, (button, _, cleanup) => {
  if (!button) {
    return
  }
  const trigger = button
  const panel = graph.value!
  function place() {
    const rect = trigger.getBoundingClientRect()
    const below = window.innerHeight - rect.bottom - 12
    const above = rect.top - 12
    const up =
      below < panel.scrollHeight + map.value!.scrollHeight - map.value!.clientHeight + 2 &&
      above > below
    panel.style.insetInline =
      Math.max(8, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 8)) + 'px auto'
    panel.style.insetBlock = up
      ? 'auto ' + (window.innerHeight - rect.top + 4) + 'px'
      : rect.bottom + 4 + 'px auto'
    panel.style.maxBlockSize = Math.max(0, up ? above : below) + 'px'
  }
  // The motion list can push the trigger down without resizing it.
  const observer = new ResizeObserver(place)
  observer.observe(props.summaryHost!.parentElement!)
  observer.observe(toolbar.value!)
  observer.observe(button)
  observer.observe(panel)
  window.addEventListener('scroll', place, true)
  window.addEventListener('resize', place)
  place()
  cleanup(() => {
    observer.disconnect()
    window.removeEventListener('scroll', place, true)
    window.removeEventListener('resize', place)
    panel.removeAttribute('style')
  })
})

function closeAnchor(event: ToggleEvent) {
  if (event.newState === 'closed') {
    anchor.value = undefined
  }
}

const map = useTemplateRef<HTMLElement>('map')
type Mode = 'Set start' | 'Choose destination' | 'Add change' | 'Set end state'
const mode = ref<Mode>('Set start')
const draft = shallowRef(props.from)
const present = ref(true)
const start = computed(() => mode.value === 'Set start')
const staged = computed(() => mode.value === 'Set end state' || (!props.mounted && !start.value))
const summary = computed(
  () =>
    props.layers
      .flatMap(({ name }) =>
        props.from.layers[name]
          ? [name]
          : Object.hasOwn(props.from.states, name)
            ? [name + ' · ' + props.from.states[name]]
            : [],
      )
      .join(' + ') || 'No active layers',
)
const changed = computed(() =>
  props.layers.filter(
    ({ name }) =>
      props.from.layers[name] !== props.to.layers[name] ||
      props.from.states[name] !== props.to.states[name] ||
      props.identities.some((item) => item.layer === name),
  ),
)
const enabled = computed(() =>
  props.layers.filter((layer) => layer.when && props.from.layers[layer.name]),
)
const disabled = computed(() =>
  props.layers.filter((layer) => layer.when && props.from.layers[layer.name] === false),
)
// Pair a unique handoff without guessing when several layers change in either direction.
const chips = computed(() => {
  const off = enabled.value.filter((layer) => changed.value.includes(layer))
  const on = disabled.value.filter((layer) => changed.value.includes(layer))
  if (off.length === 1 && on.length === 1) {
    return [
      [off[0], on[0]],
      ...changed.value
        .filter((layer) => layer !== off[0] && layer !== on[0])
        .map((layer) => [layer]),
    ]
  }
  return changed.value.map((layer) => [layer])
})
const replacing = shallowRef<Layer[]>([])

function open(event: MouseEvent, next: Mode, layers: Layer[] = []) {
  anchor.value = event.currentTarget as HTMLElement
  mode.value = next
  replacing.value = layers
  draft.value = next === 'Set start' || props.phase === 'leave' ? props.from : props.to
  present.value = next === 'Set start' ? props.mounted : props.phase !== 'leave'
  graph.value!.showPopover()
  map.value!.scrollTo(0, 0)
  graph.value!.focus({ preventScroll: true })
}

function restore(value: Composition, layer: Layer) {
  const { name } = layer
  return layer.states?.length
    ? { ...value, states: { ...value.states, [name]: props.from.states[name] } }
    : { ...value, layers: { ...value.layers, [name]: props.from.layers[name] } }
}

function apply() {
  if (start.value) {
    emit('start', draft.value, present.value)
  } else {
    emit(
      'destination',
      draft.value,
      !props.mounted ? 'enter' : present.value ? undefined : 'leave',
      replacing.value.map((item) => item.name),
    )
  }
  graph.value!.hidePopover()
}

function change(value: Composition, layer?: Layer) {
  replacing.value = replacing.value.filter((item) => item !== layer)
  draft.value = replacing.value.reduce(restore, value)
  if (!staged.value && !start.value) {
    apply()
  }
}

function togglePresence() {
  present.value = !present.value
  if (!present.value && !start.value) {
    draft.value = props.from
  }
  if (!start.value && !staged.value) {
    apply()
  }
}

function switchLayers(before: string, after: string) {
  const base = replacing.value.reduce(restore, draft.value)
  draft.value = { ...base, layers: { ...base.layers, [before]: false, [after]: true } }
  if (!staged.value) {
    apply()
  }
}

function chip(layers: Layer[]) {
  const name = layers[0].name
  if (layers.length === 2) {
    return name + ' → ' + layers[1].name
  }
  if (Object.hasOwn(props.from.layers, name)) {
    return (props.to.layers[name] ? 'Enable ' : 'Disable ') + name
  }
  const identity = props.identities.find((item) => item.layer === name)
  const declaration = identity ? declarationSuffix(layers[0], identity.index) : ''
  return name + ' · ' + props.from.states[name] + ' → ' + props.to.states[name] + declaration
}
</script>

<template>
  <Teleport :to="summaryHost" :disabled="!summaryHost">
    <section class="appearance">
      <div class="heading"><strong>Current appearance</strong>
        <AppButton
          v-if="!mounted || !sameComposition(from, live)"
          aria-label="Follow app"
          compact
          icon
          title="Follow app"
          @click="emit('follow')"
        >
          <svg
            aria-hidden="true"
            fill="none"
            height="16"
            stroke="currentColor"
            stroke-width="1.5"
            viewBox="0 0 16 16"
            width="16"
          ><path d="M2.5 6.5a5.7 5.7 0 1 1 .4 4M2.5 2.5v4h4" /></svg>
        </AppButton></div>
      <AppButton aria-label="Set start" class="summary" @click="open($event, 'Set start')">{{
        mounted ? summary : 'Not mounted'
      }}</AppButton>
    </section>
  </Teleport>
  <section ref="toolbar" aria-label="Composition selection" class="composition-selectors">
    <strong>Transition</strong>
    <AppButton v-if="phase" class="chip" compact @click="open($event, 'Choose destination')">{{
      phase === 'enter' ? 'Enter' : 'Leave'
    }}</AppButton>
    <template v-else>
      <div v-for="group in chips" :key="group[0].name" class="chip">
        <AppButton compact @click="open($event, 'Choose destination', group)">{{
          chip(group)
        }}</AppButton>
        <AppButton
          compact
          icon
          :aria-label="'Remove ' + group[0].name"
          @click="
            emit(
              'destination',
              group.reduce(restore, to),
              undefined,
              group.map((item) => item.name),
            )
          "
        >×</AppButton>
      </div>
    </template>
    <AppButton
      v-if="!phase"
      class="add"
      compact
      @click="open($event, changed.length ? 'Add change' : 'Choose destination')"
    >＋ Add change</AppButton>
    <AppButton
      v-if="phase || changed.length"
      class="chip"
      compact
      @click="open($event, 'Set end state')"
    >Set end state</AppButton>

  </section>
  <section
    ref="graph"
    class="graph"
    popover="auto"
    tabindex="-1"
    :aria-label="mode + ' graph'"
    @beforetoggle="closeAnchor"
  >
    <div class="heading"><strong>{{ mode }}</strong><AppButton
        aria-label="Close graph"
        compact
        icon
        @click="graph!.hidePopover()"
      >×</AppButton></div>
    <div ref="map" class="map">
      <CompositionChoice
        v-for="layer in layers"
        :key="layer.name"
        :layer="layer"
        :from="from"
        :value="draft"
        :disabled="mode === 'Add change' && changed.includes(layer)"
        @choose="change($event, layer)"
      />
      <div
        v-if="!start && mounted && mode !== 'Add change' && enabled.length && disabled.length"
        class="switches"
      >
        <template v-for="source in enabled" :key="source.name">
          <AppButton
            v-for="target in disabled"
            :key="target.name"
            class="chip"
            compact
            @click="switchLayers(source.name, target.name)"
          >{{ source.name }} → {{ target.name }}</AppButton>
        </template>
      </div>
      <div v-if="!start && mode !== 'Set end state' && transitions.length" class="switches">
        <AppButton
          v-for="item in transitions"
          :key="item.label"
          class="chip"
          compact
          :disabled="item.disabled"
          :data-layer="item.identity.layer"
          :data-index="item.identity.index"
          @click="choose(item.identity)"
        >{{ item.label }}</AppButton>
      </div>
      <div v-if="mode !== 'Add change'" class="presence">
        <strong>DOM</strong>
        <AppButton
          compact
          :aria-pressed="present"
          :disabled="!start && !mounted"
          @click="togglePresence"
        >{{
          start
            ? present
              ? 'Mounted'
              : 'Not mounted'
            : !mounted
              ? 'Enter'
              : present
                ? 'Leave'
                : 'Undo leave'
        }}</AppButton>
      </div>
    </div>
    <div v-if="start || staged" class="actions">
      <AppButton compact @click="graph!.hidePopover()">Cancel</AppButton>
      <AppButton class="confirm" compact @click="apply">{{ start ? 'Done' : 'Confirm' }}</AppButton>
    </div>
  </section>
</template>

<style scoped>
.appearance {
  padding: 10px;
  border-block-start: 1px solid var(--liva-border-panel);
}

.heading,
.composition-selectors,
.actions,
.presence,
.switches {
  display: flex;
  gap: 6px;
  align-items: center;
}

.heading {
  justify-content: space-between;
  min-block-size: 24px;
}

.summary,
.chip,
.add {
  border: 1px solid var(--liva-border-control);
  border-radius: 6px;
  background: var(--liva-surface-input);
}

.summary {
  inline-size: 100%;
  text-align: start;
  margin-block-start: 6px;
  overflow-wrap: anywhere;
}

.chip {
  display: flex;
  align-items: center;
}

.add {
  border-style: dashed;
}

.composition-selectors {
  overflow: auto;
  white-space: nowrap;
  padding: 5px 8px;
  border-block-end: 1px solid var(--liva-border-panel);
}

.graph {
  border: 1px solid var(--liva-border-control);
  border-radius: 10px;
  box-shadow: 0 8px 30px #0002;
  inline-size: min(520px,100vw - 32px);
  margin: 0;

  &:popover-open {
    display: flex;
    flex-direction: column;
  }

  padding: 10px 14px;
  color: inherit;
}

.map {
  overflow: auto;
  max-block-size: 65dvh;
  flex: 1 1 auto;
  padding: 8px;
  background: white;
}

.switches {
  flex-wrap: wrap;
  padding-block: 8px;
}

.presence {
  padding-block-start: 8px;
}

.actions {
  justify-content: end;
  padding-block-start: 8px;
}

.confirm {
  background: var(--liva-accent);
  color: white;
}
</style>
