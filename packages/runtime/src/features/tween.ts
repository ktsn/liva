import { tween } from '../evaluation/timing-builtins.ts'
import type { Feature } from '../execution/feature.ts'

export const tweenFeature = {
  id: 'tween',
  scope: () => ({ functions: { tween } }),
} satisfies Feature
