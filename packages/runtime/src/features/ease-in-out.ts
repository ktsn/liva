import { easeInOut } from '../evaluation/constants.ts'
import type { Feature } from '../execution/feature.ts'

export const easeInOutFeature = {
  id: 'easeInOut',
  scope: () => ({ constants: { easeInOut } }),
} satisfies Feature
