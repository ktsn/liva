import { link } from './link.ts'
import { reactiveBuiltinFeature } from '../reactive/index.ts'

export const linkFeature = /* @__PURE__ */ reactiveBuiltinFeature('link', link)
