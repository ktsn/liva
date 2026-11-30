import { stepEnd } from '../evaluation/constants.ts'
import type { Feature } from '../execution/feature.ts'

export const stepEndFeature = {
  id: 'stepEnd',
  scope: () => ({ constants: { stepEnd } }),
} satisfies Feature
