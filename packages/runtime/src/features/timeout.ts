import { timeout } from '../builtins/timeout.ts'
import { reactiveBuiltinFeature } from './reactive.ts'

export const timeoutFeature = /* @__PURE__ */ reactiveBuiltinFeature('timeout', timeout)
