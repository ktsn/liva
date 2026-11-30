import { stepStart } from '../evaluation/constants.ts'
import type { Feature } from '../execution/feature.ts'

export const stepStartFeature = {
  id: 'stepStart',
  scope: () => ({ constants: { stepStart } }),
} satisfies Feature
