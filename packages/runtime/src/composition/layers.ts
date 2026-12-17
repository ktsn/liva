import { evaluateLocals, retireLocals } from '../evaluation/let-bindings.ts'
import { compiledDefinitionFacts, selectedLayerProgram } from './compiled-layers.ts'
import { declarationTargets } from '../model/targets.ts'
import type { ResolvedLayoutConfiguration } from '../model/layout.ts'
import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import {
  cascadeProperty,
  compositionLayerSelection,
  resolveLayerCascade,
  transitionPropertySources,
  type LayerSelection,
} from './layer-cascade.ts'
import { normalizeFrames, type TrackPlayback, type ResolvedTrack } from './resolve.ts'
import {
  isCssProperty,
  type Definition,
  type Expression,
  type Declaration,
  type GuardedTransition,
  type Layer,
  type State,
  type Property,
  type Target,
  type Transition,
} from '../model/definition.ts'
import {
  evaluate,
  renderProperty,
  renderTiming,
  renderTransitionTrack,
  renderTransition,
  type VariableValues,
} from '../evaluation/expression.ts'
import { evaluationScope } from '../evaluation/scope.ts'

import {
  layerPropertyKey,
  type RenderedProperty,
  type RenderedState,
  type RenderedFrame,
} from '../model/presentation.ts'

export { declarationTargets } from '../model/targets.ts'

export interface LayerProperty extends RenderedProperty {
  readonly owner: string
  readonly order?: number
  readonly sourceProperty?: string
  readonly sourceDestination?: string
}

/** Evaluated cascade input. Receiver scopes use executor-issued identities, never elements. */
export interface EvaluatedLayer {
  readonly id: string
  readonly scope?: readonly number[]
  readonly targets: readonly Target<LayerProperty>[]
}

/** Composes values and timing independently, in source order, for one receiver. */
export function composeEvaluatedLayers(
  layers: readonly EvaluatedLayer[],
  receiver?: number,
  declarationOrder = true,
): readonly Target<LayerProperty>[] {
  const targets = new Map<string, Map<string, LayerProperty>>()

  for (const layer of layers) {
    if (layer.scope && (receiver === undefined || !layer.scope.includes(receiver))) {
      continue
    }

    for (const target of layer.targets) {
      const properties = targets.get(target.name) ?? new Map<string, LayerProperty>()

      targets.set(target.name, properties)

      for (const property of target.properties) {
        cascadeProperty(properties, property.name, property, property.timing, declarationOrder)
      }
    }
  }

  return [...targets].map(([name, properties]) => ({ name, properties: [...properties.values()] }))
}

export interface Composition {
  readonly layers: Readonly<Record<string, boolean>>
  readonly states: Readonly<Record<string, string>>
}

export interface CompositionTransition {
  readonly layer: string
  readonly index: number
}

export interface LayerLayoutResolution {
  /**
   * Settings for this resolved update, including its temporary directional timing.
   * These never enter CSS presentation/tracks; Runtime.layout reads persistent timing.
   */
  readonly layout?: readonly ResolvedLayoutConfiguration[]
}

export interface LayerResolution extends LayerLayoutResolution {
  /** Names selected by this occurrence, dispatched once after presentation succeeds. */
  readonly outgoing?: readonly string[]
  /** Ordinary declarations before controller CSS/fallback formatting; retained by reference. */
  readonly declarations?: LayerResolution['presentation']
  readonly selection?: readonly LayerSelection[]
  /** Reuse the playback tables when rebuilding this resolution from its selection. */
  readonly prepared?: boolean
  readonly composition: Composition
  readonly states: ReadonlyMap<string, string>
  readonly transitions: ReadonlyMap<string, GuardedTransition>
  readonly presentation: RenderedState<LayerProperty>
}

export function layerTargets(definition: Definition): readonly Target<Property>[] {
  return declarationTargets(definition).map((target) => ({
    ...target,
    properties: target.properties.filter(isCssProperty),
  }))
}

export interface LayerSelectionInput {
  readonly selection: readonly LayerSelection[]
  readonly values: VariableValues
  readonly transitions: ReadonlyMap<string, GuardedTransition>
  readonly prepared: boolean
}

