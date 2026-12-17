import { controllerOrigin } from '../controller/controller-declarations.ts'
import { getOrAdd } from '../../evaluation/map.ts'
import type { Property, Target } from '../../model/definition.ts'
import type { LetBindingNode } from '../../evaluation/let-bindings.ts'

/** Derives stable receiving-address keys for calls and their whole-value aliases. */
export function controllerAddresses(
  nodes: readonly LetBindingNode[],
  targets: readonly Target<Property>[],
): ReadonlyMap<string, string> {
  const addresses = new Map<string, Set<string>>()

  const origin = controllerOrigin(nodes)

  // Include inactive states too: an attachment belongs to the call's lifetime,
  // not just to the currently effective style. Duplicate declarations share a key.
  for (const target of targets) {
    for (const property of target.properties) {
      if (property.value.kind !== 'binding') {
        continue
      }

      const address = JSON.stringify([target.name, property.name])

      origin(property.value.expression, (name) => {
        getOrAdd(addresses, name, () => new Set()).add(address)
      })
    }
  }

  return new Map(
    [...addresses].map(([name, entries]) => [name, JSON.stringify([...entries].toSorted())]),
  )
}
