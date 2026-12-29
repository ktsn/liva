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
import type { Composition, CompositionTransition, Definition } from '@liva-ui/runtime'
import PropertyRow from './PropertyRow.vue'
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
import { usePlayback } from '../playback.ts'
import TimelineRow from './TimelineRow.vue'
import CompositionSelectors from './CompositionSelectors.vue'
import {
  copyComposition,
  compatibleTransition,
  selectTransition,
  destination,
  routes,
  sameComposition,
} from '../compositions.ts'

const props = defineProps<{
  summaryHost?: HTMLElement | null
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
// Read the selected instance's accepted interaction values. Window events also
// fire for unrelated components and may coincide with a persistent input change.
const interactions = props.controller.historical
  ? []
  : (selectedBinding.definition.letBindings ?? []).filter(
      ({ initializer }) => initializer.kind === 'call' && initializer.function === 'interaction',
    )

function pointerSnapshot() {
  const values = selectedBinding.runtime.environment.values()
  return interactions.flatMap(({ name }) => {
    const interaction = values[name] as { hover: boolean; active: boolean }
    return [interaction.hover, interaction.active]
  })
}

let pointer = pointerSnapshot()
const recording = props.controller.historical
const initialComposition = recording?.from ?? selectedBinding.runtime.composition
const compositionFrom = shallowRef(copyComposition(initialComposition))
const live = shallowRef(copyComposition(initialComposition))
const following = ref(!recording)
const compositionTo = shallowRef(recording?.to ?? destination(model.value, initialComposition))
const chosen = shallowRef<CompositionTransition[]>(recording?.transitions ?? [])
const identities = computed(() =>
  routes(model.value, compositionFrom.value, compositionTo.value, chosen.value),
)
const phase = ref<LifecyclePhase | undefined>(recording?.phase)
const expanded = ref<string[]>([])
const selected = ref<{ target: string; property: string; offset?: number; pending?: boolean }>()
const busy = ref(false)
let generation = 0
const group = props.controller.group
const solo = ref(false)

function timelineTracks(
  preview: typeof selectedBinding.inspection,
  definition: Definition,
  before: Composition,
  after: Composition,
  transitions: readonly CompositionTransition[],
  lifecycle?: LifecyclePhase,
) {
  if (lifecycle) {
    const captured = preview.inspectLifecycle(lifecycle, after, definition)
    return compositionLifecycleTracks(
      definition.name,
      lifecycle,
      captured.presentation,
      captured.transition,
    )
  }

  return compositionTimelineTracks(
    preview.inspectComposition(before, undefined, [], definition),
    preview.inspectComposition(after, before, transitions, definition),
  )
}

function recordedTracks(all: TimelineTrack[], item: NonNullable<typeof recording>) {
  return all.filter((track) =>
    item.initial.some(
      (initial) => initial.target === track.target && initial.property === track.property,
    ),
  )
}

function lengthOf(rows: TimelineTrack[]) {
  return Math.max(0, ...rows.map((track) => track.duration))
}

const timelineResult = computed(() => {
  try {
    const all = timelineTracks(
      selectedInspection.value,
      model.value,
      compositionFrom.value,
      compositionTo.value,
      identities.value,
      phase.value,
    )
    const rows = recording ? recordedTracks(all, recording) : all
    const lengths = group.map(({ record, inspection, overlay }) => {
      if (record === recording) {
        return lengthOf(rows)
      }
      const other = timelineTracks(
        overlay.inspection,
        inspection.definition,
        record.from,
        record.to,
        record.transitions,
        record.phase,
      )
      return lengthOf(recordedTracks(other, record))
    })
    return { tracks: rows, durations: lengths }
  } catch (error) {
    return { tracks: [], durations: group.map(() => 0), error }
  }
})
const tracks = computed(() => timelineResult.value.tracks)
const durations = computed(() => timelineResult.value.durations)
const duration = computed(() => Math.max(lengthOf(tracks.value), ...durations.value))
const { time, playing, speed, loop, stop, seek, play, setPreferences } = usePlayback(
  props.controller,
  duration,
  prepare,
)
onMounted(() => {
  if (recording && !timelineResult.value.error) {
    loop.value = false
    void play()
  }
})

function toggleSolo() {
  solo.value = !solo.value
  props.controller.setSolo(solo.value)
  if (props.controller.previewActive) {
    props.controller.refreshPreview(time.value)
  } else {
    void seek(time.value)
  }
}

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

const sources = computed(
  () =>
    new Map(
      tracks.value.map((track) => [
        track.path,
        phase.value
          ? lifecycleProvenance(
              candidateInspection.value,
              phase.value,
              compositionTo.value,
              track.target,
              track.property,
            )
          : trackProvenance(
              candidateInspection.value,
              compositionFrom.value,
              compositionTo.value,
              identities.value,
              track.target,
              track.property,
            ),
      ]),
    ),
)
const selectionProvenance = computed(
  () => selection.value && sources.value.get(selection.value.path),
)
const variables = computed(() =>
  candidateInspection.value.fields.filter((field) => /\/let\/[^/]+\/value$/.test(field.path)),
)
const variableInputs = new Map<string, HTMLInputElement>()
const frames = ref(false)
const fps = ref(30)
const timeScale = computed(() => (frames.value ? fps.value / 1000 : 1))
const advanced = ref(false)

function focusVariable(path: string) {
  variableInputs.get(path)!.focus()
}

function selectPoint(track: TimelineTrack, offset?: number) {
  advanced.value = true
  choose(track, offset)
  if (offset !== undefined) {
    void seek(track.duration * offset)
  }
}

function selectedOffset(track: TimelineTrack) {
  // Only zero-duration tracks need a selection to disambiguate coincident keys.
  return track === selection.value && !track.duration ? selected.value!.offset : undefined
}

function selectRow(track: TimelineTrack) {
  stop()
  advanced.value = false
  choose(track, selectedOffset(track))
}

function editRow(track: TimelineTrack, edits: Edit[]) {
  selectRow(track)
  void editComposition(edits)
}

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
      identities.value,
      phase.value,
    )

    if (reply && current === generation) {
      candidateInspection.value = reply
      model.value = reply.definition
    }

    if (current !== generation || !props.controller.previewActive) {
      // Dismissing history while validation is in flight must not discard typed edits.
      return recording ? undefined : false
    }

    time.value = Math.min(time.value, duration.value)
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

