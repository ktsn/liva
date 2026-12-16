<script setup lang="ts">
import * as address from '../source-address.ts'
import AppButton from './common/AppButton.vue'
import AppInput from './common/AppInput.vue'
import AppSelect from './common/AppSelect.vue'
import {
  computed,
  nextTick,
  onMounted,
  onScopeDispose,
  ref,
  shallowRef,
  triggerRef,
  useTemplateRef,
} from 'vue'
import type { Composition, CompositionTransition, Definition } from '@liva/runtime'
import CompositionInspector from './CompositionInspector.vue'
import { trackProvenance, lifecycleProvenance } from '../provenance.ts'
import type { EditorController } from '../controller.ts'
import type { Edit, Inspection } from '../communication/protocol.ts'
import {
  editableDefinition,
  compositionTimelineTracks,
  compositionLifecycleTracks,
  type TimelineTrack,
  type LifecyclePhase,
} from '../timeline.ts'
import TimelineRow from './TimelineRow.vue'
import CompositionSelectors from './CompositionSelectors.vue'
import { copyComposition, compatibleTransition, selectTransition } from '../compositions.ts'

const props = defineProps<{
  timelineHost?: HTMLElement | null
  inspection: Inspection
  controller: EditorController
  active: boolean
  stale: boolean
}>()
const candidateInspection = shallowRef(props.inspection)
const model = shallowRef<Definition>(editableDefinition(props.inspection.definition))
const layers = model.value.layers
// An inspected form belongs to the selected instance; changing selection replaces the form.
const selectedBinding = props.controller.selected!.binding
const selectedInspection = shallowRef(selectedBinding.inspection)
const initialComposition = selectedBinding.runtime.composition
const compositionFrom = shallowRef(copyComposition(initialComposition))
const compositionTo = shallowRef(copyComposition(initialComposition))
const selectedTransition = shallowRef<CompositionTransition>()
const scope = ref('composition')
const expanded = ref<string[]>([])
const selected = ref<{ target: string; property: string; offset?: number; pending?: boolean }>()
const time = ref(0)
const playing = ref(false)
const speed = ref(props.controller.playbackSpeed)
const loop = ref(props.controller.playbackLoop)
let clockTime = 0
let clockPosition = 0
const busy = ref(false)
let frameId = 0
let generation = 0
const phase = computed<LifecyclePhase | undefined>(() =>
  scope.value.startsWith('enter') ? 'enter' : scope.value.startsWith('leave') ? 'leave' : undefined,
)
const timelineResult = computed(() => {
  try {
    const inspection = selectedInspection.value
    const before = compositionFrom.value
    const after = compositionTo.value

    if (phase.value) {
      const captured = inspection.inspectLifecycle(phase.value, after, model.value)
      return {
        tracks: compositionLifecycleTracks(
          model.value.name,
          phase.value,
          captured.presentation,
          captured.transition,
        ),
      }
    }

    return {
      tracks: compositionTimelineTracks(
        inspection.inspectComposition(before, undefined, [], model.value),
        inspection.inspectComposition(
          after,
          before,
          selectedTransition.value ? [selectedTransition.value] : [],
          model.value,
        ),
      ),
    }
  } catch (error) {
    return { tracks: [], error }
  }
})
const tracks = computed(() => timelineResult.value.tracks)

const duration = computed(() => Math.max(0, ...tracks.value.map((track) => track.duration)))
const roundedDuration = computed(() => Math.round(duration.value))
const timelineLabelWidth = 190

const zoom = ref(1)
const zoomTail = ref(0)
const baseExtent = computed(() =>
  Math.max(100, Math.ceil(duration.value / Math.min(1, zoom.value) / 100) * 100),
)
const extent = computed(() => baseExtent.value + zoomTail.value)

const horizontalScroll = ref(0)

const pan = ref<{ x: number; scrollLeft: number }>()

const timeline = useTemplateRef<HTMLElement>('timeline')
const rulerLane = useTemplateRef<HTMLElement>('rulerLane')

const viewportWidth = ref(1000)

