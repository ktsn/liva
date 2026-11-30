import { standardFeatures, standardFeatureScope } from '../../execution/standard-features.ts'
import { reactiveFeature } from '../../features/reactive/index.ts'
import type { MotionFeatures } from '../../execution/motion-features.ts'
import type { FunctionResult, RuntimeValue } from '../../evaluation/reactive-value.ts'

export type { FunctionResult, RuntimeValue } from '../../evaluation/reactive-value.ts'

export function callBuiltin(
  name: string,
  args: Readonly<Record<string, RuntimeValue>>,
): FunctionResult {
  const { reactive } = standardFeatureScope
  const implementation = Object.hasOwn(reactive, name) ? reactive[name] : undefined

  if (!implementation) throw new Error(`Unknown function: ${name}`)

  return implementation(args)
}

/** Exercises the normal catalog with a spyable dispatcher for reactive calls. */
export function testMotionFeatures(
  call: typeof callBuiltin,
  mockNames: readonly string[],
): MotionFeatures {
  const names = [...Object.keys(standardFeatureScope.reactive), ...mockNames]
  const reactive = Object.fromEntries(
    names.map((name) => [name, (args: Readonly<Record<string, RuntimeValue>>) => call(name, args)]),
  )

  return [
    ...standardFeatures,
    {
      id: 'test-builtins',
      scope: () => ({ reactive }),
      requires: [reactiveFeature],
    },
  ]
}