export type DeriveLayerResolution = (input: LayerSelectionInput) => LayerLayoutResolution

/** Match a resolved layer state against the declaration shared by playback and preview. */
export function matchesTransitionSource(
  transition: GuardedTransition,
  state: string | undefined,
): boolean {
  const { from, to } = transition

  if (state === undefined) {
    return false
  }

  if (typeof from === 'string') {
    return from === '*' ? state !== to : state === from
  }

  return from.includes(state)
}

function matchesEvent(expression: Expression, values: VariableValues, event?: RuntimeValue) {
  return event !== undefined && evaluate(expression, values) === event
}

/** Captured lexical parents stay fixed while live layer inputs continue to change. */
export interface TransitionScope {
  readonly declaration: GuardedTransition
  readonly captured: VariableValues
  readonly rendered: Transition
}

/** Stage playback locals in the same transaction as state selection. Reuse
 * unchanged tracks so unrelated updates never reset their playback clock. */
function resolveTransition(
  layer: Layer,
  source: State | undefined,
  selected: GuardedTransition | undefined,
  values: VariableValues,
  scopes: Map<string, TransitionScope>,
) {
  const previous = scopes.get(layer.name)
  const declaration = selected ?? previous?.declaration

  if (!declaration) {
    return undefined
  }

  const { transition } = declaration

  if (selected) {
    scopes.delete(layer.name)

    if (previous?.declaration === selected) {
      retireLocals(values, transition.letBindings)
    }
  }

  const captured = selected
    ? Object.fromEntries(
        [...(source?.letBindings ?? []), ...(selected.eventBindings ?? [])].map(({ name }) => [
          name,
          values[name],
        ]),
      )
    : previous!.captured

  // Keep the previous state's snapshot separate, even for a self-transition.
  const inputs: VariableValues = Object.assign(
    Object.defineProperties({}, Object.getOwnPropertyDescriptors(values)),
    captured,
  )

  evaluateLocals(inputs, transition.letBindings)

  // Render fallible expressions before committing subscriptions or retiring
  // the source state. The planner consumes only the validated frame snapshot.
  const rendered = renderTransition(transition, inputs)

  if (transition.letBindings?.length) {
    if (!selected && JSON.stringify(previous!.rendered) === JSON.stringify(rendered)) {
      return undefined
    }

    scopes.set(layer.name, { declaration, captured, rendered })
  }

  return { ...declaration, transition: rendered }
}

// A self-transition reuses the same lexical names. Discard the outgoing
// snapshot only after its transition has captured the source values.
function leaveState(values: VariableValues, source: State | undefined, destination: State) {
  retireLocals(values, source?.letBindings)

  if (source === destination) {
    for (const binding of destination.letBindings ?? []) {
      Reflect.deleteProperty(values, binding.name)
    }
  }
}

/** Advances an accepted stateful layer under the same guard and event ordering. */
function selectStatefulLayer(
  layer: Layer,
  source: State | undefined,
  advance: boolean,
  values: VariableValues,
  event?: RuntimeValue,
  scopes?: Map<string, TransitionScope>,
): readonly [State, GuardedTransition | undefined] {
  const current = source?.name

  const transition = advance
    ? layer.transitions?.findLast((item) => {
        if (
          !matchesTransitionSource(item, current) ||
          (item.event && !matchesEvent(item.event, values, event))
        ) {
          return false
        }

        evaluateLocals(values, item.eventBindings, true)

        return evaluate(item.when, values) === true
      })
    : undefined
  const next = transition?.to ?? current
  const state = layer.states?.find((candidate) => candidate.name === next)

  if (!state) {
    throw new Error(`Unknown current state in layer ${layer.name}: ${next}`)
  }

  const instruction = scopes
    ? resolveTransition(layer, source, transition, values, scopes)
    : transition

  if (transition) {
    leaveState(values, source, state)
  }

  evaluateLocals(values, state.letBindings)

  return [state, instruction]
}