const tickInterval = computed(() => {
  const laneWidth =
    (Math.max(1, viewportWidth.value - timelineLabelWidth) *
      Math.max(1, zoom.value) *
      extent.value) /
    baseExtent.value
  const ideal = (extent.value * 80) / laneWidth

  const magnitude = 10 ** Math.floor(Math.log10(ideal))
  const normalized = ideal / magnitude

  const step =
    normalized < Math.sqrt(2)
      ? 1
      : normalized < Math.sqrt(10)
        ? 2
        : normalized < Math.sqrt(50)
          ? 5
          : 10

  return step * magnitude
})

const ticks = computed(() =>
  Array.from({ length: Math.floor(extent.value / tickInterval.value) + 1 }, (_, index) =>
    Number((index * tickInterval.value).toPrecision(12)),
  ),
)

let timelineObserver: ResizeObserver | undefined

onMounted(() => {
  timelineObserver = new ResizeObserver(([entry]) => {
    viewportWidth.value = entry.contentRect.width
  })

  timelineObserver.observe(timeline.value!)
})

const targets = computed(() => [...new Set(tracks.value.map((track) => track.target))])
const selection = computed(() =>
  tracks.value.find(
    (track) =>
      track.target === selected.value?.target && track.property === selected.value?.property,
  ),
)

const selectionProvenance = computed(
  () =>
    selection.value &&
    (phase.value
      ? lifecycleProvenance(
          candidateInspection.value,
          phase.value,
          compositionTo.value,
          selection.value.target,
          selection.value.property,
        )
      : trackProvenance(
          candidateInspection.value,
          compositionFrom.value,
          compositionTo.value,
          selectedTransition.value,
          selection.value.target,
          selection.value.property,
        )),
)

async function changeZoom(value: number) {
  const scroller = timeline.value!
  const lane = rulerLane.value!
  const leftTime = (scroller.scrollLeft / lane.getBoundingClientRect().width) * extent.value

  zoom.value = value

  const laneWidth = Math.max(250, scroller.clientWidth - timelineLabelWidth) * Math.max(1, value)
  const scrollLeft = (leftTime / baseExtent.value) * laneWidth

  zoomTail.value = Math.max(
    0,
    Math.ceil(
      (leftTime +
        ((scroller.clientWidth - timelineLabelWidth) / laneWidth) * baseExtent.value -
        baseExtent.value) /
        100,
    ) * 100,
  )

  await nextTick()

  scroller.scrollLeft = scrollLeft
}

function beginPan(event: PointerEvent) {
  if (event.button !== 0) {
    return
  }

  if (
    event
      .composedPath()
      .some((node) => node instanceof Element && node.matches('button, input, select'))
  ) {
    return
  }

  pan.value = { x: event.clientX, scrollLeft: timeline.value!.scrollLeft }
}

function movePan(event: PointerEvent) {
  if (!pan.value || Math.abs(event.clientX - pan.value.x) < 3) {
    return
  }

  timeline.value!.setPointerCapture(event.pointerId)
  timeline.value!.scrollLeft = pan.value.scrollLeft + pan.value.x - event.clientX
}

function endPan() {
  pan.value = undefined
}

function report(error: unknown) {
  props.controller.report(error)
}

function stop() {
  playing.value = false
  cancelAnimationFrame(frameId)
}

function endPreview() {
  generation++
  stop()
  busy.value = false
  props.controller.endPreview()
}

async function prepare() {
  const current = ++generation
  busy.value = true
  try {
    const reply = await props.controller.previewComposition(
      compositionFrom.value,
      compositionTo.value,
      selectedTransition.value ? [selectedTransition.value] : [],
      phase.value,
    )

    if (reply && current === generation) {
      candidateInspection.value = reply
      model.value = reply.definition
    }

    if (current !== generation || !props.controller.previewActive) {
      return false
    }

    props.controller.seek(time.value)
    return true
  } catch (error) {
    report(error)
    return false
  } finally {
    if (current === generation) {
      busy.value = false
    }
  }
}

async function seek(value: number) {
  stop()
  time.value = Math.max(0, Math.min(duration.value, value))

  if (!props.controller.previewActive) {
    await prepare()
  }

  props.controller.seek(time.value)
}

