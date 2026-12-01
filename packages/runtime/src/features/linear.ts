import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import type { Feature } from '../execution/feature.ts'

const linear = /* @__PURE__ */ Object.freeze({
  kind: 'easing',
  css: 'linear',
}) satisfies RuntimeValue

export const linearFeature = {
  id: 'linear',
  scope: () => ({ constants: { linear } }),
} satisfies Feature