export function resolveLayers(
  definition: Definition,
  values: VariableValues,
  previous: ReadonlyMap<string, string> = new Map(),
  advance = true,
  event?: RuntimeValue,
  derive?: DeriveLayerResolution,
  scopes?: Map<string, TransitionScope>,
): LayerResolution {
  const activeLayers: Record<string, boolean> = Object.create(null)
  const states = new Map<string, string>()
  const transitions = new Map<string, GuardedTransition>()
  const selection: LayerSelection[] = []
  let outgoing: string[] | undefined

  for (const layer of definition.layers) {
    const active = !layer.when || evaluate(layer.when, values) === true

    const stateful = layer.states?.length

    if (!stateful) {
      activeLayers[layer.name] = active
    }

    if (!active) {
      continue
    }

    evaluateLocals(values, layer.letBindings)

    const current = previous.get(layer.name) ?? layer.initialState
    const source = layer.states?.find((candidate) => candidate.name === current)
    evaluateLocals(values, source?.letBindings)

    if (event !== undefined && layer.occurrences) {
      for (const item of layer.occurrences) {
        if ((item.state && item.state !== current) || !matchesEvent(item.event, values, event)) {
          continue
        }

        evaluateLocals(values, item.eventBindings, true)

        if (!item.when || evaluate(item.when, values) === true) {
          outgoing ??= []
          outgoing.push(item.name)
        }
      }
    }

    if (!stateful) {
      selection.push({ layer })

      continue
    }

    const [state, selected] = selectStatefulLayer(layer, source, advance, values, event, scopes)
    states.set(layer.name, state.name)

    if (selected) {
      transitions.set(layer.name, selected)
    }

    selection.push({ layer, state })
  }

  return resolveSelection(
    selection,
    activeLayers,
    states,
    transitions,
    values,
    derive,
    compiledDefinitionFacts(definition) !== undefined,
    outgoing,
  )
}

function resolveSelection(
  selectedLayers: readonly LayerSelection[],
  activeLayers: Readonly<Record<string, boolean>>,
  states: ReadonlyMap<string, string>,
  transitions: ReadonlyMap<string, GuardedTransition>,
  values: VariableValues,
  derive?: DeriveLayerResolution,
  prepared = false,
  outgoing?: readonly string[],
): LayerResolution {
  return {
    outgoing,
    layout: undefined,
    selection: selectedLayers,
    prepared,
    ...derive?.({ selection: selectedLayers, values, transitions, prepared }),
    composition: { layers: activeLayers, states: Object.fromEntries(states) },
    states,
    transitions,
    presentation: {
      name: '@layers',
      targets: renderLayerSelection(selectedLayers, values, undefined, prepared),
    },
  }
}

/** Renders a selected cascade without advancing states or applying directional transitions. */
export function renderLayerSelection(
  selection: readonly LayerSelection[],
  values: VariableValues,
  include?: (declaration: Declaration) => boolean,
  prepared = false,
): LayerResolution['presentation']['targets'] {
  if (prepared) {
    const targets = new Map<string, Map<string, LayerProperty>>()

    for (const { layer, state } of selection) {
      const program = selectedLayerProgram(layer, state)
      for (const [name, entries] of include ? program.fallback : program.normal) {
        const properties = targets.get(name) ?? new Map<string, LayerProperty>()
        targets.set(name, properties)
        for (const [property, provider, order] of entries) {
          const timing = renderTiming(provider, values)
          const value: LayerProperty = {
            // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The ordinary and controller-fallback columns contain only CSS properties.
            ...renderProperty(property as Property, values),
            owner: layer.name,
            order,
          }
          cascadeProperty(properties, value.name, value, timing)
        }
      }
    }

    return [...targets].map(([name, properties]) => ({
      name,
      properties: [...properties.values()],
    }))
  }

  return resolveLayerCascade(
    selection,
    ({ layer, property }) => ({ ...renderProperty(property, values), owner: layer.name }),
    ({ declaration }) => renderTiming(declaration, values)!,
    include,
  ).map(({ name, properties }) => ({
    name,
    properties: properties.map(({ value, timing }) => ({ ...value, timing })),
  }))
}

