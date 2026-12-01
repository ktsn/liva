import { timeout } from './timeout.ts'
import { reactiveBuiltinFeature } from '../reactive/index.ts'

export const timeoutFeature = /* @__PURE__ */ reactiveBuiltinFeature('timeout', timeout)
