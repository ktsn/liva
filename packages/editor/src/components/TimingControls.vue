<script setup lang="ts">
import AppButton from './common/AppButton.vue'
import AppInput from './common/AppInput.vue'
import AppSelect from './common/AppSelect.vue'
import TimingParameter from './TimingParameter.vue'
import { computed, ref, useId, watch } from 'vue'
import { sampleSpring, type Timing } from '@liva-ui/runtime'

const props = withDefaults(defineProps<{ timing?: Timing; actionLabel?: string }>(), {
  actionLabel: 'Apply timing',
})
const emit = defineEmits<{ apply: [timing: Timing] }>()
const id = useId()
const kind = ref<Timing['kind'] | 'instant'>('tween')
const duration = ref(350)
const bounce = ref(0.25)
const stiffness = ref(300)
const damping = ref(20)
const mass = ref(1)
const defaultEasing = ref('linear')

watch(
  // Layout inspection recreates equivalent timing objects while the user is editing.
  () => JSON.stringify(props.timing),
  () => {
    const timing = props.timing
    kind.value =
      timing?.kind === 'tween' && timing.durationMs === 0 ? 'instant' : (timing?.kind ?? 'tween')
    duration.value = timing && timing.kind !== 'spring-physics' ? timing.durationMs : 350

    if (timing?.kind === 'tween') {
      defaultEasing.value = timing.easing
    }

    if (timing?.kind === 'spring-duration') {
      bounce.value = timing.bounce
    }

    if (timing?.kind === 'spring-physics') {
      stiffness.value = timing.stiffness
      damping.value = timing.damping
      mass.value = timing.mass
    }
  },
  { immediate: true },
)

const steps = ref(4)
const position = ref('jump-end')
const points = ref([0.25, 0.1, 0.25, 1])

watch(
  defaultEasing,
  (value) => {
    const match = /^steps\((\d+),\s*([\w-]+)\)$/.exec(value)
    if (match) {
      steps.value = Number(match[1])
      position.value = match[2]
    }
    if (value.startsWith('cubic-bezier(')) {
      points.value = value.slice(13, -1).split(',').map(Number)
    }
  },
  { immediate: true },
)

const easing = computed(() =>
  defaultEasing.value.startsWith('steps')
    ? 'steps(' + steps.value + ', ' + position.value + ')'
    : defaultEasing.value.startsWith('cubic-bezier')
      ? 'cubic-bezier(' + points.value.join(', ') + ')'
      : defaultEasing.value,
)

const candidate = computed(() => {
  const timing: Timing =
    kind.value === 'instant'
      ? { kind: 'tween', durationMs: 0, easing: 'linear' }
      : kind.value === 'tween'
        ? { kind: 'tween', durationMs: duration.value, easing: easing.value }
        : kind.value === 'spring-duration'
          ? { kind: 'spring-duration', durationMs: duration.value, bounce: bounce.value }
          : {
              kind: 'spring-physics',
              stiffness: stiffness.value,
              damping: damping.value,
              mass: mass.value,
            }
  return timing
})

const graph = computed(() => {
  const timing = candidate.value
  try {
    let samples
    let ms
    if (timing.kind === 'tween') {
      ms = timing.durationMs
      const effect = new KeyframeEffect(null, [], {
        duration: 100,
        fill: 'both',
        easing: timing.easing,
      })
      const animation = new Animation(effect, null)
      samples = Array.from({ length: 101 }, (_, i) => {
        animation.currentTime = i
        return { time: i / 100, value: effect.getComputedTiming().progress! }
      })
    } else {
      const spring = sampleSpring(timing)
      samples = spring.samples
      ms = spring.durationMs
    }
    return {
      ms,
      line: samples.map(({ time, value }) => [time * 200, 80 - value * 60].join(',')).join(' '),
    }
  } catch (error) {
    return { error: String(error) }
  }
})
</script>

