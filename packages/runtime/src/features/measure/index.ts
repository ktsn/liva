import { measure } from './measure.ts'
import { reactiveBuiltinFeature } from '../reactive/index.ts'

export const measureFeature = /* @__PURE__ */ reactiveBuiltinFeature('measure', measure)