async function play() {
  if (playing.value) {
    stop()
    return
  }

  if (time.value >= duration.value) {
    time.value = 0
  }

  if (!props.controller.previewActive && !(await prepare())) {
    return
  }

  if (duration.value === 0 || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    await seek(duration.value)
    return
  }
  playing.value = true
  clockTime = performance.now()
  clockPosition = time.value
  const tick = (now: number) => {
    /* v8 ignore if -- @preserve: stop and controller notifications cancel scheduled frames synchronously; this only guards an already queued browser callback. */
    if (!playing.value || !props.controller.previewActive) {
      stop()
      return
    }
    advanceClock(now)
    props.controller.seek(time.value)

    if (
      !matchMedia('(prefers-reduced-motion: reduce)').matches &&
      duration.value > 0 &&
      (loop.value || time.value < duration.value)
    ) {
      frameId = requestAnimationFrame(tick)
    } else {
      stop()
    }
  }
  frameId = requestAnimationFrame(tick)
}

function advanceClock(now: number) {
  // RAF timestamps can precede a clock anchor created earlier in the same frame.
  const position = clockPosition + Math.max(0, now - clockTime) * speed.value

  time.value = matchMedia('(prefers-reduced-motion: reduce)').matches
    ? duration.value
    : loop.value && duration.value > 0
      ? position % duration.value
      : Math.min(duration.value, position)
}

function changeSpeed(value: number) {
  if (playing.value) {
    const now = performance.now()
    advanceClock(now)
    props.controller.seek(time.value)
    clockPosition = time.value
    clockTime = now
  }

  speed.value = value
  props.controller.setPlaybackPreferences(value, loop.value)
}

function toggleLoop() {
  if (playing.value) {
    const now = performance.now()
    advanceClock(now)
    props.controller.seek(time.value)
    clockPosition = time.value
    clockTime = now
  }

  loop.value = !loop.value
  props.controller.setPlaybackPreferences(speed.value, loop.value)
}

async function editComposition(edits: Edit[]) {
  endPreview()
  const editingSelection = selected.value
  const previous = props.controller.draft
  const candidate = [...previous, ...edits]
  props.controller.setDraft(candidate)
  const succeeded = await prepare()

  if (!succeeded && props.controller.draft === candidate) {
    props.controller.setDraft(previous)
  }

  if (succeeded && selected.value === editingSelection && editingSelection) {
    for (const edit of edits) {
      if (edit.op === 'addFrame') {
        selected.value = { ...editingSelection, offset: (edit.offset * 100) / 100, pending: false }
      } else if (edit.op === 'set' && address.isOffset(edit.path)) {
        selected.value = {
          ...editingSelection,
          offset: parseFloat(edit.value) / 100,
          pending: false,
        }
      } else if (edit.op === 'removeFrame') {
        selected.value = { target: editingSelection.target, property: editingSelection.property }
      }
    }
  }
}

function choose(track: TimelineTrack, offset?: number) {
  selected.value = { target: track.target, property: track.property, offset }
}

function add(track: TimelineTrack, offset: number) {
  // Only the tween inspector emits add; its playhead is nonnegative.
  if (track.duration === 0 || offset > 1) {
    return
  }

  choose(track, offset)

  // choose selects an existing track, so a layered selection has provenance.
  const { fields, frameDestination } = selectionProvenance.value!
  // Only the add button with an editable frame destination emits this event.
  const path = address.inspectedFrame(frameDestination!, offset, fields)
  const value = address.field(path, 'value')
  const existing = fields.some((field) => field.path === value)

  if (!existing) {
    selected.value!.pending = true
  }
}

function changeDirection() {
  endPreview()
  selected.value = undefined
  time.value = 0
}

function changeComposition(side: 'from' | 'to', composition: Composition) {
  endPreview()

  if (side === 'from') {
    compositionFrom.value = composition
  } else {
    compositionTo.value = composition
  }

  selectedTransition.value = compatibleTransition(
    model.value,
    compositionFrom.value,
    compositionTo.value,
    selectedTransition.value,
  )
  selected.value = undefined
  time.value = 0
}

function swapCompositions() {
  const before = compositionFrom.value
  const after = compositionTo.value
  endPreview()
  compositionFrom.value = copyComposition(after)
  compositionTo.value = copyComposition(before)
  selectedTransition.value = compatibleTransition(
    model.value,
    after,
    before,
    selectedTransition.value,
  )
  selected.value = undefined
  time.value = 0
}

function choosePhase(value: LifecyclePhase) {
  scope.value = `${value}-default`
  changeDirection()
}

