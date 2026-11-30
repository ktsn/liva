import { interaction } from '../builtins/interaction.ts'
import { reactiveBuiltinFeature } from './reactive.ts'

export const interactionFeature = /* @__PURE__ */ reactiveBuiltinFeature('interaction', interaction)
