import { linear } from '../evaluation/constants.ts'
import type { Feature } from '../execution/feature.ts'

export const linearFeature = {
  id: 'linear',
  scope: () => ({ constants: { linear } }),
} satisfies Feature
