import { spring } from '../evaluation/timing-builtins.ts'
import { prepareSpringMotion, springMotion } from '../motion/spring-motion.ts'
import { sampleSpring } from '../motion/spring.ts'
import type { Feature } from '../execution/feature.ts'

export const springFeature = {
  id: 'spring',
  scope: () => ({ functions: { spring } }),
  playback: {
    timing: sampleSpring,
    frames: prepareSpringMotion,
    trajectory: springMotion,
  },
} satisfies Feature
