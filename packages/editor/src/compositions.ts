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
