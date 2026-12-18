import { layerPropertyKey } from '../model/presentation.ts'
import type { BrowserExecutor } from './browser-executor.ts'
import type { EvaluatedLayer, LayerResolution } from '../composition/layers.ts'
import type { ReceiverAddresses } from './presentation-planner.ts'
import { propertyAddresses } from '../motion/property-codec.ts'

type ReceiverDeclarationHost = Pick<BrowserExecutor, 'presentationFacts' | 'receiver' | 'project'>

export function controllerTargets(resolution: LayerResolution) {
  return new Set(
    resolution.presentation.targets
      .filter((target) => target.properties.some((property) => property.binding))
      .map((target) => target.name),
  )
}

/** A scoped fallback on any receiver applies to every receiver of that target. */
export function controllerFallbacks(receivers: readonly ReceiverAddresses[]) {
  return receivers.flatMap((receiver) =>
    receiver.fallbacks.map((property) => layerPropertyKey(receiver.target, property)),
  )
}

export function observeReceiverDeclarations(
  host: ReceiverDeclarationHost,
  resolution: LayerResolution,
  targets: ReadonlySet<string>,
  overlays: readonly EvaluatedLayer[] = [],
): readonly ReceiverAddresses[] {
  const receivers = host.presentationFacts().receivers

  return resolution.presentation.targets
    .filter((target) => targets.has(target.name))
    .flatMap((target) => {
      return receivers
        .filter((receiver) => receiver.target === target.name)
        .map((receiver) => {
          const element = host.receiver(receiver.id).element
          // Composing scoped overrides retains every ordinary target/name.
          const properties = host
            .project(resolution, receiver.id, overlays)
            .presentation.targets.find((item) => item.name === target.name)!.properties

          const addresses = properties.map(({ name }) => ({
            name,
            addresses: propertyAddresses(element, name),
          }))
          const scoped = new Set(
            properties
              .filter((property) => property.sourceProperty !== undefined)
              .map((property) => property.name),
          )
          const fallbacks = target.properties
            .filter(
              (property) =>
                property.binding &&
                addresses.some(
                  (declaration) =>
                    scoped.has(declaration.name) &&
                    declaration.addresses.some((address) =>
                      addresses
                        .find((candidate) => candidate.name === property.name)
                        ?.addresses.includes(address),
                    ),
                ),
            )
            .map((property) => property.name)

          return {
            ...receiver,
            bindings: properties
              .filter((property) => property.binding)
              .map((property) => property.name),
            fallbacks,
            addresses,
          }
        })
    })
}
