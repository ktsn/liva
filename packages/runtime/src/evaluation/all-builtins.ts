import { standardFeatureScope } from '../execution/standard-features.ts'

export const { constants, functions } = standardFeatureScope
export const allPureBuiltins = { constants, functions }
