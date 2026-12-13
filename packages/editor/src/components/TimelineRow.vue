<script setup lang="ts">
import AppButton from './common/AppButton.vue'
import type { TimelineTrack } from '../timeline.ts'

defineProps<{
  track: TimelineTrack
  extent: number
  selected?: number
}>()
const emit = defineEmits<{ select: [offset?: number] }>()
</script>

<template>
  <div class="row">
    <AppButton
      class="name"
      :aria-label="`Select ${track.target}.${track.property}`"
      @click="emit('select')"
    >
      {{ track.property }}
    </AppButton>
    <div class="lane" :data-track="`${track.target}.${track.property}`">
      <div class="band" :style="{ inlineSize: `${(track.duration / extent) * 100}%` }" />
      <AppButton
        v-for="frame in track.frames"
        :key="frame.offset"
        class="key"
        :class="{
          implicit: !track.explicit.some((f) => f.offset === frame.offset),
          selected: selected === frame.offset,
        }"
        :style="{
          insetInlineStart: `${((frame.offset * track.duration) / extent) * 100}%`,
        }"
        :aria-label="
          `${track.target}.${track.property} ${Math.round(frame.offset * 100000) / 1000}%`
        "
        @click="emit('select', frame.offset)"
      />
    </div>
  </div>
</template>

<style scoped>
.row {
  display: grid;
  grid-template-columns: var(--timeline-label-width) minmax(250px, 1fr);
  block-size: var(--liva-timeline-row-size);
}

.name {
  position: sticky;
  inset-inline-start: 0;
  z-index: 7;
  text-align: start;
  padding-block: 0;
  padding-inline: 30px 10px;
  border: 0;
  border-radius: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lane {
  position: relative;
  z-index: 8;
  clip-path: inset(-10px 0 -1px calc(var(--scroll-left) - 10px));
  background-image: linear-gradient(to right, var(--liva-grid) 1px, transparent 1px);
  background-size: var(--grid-step) 100%;
}

.band {
  position: absolute;
  inset-block-start: 50%;
  block-size: 2px;
  background: var(--liva-playhead);
  min-inline-size: 1px;
  transform: translateY(-50%);
}

.key {
  position: absolute;
  inset-block-start: 50%;
  display: grid;
  place-items: center;
  inline-size: 16px;
  block-size: 16px;
  padding: 0;
  background: transparent;
  transform: translate(-50%, -50%);
  z-index: 4;

  /* Center the diamond independently of its pointer target. */
  &::before {
    content: '';
    box-sizing: border-box;
    inline-size: 6px;
    block-size: 6px;
    border: 1px solid var(--liva-playhead);
    background: var(--liva-playhead);
    transform: rotate(45deg);
  }

  &.implicit::before {
    background: var(--liva-surface-input);
  }

  &.selected {
    outline: 2px solid var(--liva-keyframe-selected);
    outline-offset: 1px;
    z-index: 5;
  }
}
</style>
