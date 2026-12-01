import { interaction } from './interaction.ts'
import { reactiveBuiltinFeature } from '../reactive/index.ts'

export const interactionFeature = /* @__PURE__ */ reactiveBuiltinFeature('interaction', interaction)
