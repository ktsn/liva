import { instant } from '../evaluation/constants.ts'
import type { Feature } from '../execution/feature.ts'

export const instantFeature = {
  id: 'instant',
  scope: () => ({ constants: { instant } }),
} satisfies Feature
