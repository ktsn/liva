import { measure } from '../builtins/measure.ts'
import { reactiveBuiltinFeature } from './reactive.ts'

export const measureFeature = /* @__PURE__ */ reactiveBuiltinFeature('measure', measure)
