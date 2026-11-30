import { easeIn } from '../evaluation/constants.ts'
import type { Feature } from '../execution/feature.ts'

export const easeInFeature = {
  id: 'easeIn',
  scope: () => ({ constants: { easeIn } }),
} satisfies Feature