function chooseTransition(identity: CompositionTransition | undefined) {
  scope.value = 'composition'
  endPreview()
  selectedTransition.value = identity

  if (identity) {
    const next = selectTransition(model.value, compositionFrom.value, compositionTo.value, identity)
    compositionFrom.value = next.from
    compositionTo.value = next.to
  }

  selected.value = undefined
  time.value = 0
}

async function save() {
  endPreview()
  try {
    await props.controller.commit()
  } catch (error) {
    report(error)
  }
}
async function discard() {
  endPreview()
  try {
    await props.controller.cancel()
  } catch (error) {
    report(error)
  }
}

const releaseViewport = props.controller.onResize(() => {
  stop()
  triggerRef(selectedInspection)
  props.controller.refreshPreview(time.value)
})

const unsubscribe = props.controller.subscribe(() => {
  triggerRef(selectedInspection)
  if (!props.controller.previewActive) {
    stop()
    generation++
    busy.value = false
  }
})

onScopeDispose(() => {
  releaseViewport()
  timelineObserver?.disconnect()
  unsubscribe()
  stop()
  generation++
})
</script>

<template>
  <CompositionSelectors
    :layers="layers"
    :from="compositionFrom"
    :to="compositionTo"
    :transition="selectedTransition"
    :phase="phase"
    @change="changeComposition"
    @phase="choosePhase"
    @swap="swapCompositions"
    @transition="chooseTransition"
  />
  <p v-if="timelineResult.error" role="alert">{{ String(timelineResult.error) }}</p>
  <Teleport :to="timelineHost" :disabled="!timelineHost">
    <div class="playback">
      <div class="toolbar">
        <AppButton
          compact
          icon
          :aria-label="playing ? 'Pause' : 'Play'"
          :title="playing ? 'Pause' : 'Play'"
          :disabled="
            busy || stale || !!timelineResult.error || tracks.some((track) => track.diagnostic)
          "
          @click="play"
        >
          <svg aria-hidden="true" fill="currentColor" height="16" viewBox="0 0 16 16" width="16">
            <path v-if="playing" d="M4 3h3v10H4zM9 3h3v10H9z" />
            <path v-else d="M5 3v10l8-5z" />
          </svg>
        </AppButton>
        <AppSelect
          aria-label="Speed"
          class="speed-select"
          compact
          title="Speed"
          :value="speed"
          @change="changeSpeed(Number(($event.target as HTMLSelectElement).value))"
        >
          <option v-for="rate in [0.1, 0.25, 0.5, 1]" :key="rate" :value="rate">{{ rate }}×</option>
        </AppSelect>
        <AppButton
          aria-label="Loop"
          compact
          icon
          title="Loop"
          :aria-pressed="loop"
          @click="toggleLoop"
        >
          <svg
            aria-hidden="true"
            fill="none"
            height="16"
            stroke="currentColor"
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="1.5"
            viewBox="0 0 16 16"
            width="16"
          >
            <path d="M2 6l3-3v2h6a3 3 0 0 1 3 3M2 8a3 3 0 0 0 3 3h6v2l3-3" />
          </svg>
        </AppButton>
        <AppButton
          aria-label="To start"
          compact
          icon
          title="To start"
          :disabled="stale"
          @click="seek(0)"
        >
          <svg aria-hidden="true" fill="currentColor" height="16" viewBox="0 0 16 16" width="16">
            <path d="M3 3h2v10H3zM13 3v10L5 8z" />
          </svg>
        </AppButton>
        <div aria-label="Timeline zoom" class="zoom-controls" role="group">
          <AppButton aria-label="Zoom out timeline" compact icon @click="changeZoom(zoom / 1.25)"
          >−</AppButton>
          <AppInput
            aria-label="Timeline zoom level"
            class="zoom-slider"
            type="range"
            :min="Math.min(-4, Math.log2(zoom))"
            :max="Math.max(4, Math.log2(zoom))"
            step="0.01"
            :value="Math.log2(zoom)"
            @input="changeZoom(2 ** Number(($event.target as HTMLInputElement).value))"
          />
          <AppButton aria-label="Zoom in timeline" compact icon @click="changeZoom(zoom * 1.25)"
          >+</AppButton>
        </div>
        <span aria-label="Playback time" class="readout" role="timer"
          ><span class="elapsed" :style="{ inlineSize: String(roundedDuration).length + 'ch' }">{{
            Math.round(time)
          }}</span> / {{ roundedDuration }} ms</span>
        <div class="actions">
          <AppButton compact @click="endPreview">End preview</AppButton>
          <AppButton compact @click="discard">Discard changes</AppButton>
          <AppButton compact :disabled="stale || !controller.draft.length" @click="save"
          >Save to source</AppButton>
        </div>
      </div>

      <div
        ref="timeline"
        aria-label="Animation timeline"
        role="region"
        :class="{ panning: pan }"
        class="timeline"
        :style="{
          '--timeline-label-width': `${timelineLabelWidth}px`,
          '--scroll-left': `${horizontalScroll}px`,
          '--playhead': `${(time / extent) * 100}%`,
          '--grid-step': `${(tickInterval / extent) * 100}%`,
        }"
        @lostpointercapture="endPan"
        @pointercancel="endPan"
        @pointerdown="beginPan"
        @pointerleave="endPan"
        @pointermove="movePan"
        @pointerup="endPan"
        @scroll="horizontalScroll = ($event.target as HTMLElement).scrollLeft"
      >
        <div
          class="timeline-content"
          data-testid="timeline-content"
          :style="{
            width: `calc(var(--timeline-label-width) + (100% - var(--timeline-label-width)) * ${(Math.max(1, zoom) * extent) / baseExtent})`,
          }"
        >
          <div class="ruler">
            <div ref="rulerLane" class="ruler-lane" data-testid="timeline-ruler-lane">
              <div class="ticks">
                <span
                  v-for="tick in ticks"
                  :key="tick"
                  data-testid="timeline-tick"
                  :style="{ left: `${(tick / extent) * 100}%` }"
                >{{ tick }}</span>
              </div>
              <span aria-hidden="true" class="playhead-marker" />
              <AppInput
                aria-label="Playhead"
                min="0"
                type="range"
                :max="extent"
                step="1"
                :value="time"
                :disabled="stale || !!timelineResult.error"
                @input="seek(Number(($event.target as HTMLInputElement).value))"
              />
            </div>
          </div>
          <template v-for="target in targets" :key="target">
            <AppButton
              class="target-row"
              :aria-expanded="expanded.includes(target)"
              :aria-label="`Toggle ${target} tracks`"
              @click="expanded = expanded.includes(target)
                ? expanded.filter((item) => item !== target)
                : [...expanded, target]"
            >
              <span class="target-name"
              >{{ expanded.includes(target) ? '▾' : '▸' }} {{ target }}</span>
              <span aria-hidden="true" class="summary">
                <span
                  v-for="(mark, index) in tracks
                  .filter((track) => track.target === target)
                  .flatMap((track) => track.frames.map((frame) => frame.offset * track.duration))"
                  :key="index"
                  :style="{ left: `${(mark / extent) * 100}%` }"
                />
              </span>
            </AppButton>
            <template v-if="expanded.includes(target)"><TimelineRow
                v-for="track in tracks.filter((track) => track.target === target)"
                :key="track.path"
                :track="track"
                :extent="extent"
                :selected="selection === track ? selected?.offset : undefined"
                @select="choose(track, $event)"
              /></template>
          </template>
          <div aria-hidden="true" class="playhead-overlay"><span /></div>
        </div>
      </div>
    </div>
  </Teleport>
  <CompositionInspector
    v-if="selection"
    :track="selection"
    :provenance="selectionProvenance!"
    :offset="selected?.offset"
    :pending="selected?.pending"
    @add="add(selection!, time / selection!.duration)"
    @edit="editComposition"
    @error="report"
  />
  <aside v-else class="empty">Select a property or keyframe to edit its settings.</aside>