async function editComposition(edits: Edit[]) {
  following.value = false
  endPreview()
  const editingSelection = selected.value
  const previous = props.controller.draft
  const candidate = [...previous, ...edits]
  props.controller.setDraft(candidate)
  const succeeded = await prepare()

  if (succeeded === false && props.controller.draft === candidate) {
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

function setStart(value: Composition, mounted = true, follow = false) {
  following.value = follow
  phase.value = mounted ? undefined : 'enter'
  compositionFrom.value = copyComposition(value)
  compositionTo.value = mounted ? destination(model.value, value) : copyComposition(value)
  chosen.value = []
  selected.value = undefined
  time.value = 0
}

function start(value: Composition, mounted: boolean) {
  endPreview()
  setStart(value, mounted)
  void prepare()
}

function followApp() {
  endPreview()
  setStart(live.value, true, true)
}

function changeComposition(
  value: Composition,
  lifecycle?: LifecyclePhase,
  removed: readonly string[] = [],
) {
  following.value = false
  phase.value = lifecycle
  if (lifecycle === 'leave') {
    chosen.value = []
    compositionFrom.value = copyComposition(value)
  }
  compositionTo.value = value
  chosen.value = chosen.value.filter(
    (identity) =>
      !removed.includes(identity.layer) &&
      compatibleTransition(model.value, compositionFrom.value, compositionTo.value, identity),
  )
  changeDirection()
}

function chooseTransition(identity: CompositionTransition, to: Composition, removed: string[]) {
  following.value = false
  phase.value = undefined
  endPreview()
  chosen.value = [
    ...chosen.value.filter(
      (item) => item.layer !== identity.layer && !removed.includes(item.layer),
    ),
    identity,
  ]
  const next = selectTransition(model.value, compositionFrom.value, to, identity)
  compositionFrom.value = next.from
  compositionTo.value = next.to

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
  const latest = selectedBinding.runtime.composition
  const next = pointerSnapshot()
  const released = pointer.some((active, index) => active && !next[index])
  pointer = next

  if (!sameComposition(live.value, latest)) {
    const release =
      released &&
      Object.keys(latest.states).every((name) => latest.states[name] === live.value.states[name]) &&
      Object.keys(latest.layers).every((name) => !latest.layers[name] || live.value.layers[name])
    live.value = copyComposition(latest)
    if (following.value && !release) {
      setStart(latest, true, true)
    }
  }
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
  <p v-if="timelineResult.error" role="alert">{{ String(timelineResult.error) }}</p>
  <Teleport :to="timelineHost" :disabled="!timelineHost">
    <div class="playback" :class="{ historical: recording }">
      <CompositionSelectors
        v-if="!recording"
        :layers="layers"
        :from="compositionFrom"
        :to="compositionTo"
        :identities="identities"
        :live="live"
        :mounted="phase !== 'enter'"
        :summary-host="summaryHost"
        :phase="phase"
        @start="start"
        @follow="followApp"
        @destination="changeComposition"
        @transition="chooseTransition"
      />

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
        <AppButton v-if="group.length > 1" compact :aria-pressed="solo" @click="toggleSolo"
        >Solo</AppButton>
        <AppSelect
          aria-label="Speed"
          class="speed-select"
          compact
          title="Speed"
          :value="speed"
          @change="setPreferences(Number(($event.target as HTMLSelectElement).value), loop)"
        >
          <option v-for="rate in [0.1, 0.25, 0.5, 1]" :key="rate" :value="rate">{{ rate }}×</option>
        </AppSelect>
        <AppButton
          aria-label="Loop"
          compact
          icon
          title="Loop"
          :aria-pressed="loop"
          @click="setPreferences(speed, !loop)"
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
            Math.round(time * timeScale)
          }}</span> / {{ Math.round(duration * timeScale) }} {{ frames ? 'f' : 'ms' }}</span>
        <AppButton
          aria-label="Show frames"
          compact
          :aria-pressed="frames"
          @click="frames = !frames"
        >Frames</AppButton>
        <AppInput
          v-if="frames"
          aria-label="Frames per second"
          class="fps"
          compact
          min="1"
          step="any"
          type="number"
          :value="fps"
          @change="fps = Math.max(1, Number(($event.target as HTMLInputElement).value))"
        />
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
                >{{ Math.round(tick * timeScale) }}</span>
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
          <template v-if="group.length > 1">
            <AppButton
              v-for="({record}, index) in group"
              :key="record.id"
              class="target-row"
              data-testid="history-member"
              :aria-pressed="record === recording"
              :disabled="!!controller.draft.length || busy"
              @click="record !== recording && controller.select(record.id).catch(report)"
            >
              <span class="target-name"
              >{{ index + 1 }} · {{ record.name }} {{ record.phase }} · {{ record.initial[0].target }}</span>
              <span class="summary"><i
                  class="motion-band"
                  :style="{ inlineSize: (durations[index] / extent) * 100 + '%' }"
                /></span>
            </AppButton>
          </template>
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
                @select="selectPoint(track, $event)"
              /></template>
          </template>
          <div aria-hidden="true" class="playhead-overlay"><span /></div>
        </div>
      </div>
    </div>
  </Teleport>
  <section aria-label="Properties" class="properties">
    <strong>Properties</strong>
    <template v-for="target in targets" :key="target">
      <strong class="target">{{ target }}</strong>
      <PropertyRow
        v-for="track in tracks.filter(item=>item.target===target)"
        :key="track.path"
        :track="track"
        :source="sources.get(track.path)!"
        :time="time"
        :element="selectedInspection.targetElement?.(target)"
        :active="active"
        :selected-offset="selectedOffset(track)"
        :selected="track === selection"
        @edit="editRow(track, $event)"
        @select="selectRow(track)"
        @seek="selectRow(track);seek($event)"
        @variable="focusVariable"
      />
    </template>
    <div v-if="variables.length">
      <strong>Variables</strong>
      <label v-for="variable in variables" :key="variable.path" :for="variable.path">{{ variable.path.split('/').at(-2) }}
        <AppInput
          :id="variable.path"
          :ref="(input) => {
            if (input) variableInputs.set(variable.path, (input as { $el: HTMLInputElement }).$el)
            else variableInputs.delete(variable.path)
          }"
          compact
          :value="variable.value"
          @change="
            editComposition([
              { op: 'set', path: variable.path, value: ($event.target as HTMLInputElement).value },
            ])
          "
        />
      </label>
    </div>
  </section>
  <CompositionInspector
    v-if="selection"
    :compact="!advanced"
    :track="selection"
    :provenance="selectionProvenance!"
    :offset="selected?.offset"
    :pending="selected?.pending"
    @add="add(selection!, time / selection!.duration)"
    @edit="editComposition"
    @error="report"
  />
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
  grid-template-rows: auto auto minmax(80px, 1fr);
  block-size: 100%;

  &.historical {
    grid-template-rows: auto minmax(80px, 1fr);
  }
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

.motion-band {
  display: block;
  margin-block-start: 10px;
  block-size: 4px;
  border-radius: 2px;
  background: var(--liva-playhead);
}

.summary span {
  position: absolute;
  inset-block-start: 50%;
  inline-size: 4px;
  block-size: 4px;
  background: var(--liva-playhead);
  transform: translate(-50%, -50%) rotate(45deg);
}

.properties {
  padding: 8px;
}

.target {
  display: flex;
  align-items: center;
  min-block-size: var(--liva-compact-control-size);
  overflow-wrap: anywhere;
}

.fps {
  inline-size: 64px;
}
</style>
