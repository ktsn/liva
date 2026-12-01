import { planControllerBindings, planControllerPresentation } from './controller-planning.ts'
import { resolveComposition, type LayerResolution } from '../../composition/layers.ts'
import type { VariableValues } from '../../evaluation/expression.ts'
import { isCssProperty, type Definition } from '../../model/definition.ts'
import type { ControllerBinding } from './controller-planning.ts'
import type { ReceiverAddresses } from '../../execution/presentation-planner.ts'
import { evaluate } from '../../evaluation/expression.ts'
import { propertyController } from '../../motion/controllers.ts'

export interface ControllerPresentationPort {
  /** Live owners release when no selected declaration requests a controller. */
  releaseControllers?(time: number): void
  observeReceivers(
    resolution: LayerResolution,
    targets: ReadonlySet<string>,
  ): readonly ReceiverAddresses[]
  applyControllers(
    bindings: readonly ControllerBinding[],
    values: VariableValues,
    time: number,
  ): ReadonlyMap<string, string | undefined>
}

export function renderControllerBindings(
  bindings: readonly ControllerBinding[],
  values: VariableValues,
): ReadonlyMap<string, string | undefined> {
  const outputs = new Map<string, string | undefined>()

  for (const binding of bindings) {
    const snapshot = evaluate(binding.expression, values)
    const controller = propertyController(snapshot)
    outputs.set(
      layerPropertyKey(binding.target, binding.property),
      controller.render(binding.property, snapshot),
    )
  }

  return outputs
}
import { layerPropertyKey } from '../../execution/presentation-planner.ts'

/** Resolves controller ownership and values through shared live/isolated browser phases. Times use performance-clock milliseconds. */
export function resolveControllerPresentation(
  execution: ControllerPresentationPort,
  definition: Definition,
  resolution: LayerResolution,
  values: VariableValues,
  time: number,
): LayerResolution {
  const targets = new Set(
    resolution.presentation.targets
      .filter((target) => target.properties.some((property) => property.binding))
      .map((target) => target.name),
  )

  if (targets.size === 0) {
    execution.releaseControllers?.(time)

    return resolution
  }

  const normal = resolveComposition(
    {
      ...definition,
      layers: definition.layers.map((layer) => ({
        ...layer,
        targets: layer.targets.map((target) => ({
          ...target,
          properties: target.properties.filter(
            (property) => !isCssProperty(property) || property.value.kind !== 'binding',
          ),
        })),
        states: layer.states?.map((state) => ({
          ...state,
          targets: state.targets.map((target) => ({
            ...target,
            properties: target.properties.filter(
              (property) => !isCssProperty(property) || property.value.kind !== 'binding',
            ),
          })),
        })),
      })),
    },
    values,
    resolution.composition,
  )
  const receivers = execution.observeReceivers(resolution, targets)
  const bindings = planControllerBindings(resolution, receivers)
  const outputs = new Map(execution.applyControllers(bindings, values, time))

  for (const receiver of receivers) {
    for (const property of receiver.fallbacks)
      outputs.set(layerPropertyKey(receiver.target, property), undefined)
  }

  return planControllerPresentation(resolution, normal, outputs, definition)
}
