import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import type { Feature } from '../execution/feature.ts'

const instant = /* @__PURE__ */ Object.freeze({
  kind: 'tween',
  durationMs: 0,
  easing: 'linear',
}) satisfies RuntimeValue

export const instantFeature = {
  id: 'instant',
  scope: () => ({ constants: { instant } }),
} satisfies Feature
