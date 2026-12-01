import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import type { Feature } from '../execution/feature.ts'

const easeIn = /* @__PURE__ */ Object.freeze({
  kind: 'easing',
  css: 'ease-in',
}) satisfies RuntimeValue

export const easeInFeature = {
  id: 'easeIn',
  scope: () => ({ constants: { easeIn } }),
} satisfies Feature
