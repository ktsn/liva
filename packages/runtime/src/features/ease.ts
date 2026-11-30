import { ease } from '../evaluation/constants.ts'
import type { Feature } from '../execution/feature.ts'

export const easeFeature = {
  id: 'ease',
  scope: () => ({ constants: { ease } }),
} satisfies Feature