<template>
  <form @submit.prevent="emit('apply', candidate)">
    <label class="mode" :for="id + '-kind'">Timing<AppSelect
        :id="id + '-kind'"
        v-model="kind"
        aria-label="Timing mode"
      >
        <option value="tween">Tween</option>
        <option value="instant">Instant</option>
        <option value="spring-duration">Duration spring</option>
        <option value="spring-physics">Physics spring</option>
      </AppSelect></label>
    <template v-if="kind !== 'instant'">
      <p v-if="graph.error" role="alert">{{ graph.error }}</p>
      <figure v-else class="plot">
        <figcaption>{{ Math.round(graph.ms!) }} ms</figcaption>
        <svg aria-label="Timing curve" preserveAspectRatio="none" viewBox="-2 -4 204 108">
          <path d="M0 20H200M0 80H200" stroke="var(--liva-border-control)" stroke-dasharray="3 3" />
          <polyline :points="graph.line" fill="none" stroke="currentColor" stroke-width="1.5" />
        </svg>
      </figure>
    </template>
    <TimingParameter
      v-if="kind === 'tween' || kind === 'spring-duration'"
      v-model="duration"
      label="Duration (ms)"
      name="Track duration"
      :min="kind === 'tween' ? 0 : 1"
      :max="5000"
      :step="1"
    />
    <label v-if="kind === 'tween'" :for="id + '-easing'">Default easing<AppSelect
        :id="id + '-easing'"
        v-model="defaultEasing"
        aria-label="Track easing"
      >
        <option value="linear">linear</option><option value="ease">ease</option>
        <option value="ease-in">easeIn</option><option value="ease-out">easeOut</option><option
          value="ease-in-out"
        >easeInOut</option>
        <option value="step-start">stepStart</option><option value="step-end">stepEnd</option>
        <option value="steps">steps</option><option value="cubic-bezier">cubic-bezier</option>
        <option
          v-if="![
            'linear',
            'ease',
            'ease-in',
            'ease-out',
            'ease-in-out',
            'step-start',
            'step-end',
            'steps',
            'cubic-bezier',
          ].includes(defaultEasing)"
          :value="defaultEasing"
        >{{ defaultEasing }}</option>
      </AppSelect></label>
    <div v-if="kind === 'tween' && defaultEasing.startsWith('steps')" class="pair">
      <label :for="id + 'count'">Count<AppInput
          :id="id + 'count'"
          v-model.number="steps"
          type="number"
          :min="position === 'jump-none' ? 2 : 1"
          required
        /></label>
      <label :for="id + 'position'">Position<AppSelect :id="id + 'position'" v-model="position"><option
            v-for="item in ['jump-start','jump-end','jump-none','jump-both','start','end']"
            :key="item"
          >{{ item }}</option></AppSelect></label>
    </div>
    <div v-if="kind === 'tween' && defaultEasing.startsWith('cubic-bezier')" class="pair">
      <label v-for="(name, i) in ['x1','y1','x2','y2']" :key="name" :for="id + name">{{ name }}<AppInput
          :id="id + name"
          v-model.number="points[i]"
          step="any"
          type="number"
          :min="i % 2 ? undefined : 0"
          :max="i % 2 ? undefined : 1"
          required
        /></label>
    </div>
    <TimingParameter
      v-if="kind === 'spring-duration'"
      v-model="bounce"
      label="Bounce"
      name="Bounce"
      :min="0"
      :max="0.99"
      :limit="0.99"
      :step="0.01"
    />
    <template v-if="kind === 'spring-physics'">
      <TimingParameter
        v-model="stiffness"
        label="Stiffness"
        name="Stiffness"
        :min="0.01"
        :max="1000"
        :step="0.01"
      />
      <TimingParameter
        v-model="damping"
        label="Damping"
        name="Damping"
        :min="0.01"
        :max="100"
        :step="0.01"
      />
      <TimingParameter v-model="mass" label="Mass" name="Mass" :min="0.01" :max="10" :step="0.01" />
    </template>
    <AppButton type="submit" :disabled="!!graph.error">{{ actionLabel }}</AppButton>
  </form>
</template>

<style scoped>
.mode {
  display: grid;
  grid-template-columns: 6em 1fr;
  align-items: center;
  gap: 4px;
}

.plot {
  margin: 0;
  text-align: end;
  color: var(--liva-text-muted);
  font-variant-numeric: tabular-nums;

  & > svg {
    display: block;
    inline-size: 100%;
    block-size: 112px;
    color: var(--liva-text);
  }
}

.pair {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(52px, 1fr);
  gap: 4px;
}
</style>
