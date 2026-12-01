import { cubicBezier } from '../evaluation/timing-builtins.ts'
import type { Feature } from '../execution/feature.ts'

export const cubicBezierFeature = {
  id: 'cubicBezier',
  scope: () => ({ functions: { cubicBezier } }),
} satisfies Feature
