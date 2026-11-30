import { steps } from '../evaluation/timing-builtins.ts'
import type { Feature } from '../execution/feature.ts'

export const stepsFeature = {
  id: 'steps',
  scope: () => ({ functions: { steps } }),
} satisfies Feature
