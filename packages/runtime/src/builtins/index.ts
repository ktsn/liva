import { standardFeatureScope } from '../execution/standard-features.ts'
import type { FunctionResult, RuntimeValue } from '../evaluation/reactive-value.ts'

export type { FunctionResult, RuntimeValue } from '../evaluation/reactive-value.ts'

export function callBuiltin(
  name: string,
  args: Readonly<Record<string, RuntimeValue>>,
): FunctionResult {
  const { reactive } = standardFeatureScope
  const implementation = Object.hasOwn(reactive, name) ? reactive[name] : undefined

  if (!implementation) throw new Error(`Unknown function: ${name}`)

  return implementation(args)
}
