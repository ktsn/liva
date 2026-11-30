import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import type { Feature } from '../execution/feature.ts'

const stepStart = /* @__PURE__ */ Object.freeze({
  kind: 'easing',
  css: 'step-start',
}) satisfies RuntimeValue

export const stepStartFeature = {
  id: 'stepStart',
  scope: () => ({ constants: { stepStart } }),
} satisfies Feature
