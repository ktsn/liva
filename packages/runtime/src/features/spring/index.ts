import { spring } from '../../evaluation/timing-builtins.ts'
import { prepareSpringMotion, springMotion } from './spring-motion.ts'
import { sampleSpring } from './spring.ts'
import type { Feature } from '../../execution/feature.ts'

export const springPlaybackFeature = {
  id: 'spring',
  playback: {
    timing: sampleSpring,
    frames: prepareSpringMotion,
    trajectory: springMotion,
  },
} satisfies Feature

export const springFeature = {
  ...springPlaybackFeature,
  scope: () => ({ functions: { spring } }),
} satisfies Feature