</template>

<style scoped>
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: var(--liva-toolbar-spacing);
  align-items: center;
  padding: var(--liva-toolbar-spacing);
  border-block-end: 1px solid var(--liva-border-panel);
}

.speed-select {
  inline-size: auto;
}

.actions {
  margin-inline-start: auto;
  display: flex;
  gap: var(--liva-toolbar-spacing);
}

.readout {
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  white-space: nowrap;
}

.elapsed {
  display: inline-block;
  text-align: end;
}

.playback {
  display: grid;
  grid-template-rows: auto minmax(80px, 1fr);
  block-size: 100%;
}

.timeline {
  --ruler-size: 24px;

  overflow: auto;
  padding: 0 0 20px;
  cursor: grab;
  touch-action: pan-y;
  user-select: none;
}

.timeline.panning {
  cursor: grabbing;
}

.ruler,
.target-row {
  display: grid;
  grid-template-columns: var(--timeline-label-width) minmax(250px, 1fr);
}

.ruler {
  position: sticky;
  inset-block-start: 0;
  z-index: 12;
  block-size: var(--ruler-size);

  /* Match the canvas while covering tracks that scroll under the ruler. */
  background: var(--liva-surface-panel);
  border-block-end: 1px solid var(--liva-border-panel);
  align-items: center;
}

