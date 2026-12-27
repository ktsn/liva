<script setup lang="ts">
import { computed, ref, watch, onScopeDispose } from 'vue'
import { propertyAt, numericProperty } from '../property.ts'
import type { TimelineTrack } from '../timeline.ts'
import type { TrackProvenance } from '../provenance.ts'
import type { Edit } from '../communication/protocol.ts'
import AppButton from './common/AppButton.vue'

const props = defineProps<{
  surface: HTMLElement
  scale: number
  element?: HTMLElement
  tracks: TimelineTrack[]
  sources: Map<string, TrackProvenance>
  selectedOffset: (track: TimelineTrack) => number | undefined
  time: number
}>()
const emit = defineEmits<{
  start: []
  move: [values: Record<string, string>]
  edit: [edits: Edit[]]
}>()
const moving = ref(false)
const positions = computed(() => {
  const translate = props.tracks.some((track) => track.property === 'translate')
  return props.tracks.filter((track) =>
    translate ? track.property === 'translate' : ['left', 'top'].includes(track.property),
  )
})
let cancel: (() => void) | undefined

function start(event: PointerEvent) {
  const element = props.element!
  const handle = event.currentTarget as HTMLElement
  const box = element.getBoundingClientRect()
  const surface = props.surface.getBoundingClientRect()
  const x = (event.clientX - surface.left) / props.scale
  const y = (event.clientY - surface.top) / props.scale
  if (event.button !== 0 || x < box.left || x > box.right || y < box.top || y > box.bottom) {
    return
  }

  emit('start')
  const fields = positions.value.flatMap((track) => {
    const point = propertyAt(
      track,
      props.sources.get(track.path)!,
      props.time,
      props.selectedOffset(track),
    )
    if (!point.editable || point.existing?.text.includes('${')) {
      return []
    }
    const axes = numericProperty(
      track.property,
      point.evaluated ?? getComputedStyle(element).getPropertyValue(track.property),
      element,
    )
    if (!axes?.every((axis) => axis.factors.px)) {
      return []
    }
    return [{ track, axes, point }]
  })
  const events = new AbortController()
  const { signal } = events
  let edits: Edit[] = []
  let animation: Animation | undefined
  handle.setPointerCapture(event.pointerId)
  cancel = () => {
    events.abort()
    animation?.cancel()
    emit('move', {})
    cancel = undefined
  }

  handle.addEventListener(
    'pointermove',
    (e) => {
      const values: Record<string, string> = {}
      const styles: Record<string, string> = {}
      edits = []
      for (const { track, axes, point } of fields) {
        const deltas = axes.map(
          (axis, i) =>
            (i || track.property === 'top'
              ? e.clientY - event.clientY
              : e.clientX - event.clientX) /
            props.scale /
            axis.factors[axis.unit],
        )
        if (!deltas.some(Boolean)) {
          continue
        }
        const text = axes
          .map((axis, i) => Number((axis.number + deltas[i]).toFixed(8)) + axis.unit)
          .join(' ')
        values[track.path] = text
        styles[track.property] = text
        edits.push(...point.change(text))
      }
      animation?.cancel()
      animation = element.animate([styles, styles], { duration: 1, fill: 'both' })
      emit('move', values)
    },
    { signal },
  )
  handle.addEventListener('lostpointercapture', cancel, { signal })
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') {
        moving.value = false
      }
    },
    { signal },
  )
  handle.addEventListener(
    'pointerup',
    () => {
      cancel!()
      if (edits.length) {
        emit('edit', edits)
      }
    },
    { signal },
  )
}

watch([moving, () => props.time, () => props.element], () => cancel?.())
onScopeDispose(() => cancel?.())
</script>

<template>
  <AppButton
    v-if="element && positions.length"
    compact
    :aria-pressed="moving"
    @click="moving = !moving"
  >Move on canvas</AppButton>
  <Teleport v-if="moving && element" :to="surface">
    <div class="move" @pointerdown="start" />
  </Teleport>
</template>

<style scoped>
.move {
  position: absolute;
  inset: 0;
  cursor: move;
  touch-action: none;
}
</style>
