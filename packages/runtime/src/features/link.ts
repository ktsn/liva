import { link } from '../builtins/link.ts'
import { reactiveBuiltinFeature } from './reactive.ts'

export const linkFeature = /* @__PURE__ */ reactiveBuiltinFeature('link', link)