export function resolveComposition(
  definition: Definition,
  values: VariableValues,
  composition: Composition,
  from?: Composition,
  selected: readonly CompositionTransition[] = [],
  derive?: DeriveLayerResolution,
): LayerResolution {
  validateComposition(definition, composition)

  if (from) {
    validateComposition(definition, from)
  }

  const transitions = compositionTransitions(definition, composition, from, selected)

  const selection = [...compositionLayerSelection(definition, composition)]
  const states = new Map(
    selection.flatMap(({ layer, state }) => (state ? [[layer.name, state.name]] : [])),
  )
  for (const { layer, state } of selection) {
    evaluateLocals(values, layer.letBindings)
    const transition = transitions.get(layer.name)

    if (transition) {
      const source = layer.states?.find((candidate) => candidate.name === from?.states[layer.name])
      evaluateLocals(values, source?.letBindings)
      evaluateLocals(values, transition.eventBindings, true)
      evaluateLocals(values, transition.transition.letBindings, true)

      if (source === state && state?.letBindings?.length) {
        transitions.set(layer.name, {
          ...transition,
          transition: renderTransition(transition.transition, values),
        })
        leaveState(values, source, state)
      }
    }

    evaluateLocals(values, state?.letBindings)
  }

  const layers = Object.assign(Object.create(null), composition.layers)
  return resolveSelection(selection, layers, states, transitions, values, derive)
}

export function compositionTransitions(
  definition: Definition,
  composition: Composition,
  from: Composition | undefined,
  selected: readonly CompositionTransition[],
): Map<string, GuardedTransition> {
  const transitions = new Map<string, GuardedTransition>()

  for (const identity of selected) {
    const layer = definition.layers.find((candidate) => candidate.name === identity.layer)
    const transition = Number.isInteger(identity.index)
      ? layer?.transitions?.[identity.index]
      : undefined

    if (
      !transition ||
      !from ||
      !matchesTransitionSource(transition, from.states[identity.layer]) ||
      transition.to !== composition.states[identity.layer] ||
      transitions.has(identity.layer)
    ) {
      throw new Error(`Invalid composition transition: ${identity.layer}[${identity.index}]`)
    }

    transitions.set(identity.layer, transition)
  }

  return transitions
}

function validateComposition(definition: Definition, composition: Composition): void {
  const layers = definition.layers
  const ordinary = layers.filter((layer) => !layer.states?.length)
  const stateful = layers.filter((layer) => layer.states?.length)

  if (
    Object.keys(composition.layers).length !== ordinary.length ||
    Object.keys(composition.states).length !== stateful.length ||
    ordinary.some(
      (layer) =>
        !Object.hasOwn(composition.layers, layer.name) ||
        typeof composition.layers[layer.name] !== 'boolean',
    ) ||
    stateful.some(
      (layer) =>
        !Object.hasOwn(composition.states, layer.name) ||
        !layer.states?.some((state) => state.name === composition.states[layer.name]),
    )
  ) {
    throw new Error('Invalid composition: supply every ordinary layer and stateful layer state')
  }
}

function differs(before: LayerProperty | undefined, property: LayerProperty) {
  return (
    before?.value !== property.value ||
    before?.owner !== property.owner ||
    JSON.stringify(before?.timing) !== JSON.stringify(property.timing) ||
    JSON.stringify(before?.keyframes) !== JSON.stringify(property.keyframes)
  )
}

/**
 * One authored comparison feeds writes, playback selection and Presence takeovers.
 * @yields The declarations and transition sources in the next presentation.
 */
export function* layerChanges(previous: LayerResolution, next: LayerResolution) {
  for (const { name: target, properties } of next.presentation.targets) {
    const before = previous.presentation.targets.find((entry) => entry.name === target)?.properties
    for (const property of properties) {
      const transition = next.transitions.get(property.owner)?.transition
      const sources = transitionPropertySources(transition, target, property.name)
      yield {
        target,
        property,
        transition,
        sources,
        key: layerPropertyKey(target, property.name),
        changed: differs(
          before?.find((candidate) => candidate.name === property.name),
          property,
        ),
      }
    }
  }
}

/** Authored target/property declarations absent from the next resolved presentation. */
export function removedLayerProperties(
  previous: LayerResolution,
  next: LayerResolution,
): Set<string> {
  const removed = new Set<string>()

  for (const target of previous.presentation.targets) {
    for (const property of target.properties) {
      if (
        !next.presentation.targets
          .find((item) => item.name === target.name)
          ?.properties.some((item) => item.name === property.name)
      ) {
        removed.add(layerPropertyKey(target.name, property.name))
      }
    }
  }

  return removed
}

