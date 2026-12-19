import { link } from './link.ts'
import { reactiveBuiltinFeature } from '../reactive/index.ts'

export const linkFeature = /* @__PURE__ */ reactiveBuiltinFeature('link', link)

// The compiler supplies a fixed zero input and the receiver's scalar/XYZ shape.
export const holdFeature = /* @__PURE__ */ reactiveBuiltinFeature('hold', link)
