import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import type { Feature } from '../execution/feature.ts'

const easeOut = /* @__PURE__ */ Object.freeze({
  kind: 'easing',
  css: 'ease-out',
}) satisfies RuntimeValue

export const easeOutFeature = {
  id: 'easeOut',
  scope: () => ({ constants: { easeOut } }),
} satisfies Feature
