import { easeOut } from '../evaluation/constants.ts'
import type { Feature } from '../execution/feature.ts'

export const easeOutFeature = {
  id: 'easeOut',
  scope: () => ({ constants: { easeOut } }),
} satisfies Feature
