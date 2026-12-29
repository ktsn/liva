<script setup lang="ts">
import { changesBindings, propertyAt } from '../property.ts'
import { transitionLabel } from '../compositions.ts'
import * as address from '../source-address.ts'
import AppButton from './common/AppButton.vue'
import AppInput from './common/AppInput.vue'
import { computed, ref, useId, watch } from 'vue'
import type { Timing } from '@liva-ui/runtime'
import { type TimelineTrack } from '../timeline.ts'
import type { Edit } from '../communication/protocol.ts'
import { typedTimingText, type TrackProvenance } from '../provenance.ts'
import TimingControls from './TimingControls.vue'

const props = defineProps<{
  compact?: boolean
  track: TimelineTrack
  provenance: TrackProvenance
  offset?: number
  pending?: boolean
}>()
const emit = defineEmits<{ edit: [edits: Edit[]]; add: []; error: [error: unknown] }>()
const id = useId()
const sourceValue = ref('')
const frameValue = ref('')
const frameEasing = ref('')
const framePercent = ref(50)
const framePath = computed(() =>
  props.provenance.frameDestination && props.offset !== undefined
    ? address.inspectedFrame(
        props.provenance.frameDestination,
        props.offset,
        props.provenance.fields,
      )
    : undefined,
)

function frameField(name: 'value' | 'easing') {
  if (framePath.value) {
    const path = address.field(framePath.value, name)

    return props.provenance.fields.find((field) => field.path === path)
  }
}

const frameSource = computed(() => frameField('value'))
// Existing source percentages may be finer than the editor's step for new positions.
const unchangedPosition = computed(
  () =>
    !!frameSource.value && props.offset !== undefined && framePercent.value === props.offset * 100,
)
const explicitFrame = computed(() =>
  props.track.explicit.find((frame) => frame.offset === props.offset),
)
const canChangeFrame = computed(
  () => !!props.provenance.frameDestination && props.track.timing?.kind === 'tween',
)

const editingFrame = computed(
  () =>
    !!props.pending ||
    !!frameSource.value ||
    !!explicitFrame.value ||
    (props.offset !== undefined && props.offset !== 0 && props.offset !== 1),
)
const valueSource = computed(() =>
  props.offset === 0 ? props.provenance.from : props.provenance.to,
)
const editingPath = computed(() =>
  editingFrame.value
    ? (props.provenance.frameDeclarationPath ?? props.provenance.frameDestination)
    : (valueSource.value?.path ??
      (props.offset === 0
        ? props.provenance.fromDeclarationPath
        : props.provenance.toDeclarationPath)),
)

function locationLabel(path?: string) {
  if (!path) {
    return 'External CSS'
  }

  const { kind, layer, scope, name } = address.owner(path)

  if (kind === 'enter' || kind === 'leave') {
    return `Motion ${kind}`
  }

  const label = `Layer: ${layer}`

  if (scope === 'state') {
    return `${label} · State: ${name}`
  }

  if (scope === 'transition') {
    // Transition paths are produced only for the effective transition in provenance.
    const transition = props.provenance.transition!

    return `${label} · ${transitionLabel(transition)}`
  }

  return label
}

watch(
  // Re-inspecting layout rebuilds track objects without changing the editable source.
  [
    () => props.track.path,
    editingPath,
    () => valueSource.value?.text,
    () => frameSource.value?.value,
    () => frameField('easing')?.value,
    () => props.offset,
    () => props.pending,
  ],
  () => {
    sourceValue.value = valueSource.value?.text ?? ''
    const source = valueSource.value
    const destination = props.provenance.frameDestination
    const initial =
      source &&
      destination &&
      changesBindings(props.provenance.fields, source.path, destination, source.text)
        ? ''
        : source?.text
    frameValue.value = frameSource.value?.value ?? explicitFrame.value?.value ?? initial ?? ''
    frameEasing.value = frameField('easing')?.value ?? ''
    framePercent.value = (props.offset ?? 0.5) * 100
  },
  { immediate: true },
)

function replaceTiming(value: Timing) {
  try {
    const expression = typedTimingText(value, props.provenance.timingBindings)

    // Timing controls are rendered only for an editable destination.
    emit('edit', [{ op: 'timing', path: props.provenance.timingDestination!, value: expression }])
  } catch (error) {
    emit('error', error)
  }
}

function saveFrame() {
  // The submitting form exists only when canChangeFrame guarantees a destination and tween timing.
  const destination = props.provenance.frameDestination!

  const offset = Math.round(framePercent.value * 10000) / 1000000

  if (props.pending || !frameSource.value) {
    emit('edit', [
      {
        op: 'addFrame',
        path: destination,
        offset,
        value: frameValue.value,
        easing: frameEasing.value || undefined,
      },
    ])
    return
  }

  // An existing frame source requires a resolved frame path.
  const path = framePath.value!
  const edits: Edit[] = [
    { op: 'set', path: address.field(path, 'value'), value: frameValue.value },
    { op: 'easing', path, value: frameEasing.value || undefined },
  ]

  if (!unchangedPosition.value && offset !== props.offset) {
    edits.push({ op: 'set', path: address.field(path, 'offset'), value: `${offset * 100}%` })
  }

  emit('edit', edits)
}
</script>

