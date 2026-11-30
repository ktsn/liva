import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import type { Feature } from '../execution/feature.ts'

const stepEnd = /* @__PURE__ */ Object.freeze({
  kind: 'easing',
  css: 'step-end',
}) satisfies RuntimeValue

export const stepEndFeature = {
  id: 'stepEnd',
  scope: () => ({ constants: { stepEnd } }),
} satisfies Feature
