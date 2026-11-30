import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import type { Feature } from '../execution/feature.ts'

const ease = /* @__PURE__ */ Object.freeze({
  kind: 'easing',
  css: 'ease',
}) satisfies RuntimeValue

export const easeFeature = {
  id: 'ease',
  scope: () => ({ constants: { ease } }),
} satisfies Feature