.timeline-content {
  position: relative;
  overflow: clip;
  min-width: 440px;
}

.zoom-controls {
  display: flex;
  align-items: center;
  gap: var(--liva-toolbar-spacing);
}

.zoom-slider {
  width: 120px;
  min-width: 0;
  padding: 0;
  margin: 0;
  cursor: pointer;
}

.ruler-lane {
  grid-column: 2;
  position: relative;
  z-index: 11;
  clip-path: inset(0 0 0 calc(var(--scroll-left) - 24px));
  block-size: 100%;
}

.playhead-overlay {
  position: absolute;
  inset-block: var(--ruler-size) 0;
  inset-inline: var(--timeline-label-width) 0;
  pointer-events: none;
  z-index: 9;
  clip-path: inset(0 0 0 calc(var(--scroll-left) - 1px));
}

.playhead-overlay span {
  position: absolute;
  left: var(--playhead);
  top: 0;
  bottom: 0;
  width: 1px;
  transform: translateX(-50%);
  background: var(--liva-playhead);
}

.ruler input {
  appearance: none;
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  opacity: 0;
  z-index: 2;
  padding: 0;
  height: 100%;
  margin: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  cursor: ew-resize;
}

.ruler input::-webkit-slider-thumb {
  appearance: none;
  width: 0;
  height: 16px;
  background: var(--liva-playhead);
  clip-path: polygon(0 0, 100% 0, 100% 55%, 50% 100%, 0 55%);
}

.ruler input::-moz-range-thumb {
  width: 0;
  height: 16px;
  border: 0;
  border-radius: 0;
  background: var(--liva-playhead);
  clip-path: polygon(0 0, 100% 0, 100% 55%, 50% 100%, 0 55%);
}

.playhead-marker {
  position: absolute;
  inset-inline-start: var(--playhead);
  inset-block-end: 0;
  inline-size: 14px;
  block-size: 11px;
  transform: translateX(-50%);
  background: var(--liva-playhead);
  clip-path: polygon(0 0, 100% 0, 100% 55%, 50% 100%, 0 55%);
  pointer-events: none;
}

.ruler-lane:focus-within .playhead-marker {
  background: var(--liva-playhead-focus);
}

.ticks {
  position: relative;
  font-size: 10px;
  line-height: 12px;
}

.ticks span {
  position: absolute;
  transform: translateX(-50%);
  background: var(--liva-surface-panel);
}

.ruler-lane,
.summary {
  background-image: linear-gradient(to right, var(--liva-grid) 1px, transparent 1px);
  background-size: var(--grid-step) 100%;
}

.target-row {
  inline-size: 100%;
  block-size: var(--liva-timeline-row-size);
  padding: 0;
  border: 0;
  border-radius: 0;
  text-align: start;
}

.target-name {
  position: sticky;
  inset-inline-start: 0;
  z-index: 7;
  align-content: center;
  padding-inline: 10px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.summary {
  position: relative;
  z-index: 8;
  clip-path: inset(0 0 0 calc(var(--scroll-left) - 10px));
  pointer-events: none;
}

.summary span {
  position: absolute;
  inset-block-start: 50%;
  inline-size: 4px;
  block-size: 4px;
  background: var(--liva-playhead);
  transform: translate(-50%, -50%) rotate(45deg);
}

.empty {
  color: var(--liva-text-muted);
  font-size: 11px;
  padding: 14px;
}
</style>
