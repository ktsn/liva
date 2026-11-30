import { drag } from '../builtins/drag.ts'
import { reactiveBuiltinFeature } from './reactive.ts'

export const dragFeature = /* @__PURE__ */ reactiveBuiltinFeature('drag', drag)
