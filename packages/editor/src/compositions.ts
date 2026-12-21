import {
  matchesTransitionSource,
  type Composition,
  type CompositionTransition,
  type Definition,
  type GuardedTransition,
  type Layer,
} from '@liva-ui/runtime'

export type TransitionEndpoints = Pick<GuardedTransition, 'from' | 'to'>

export function transitionLabel({ from, to }: TransitionEndpoints) {
  return `${typeof from === 'string' ? from : from.join(', ')} → ${to}`
}

/** A wildcard in a single-state layer has no selectable source. */
export function firstTransitionSource(layer: Layer, transition: GuardedTransition) {
  const { from } = transition

  if (from === '*') {
    return layer.states?.find((state) => matchesTransitionSource(transition, state.name))?.name
  }

  return typeof from === 'string' ? from : from[0]
}

export function copyComposition(composition: Composition): Composition {
  return { layers: { ...composition.layers }, states: { ...composition.states } }
}

export function compatibleTransition(
  definition: Definition,
  from: Composition,
  to: Composition,
  identity: CompositionTransition | undefined,
): CompositionTransition | undefined {
  if (!identity) {
    return undefined
  }

  const transition = definition.layers.find((candidate) => candidate.name === identity.layer)
    ?.transitions?.[identity.index]

  return transition &&
    matchesTransitionSource(transition, from.states[identity.layer]) &&
    transition.to === to.states[identity.layer]
    ? identity
    : undefined
}

export function selectTransition(
  definition: Definition,
  from: Composition,
  to: Composition,
  identity: CompositionTransition,
): { from: Composition; to: Composition } {
  const layer = definition.layers.find((candidate) => candidate.name === identity.layer)
  const transition = layer?.transitions?.[identity.index]

  if (!layer || !transition) {
    throw new Error('Unknown transition declaration')
  }

  const current = from.states[identity.layer]
  const source = matchesTransitionSource(transition, current)
    ? current
    : firstTransitionSource(layer, transition)

  if (source === undefined) {
    throw new Error('Transition has no available source')
  }

  return {
    from: {
      layers: { ...from.layers },
      states: { ...from.states, [identity.layer]: source },
    },
    to: { layers: { ...to.layers }, states: { ...to.states, [identity.layer]: transition.to } },
  }
}

/** Compare complete snapshots from the same motion definition. */
export function sameComposition(a: Composition, b: Composition) {
  return (
    Object.keys(a.layers).every((name) => a.layers[name] === b.layers[name]) &&
    Object.keys(a.states).every((name) => a.states[name] === b.states[name])
  )
}

/** Prefer a declared route from the captured state, then a state or conditional layer change.
 * An unconditional baseline alone can still be inspected without hiding its properties. */
export function destination(definition: Definition, from: Composition) {
  const to = copyComposition(from)
  for (const layer of definition.layers) {
    const source = from.states[layer.name]
    const route = layer.transitions?.find(
      (item) => item.to !== source && matchesTransitionSource(item, source),
    )
    if (route) {
      return { ...to, states: { ...to.states, [layer.name]: route.to } }
    }
  }

  for (const layer of definition.layers) {
    const state = layer.states?.find((item) => item.name !== from.states[layer.name])
    if (state) {
      return { ...to, states: { ...to.states, [layer.name]: state.name } }
    }
  }

  const conditional = definition.layers.find((layer) => layer.when && !layer.states?.length)
  return conditional
    ? { ...to, layers: { ...to.layers, [conditional.name]: !from.layers[conditional.name] } }
    : to
}

/** Resolve declaration identities independently for each changed state machine.
 * A manually chosen declaration disambiguates routes with identical endpoints. */
export function routes(
  definition: Definition,
  from: Composition,
  to: Composition,
  chosen: readonly CompositionTransition[],
) {
  return definition.layers.flatMap((layer) => {
    const identity = chosen.find((item) => item.layer === layer.name)
    if (identity) {
      return [identity]
    }
    const source = from.states[layer.name]
    const target = to.states[layer.name]
    if (source === target) {
      return []
    }
    const index = layer.transitions?.findIndex(
      (item) => item.to === target && matchesTransitionSource(item, source),
    )
    return index === undefined || index < 0 ? [] : [{ layer: layer.name, index }]
  })
}
