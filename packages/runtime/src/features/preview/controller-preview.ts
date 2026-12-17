import { layerTargets } from '../../composition/layers.ts'
import { evaluate, type VariableValues } from '../../evaluation/expression.ts'
import type { CandidatePresentationInput } from '../../execution/feature.ts'
import { layerPropertyKey } from '../../model/presentation.ts'
import { collectDefinitionFacts } from '../../model/targets.ts'
import type { Definition } from '../../model/definition.ts'
import type { RuntimeValue } from '../../evaluation/reactive-value.ts'
import { propertyController } from '../../motion/controllers.ts'
import { encodeProperty } from '../../motion/property-codec.ts'
import { controllerAddresses } from './controller-addresses.ts'
import { resolveControllerPresentation } from '../controller/controller-presentation.ts'
import type { ControllerBinding } from '../controller/controller-planning.ts'
import type { LetBindingGraph } from '../../evaluation/let-bindings.ts'

export function receivingAddresses(definition: Definition, graph: LetBindingGraph) {
  return controllerAddresses(graph.nodes, layerTargets(definition))
}

/**
 * Freezes attached controller observations before temporary styles reach their receivers.
 * @yields A cleanup for each successfully held observation, in declaration order.
 */
export function* holdControllerSnapshots(
  definition: Definition,
  values: VariableValues,
): Iterable<() => void> {
  const controllers = new Set(
    collectDefinitionFacts(definition).controllers.flatMap(({ property }) => {
      const expression = property.value.expression

      return expression.kind === 'reference' && !Object.hasOwn(values, expression.path[0])
        ? []
        : [propertyController(evaluate(expression, values))]
    }),
  )
  const time = performance.now()

  for (const controller of controllers) {
    yield controller.holdSnapshot(time)
  }
}

/** Formats an attached controller observation for the candidate cascade. */
export function renderControllerSnapshot(
  property: string,
  snapshot: RuntimeValue,
): string | undefined {
  if (typeof snapshot !== 'object' || snapshot.attached !== true) {
    return undefined
  }

  const value = snapshot.value

  if (typeof value === 'number') {
    return encodeProperty(property, [value])
  }

  if (
    typeof value === 'object' &&
    typeof value.x === 'number' &&
    typeof value.y === 'number' &&
    typeof value.z === 'number'
  ) {
    return encodeProperty(property, [value.x, value.y, value.z])
  }

  return undefined
}

function renderControllerBindings(bindings: readonly ControllerBinding[], values: VariableValues) {
  return new Map(
    bindings.map((binding) => {
      const snapshot = evaluate(binding.expression, values)
      propertyController(snapshot)

      return [
        layerPropertyKey(binding.target, binding.property),
        renderControllerSnapshot(binding.property, snapshot),
      ]
    }),
  )
}

export function resolveCandidateControllers({
  observeReceivers,
  definition,
  resolution,
  values,
  time,
}: CandidatePresentationInput) {
  return resolveControllerPresentation(
    { observeReceivers, applyControllers: renderControllerBindings },
    definition,
    resolution,
    values,
    time,
  )
}