/** Logical declarations changed by values, ownership, timing, removal, or an explicit transition. */
export function changedLayerProperties(
  previous: LayerResolution,
  next: LayerResolution,
): Set<string> {
  const changed = new Set<string>()

  for (const { changed: propertyChanged, sources, key } of layerChanges(previous, next)) {
    if (propertyChanged || sources.property || sources.timing) {
      changed.add(key)
    }
  }

  for (const key of removedLayerProperties(previous, next)) {
    changed.add(key)
  }

  return changed
}

/** A selected track whose omitted starting endpoint still requires a displayed observation. */
export interface LayerTrackTemplate extends TrackPlayback {
  readonly keyframes?: readonly RenderedFrame[]
  readonly validateFrames: boolean
}

/**
 * Selects and evaluates track instructions without observing receiving elements.
 * @yields Selected timing and authored frames, before omitted endpoints are completed.
 */
export function* layerTrackTemplates(
  previous: LayerResolution,
  next: LayerResolution,
  values: VariableValues,
  warn: (message: string) => void,
  retarget: (target: string, property: string) => boolean,
): Generator<LayerTrackTemplate> {
  for (const change of layerChanges(previous, next)) {
    const template = layerTrackTemplate(change, next.states, values, warn, retarget)

    if (template) {
      yield template
    }
  }
}

export function layerTrackTemplate(
  {
    target,
    property,
    transition,
    changed,
    sources,
  }: ReturnType<typeof layerChanges> extends Iterable<infer Change> ? Change : never,
  states: LayerResolution['states'],
  values: VariableValues,
  warn: (message: string) => void,
  retarget: (target: string, property: string) => boolean,
): LayerTrackTemplate | undefined {
  const { owner, sourceProperty } = property
  const { property: instruction, timing: directional } = sources

  if (
    !changed &&
    !instruction &&
    !directional &&
    !retarget(target, property.name) &&
    !(sourceProperty && retarget(target, sourceProperty))
  ) {
    return undefined
  }

  const rendered = transition && renderTransitionTrack(sources, transition, values)
  const timing = rendered?.timing ?? property.timing

  if (!timing || property.binding) {
    return undefined
  }

  const explicit = rendered?.keyframes ?? property.keyframes
  const endpoint = explicit?.find((frame) => frame.offset === 1)

  if (endpoint && endpoint.value !== property.value) {
    warn(
      `Transition endpoint differs from resolved style: ${target}.${property.name}; completion restores ${property.value}`,
    )
  }

  return {
    target: target,
    property: property.name,
    owner: property.owner,
    sourceProperty: property.sourceProperty,
    sourceDestination: property.sourceDestination,
    timing,
    destinationValue: property.value,
    implicitStart: !explicit?.some((frame) => frame.offset === 0),
    directionalOwner: rendered?.directional ? owner : undefined,
    ownerState: states.get(owner),
    keyframes: explicit,
    validateFrames: evaluationScope(values) !== undefined,
  }
}

/** Completes one selected track using a supplied displayed CSS value for an omitted 0% endpoint. */
export function completeLayerTrack(
  { validateFrames, ...template }: LayerTrackTemplate,
  displayed: string,
): ResolvedTrack {
  return {
    ...template,
    keyframes: normalizeFrames(
      displayed,
      template.destinationValue,
      template.keyframes,
      template.timing,
      validateFrames,
    ),
  }
}

/** Compatibility resolver retaining per-track observation and diagnostic ordering. */
export function resolveLayerTracks(
  previous: LayerResolution,
  next: LayerResolution,
  values: VariableValues,
  displayed: (target: string, property: string) => string,
  warn: (message: string) => void,
  retarget: (target: string, property: string) => boolean = () => false,
): ResolvedTrack[] {
  const tracks: ResolvedTrack[] = []

  for (const template of layerTrackTemplates(previous, next, values, warn, retarget)) {
    tracks.push(completeLayerTrack(template, displayed(template.target, template.property)))
  }

  return tracks
}
