import type { Expression, Property, Target } from '../../model/definition.ts'
import type { LetBindingNode } from '../../evaluation/let-bindings.ts'

/**
 * Derives each binding's sorted receiving addresses from authored target and property pairs.
 * Nodes must already be dependency-ordered and cycle-free. References through object members
 * follow the selected member across aliases so a call can retain its instance at the same addresses.
 */
export function controllerAddresses(
  nodes: readonly LetBindingNode[],
  targets: readonly Target<Property>[],
): ReadonlyMap<string, string> {
  const addresses = new Map<string, Set<string>>()

  const add = (name: string, address: string) => {
    let entries = addresses.get(name)

    if (!entries) {
      entries = new Set()
      addresses.set(name, entries)
    }

    entries.add(address)
  }

  const initializers = new Map(
    nodes.map(({ definition }) => [definition.name, definition.initializer]),
  )

  // Carry the remaining member path through aliases and visit only the selected property.
  const trace = (expression: Expression, members: readonly string[], address: string): void => {
    if (expression.kind === 'reference') {
      const [name, ...path] = expression.path
      add(name, address)

      const initializer = initializers.get(name)
      if (initializer) trace(initializer, [...path, ...members], address)
    } else if (expression.kind === 'object') {
      const [name, ...rest] = members
      const property = expression.properties.find((candidate) => candidate.name === name)

      if (property) trace(property.value, rest, address)
    }
  }

  // Inactive states also own attachments. Duplicate declarations share an address.
  for (const target of targets) {
    for (const property of target.properties) {
      if (property.value.kind !== 'binding') continue

      trace(property.value.expression, [], JSON.stringify([target.name, property.name]))
    }
  }

  return new Map(
    [...addresses].map(([name, entries]) => [name, JSON.stringify([...entries].toSorted())]),
  )
}
