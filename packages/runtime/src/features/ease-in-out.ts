import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import type { Feature } from '../execution/feature.ts'

const easeInOut = /* @__PURE__ */ Object.freeze({
  kind: 'easing',
  css: 'ease-in-out',
}) satisfies RuntimeValue

export const easeInOutFeature = {
  id: 'easeInOut',
  scope: () => ({ constants: { easeInOut } }),
} satisfies Feature
