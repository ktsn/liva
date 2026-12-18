import { planControllerBindings, planControllerPresentation } from './controller-planning.ts'
import { renderLayerSelection, type LayerResolution } from '../../composition/layers.ts'
import type { VariableValues } from '../../evaluation/expression.ts'
import { compositionLayerSelection } from '../../composition/layer-cascade.ts'
import { isCssProperty, type Definition } from '../../model/definition.ts'
import type { ControllerBinding } from './controller-planning.ts'
import type { ReceiverAddresses } from '../../execution/presentation-planner.ts'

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

import { controllerTargets, controllerFallbacks } from '../../execution/receiver-declarations.ts'

/** Resolves controller ownership and values through shared live/isolated browser phases. Times use performance-clock milliseconds. */
export function resolveControllerPresentation(
  execution: ControllerPresentationPort,
  definition: Definition,
  resolution: LayerResolution,
  values: VariableValues,
  time: number,
): LayerResolution {
  const targets = controllerTargets(resolution)

  if (targets.size === 0) {
    execution.releaseControllers?.(time)

    return resolution
  }

  const normal = renderLayerSelection(
    resolution.selection ?? [...compositionLayerSelection(definition, resolution.composition)],
    values,
    (property) => !isCssProperty(property) || property.value.kind !== 'binding',
    resolution.prepared,
  )
  const receivers = execution.observeReceivers(resolution, targets)
  const bindings = planControllerBindings(resolution, receivers)
  const outputs = new Map(execution.applyControllers(bindings, values, time))

  for (const key of controllerFallbacks(receivers)) {
    outputs.set(key, undefined)
  }

  return planControllerPresentation(resolution, normal, outputs, definition)
}