<template>
  <aside aria-label="Selection inspector" class="inspector">
    <h3 class="selection">{{ track.target }} / {{ track.property }}</h3>
    <p
      aria-label="Editing location"
      class="location"
      :class="{
        redundant:
          compact &&
          provenance.timingDestination &&
          (locationLabel(provenance.timingDestination) === locationLabel(editingPath) ||
            locationLabel(provenance.timingDestination).startsWith(locationLabel(editingPath) + ' · ')),
      }"
    >{{ locationLabel(editingPath) }}</p>
    <p v-if="track.diagnostic && !provenance.timingDestination" role="alert">{{
      track.diagnostic
    }}</p>
    <form
      v-if="!compact && !editingFrame"
      @submit.prevent="
        valueSource && emit('edit', [{ op: 'set', path: valueSource.path, value: sourceValue }])
      "
    >
      <template v-if="valueSource">
        <label :for="id + '-source'">Source value<AppInput
            :id="id + '-source'"
            v-model="sourceValue"
            aria-label="Source value"
            required
          /></label>
        <AppButton type="submit">Apply value</AppButton>
      </template>
      <p v-else>{{
        (offset === 0 ? provenance.fromDescription : provenance.toDescription) ||
          (editingPath
            ? 'Source editing is unavailable for this declaration.'
            : 'External CSS has no editable source declaration.')
      }}</p>
    </form>
    <form
      v-if="!compact && editingFrame && canChangeFrame && offset !== undefined"
      @submit.prevent="saveFrame"
    >
      <label :for="id + '-frame'">Keyframe source value<AppInput
          :id="id + '-frame'"
          v-model="frameValue"
          aria-label="Keyframe source value"
          required
        /></label>
      <label :for="id + '-position'">Position (%)<AppInput
          :id="id + '-position'"
          v-model.number="framePercent"
          aria-label="Keyframe percentage"
          max="100"
          min="0"
          required
          :step="unchangedPosition ? 'any' : '0.001'"
          type="number"
        /></label>
      <label :for="id + '-easing'">Segment easing expression<AppInput
          :id="id + '-easing'"
          v-model="frameEasing"
          aria-label="Keyframe easing expression"
          placeholder="Use track easing"
        /></label>
      <AppButton type="submit">{{
        frameSource && !pending ? 'Apply keyframe' : 'Add keyframe'
      }}</AppButton>
      <AppButton
        v-if="frameSource"
        type="button"
        :disabled="!propertyAt(track, provenance, offset * track.duration, offset).enabled"
        @click="emit('edit', [{ op: 'removeFrame', path: framePath! }])"
      >Delete keyframe</AppButton>
    </form>
    <h4 v-if="!provenance.timingDestination">Timing</h4>
    <p v-if="provenance.timingUnavailable">{{ provenance.timingUnavailable }}</p>
    <template v-if="provenance.timingDestination">
      <p aria-label="Timing editing location" class="location">{{
        locationLabel(provenance.timingDestination)
      }}</p>
      <TimingControls
        :key="provenance.timingDestination"
        :timing="track.timing"
        @apply="replaceTiming"
      />
      <AppButton
        v-if="provenance.localTiming"
        type="button"
        @click="emit('edit', [{ op: 'timing', path: provenance.timingDestination! }])"
      >Remove timing override</AppButton>
    </template>
    <p v-if="provenance.framesUnavailable">{{ provenance.framesUnavailable }}</p>

    <p
      v-if="
        track.lifecycle !== 'leave' &&
        track.explicit.some((frame) => frame.offset === 1 && frame.value !== track.toValue)
      "
    >Completion restores the property’s resolved value after this keyframe.</p>
    <AppButton
      v-if="!compact && provenance.frameDestination"
      class="add-keyframe"
      :disabled="!canChangeFrame"
      @click="emit('add')"
    >New keyframe at playhead</AppButton>
    <p v-if="provenance.frameDestination && !canChangeFrame"
    >Keyframe editing requires tween timing. Springs use their solver curve.</p>
  </aside>
</template>

<style scoped>
.inspector {
  padding: 14px;
  overflow: auto;
  border-block-start: 1px solid var(--liva-border-panel);
  background: var(--liva-surface-inspector);
}

.selection {
  margin: 0;
  overflow-wrap: anywhere;
}

.location {
  margin-block: 4px;
  color: var(--liva-text-muted);
  overflow-wrap: anywhere;

  &.redundant {
    position: absolute;
    clip-path: inset(50%);
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
  }
}

.add-keyframe {
  display: block;
  margin-block-start: 16px;
}
</style>
