import { spring } from '../evaluation/timing-builtins.ts'
import { springPlayback } from '../motion/spring-playback.ts'
import type { Feature } from '../execution/feature.ts'

export const springFeature = {
  id: 'spring',
  scope: () => ({ functions: { spring } }),
  playback: springPlayback,
} satisfies Feature
