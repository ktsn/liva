import { drag } from './drag.ts'
import { reactiveBuiltinFeature } from '../reactive/index.ts'

export const dragFeature = /* @__PURE__ */ reactiveBuiltinFeature('drag', drag)
