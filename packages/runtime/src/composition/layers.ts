import { evaluateLocals, retireLocals } from '../evaluation/let-bindings.ts'
import { compiledDefinitionFacts, selectedLayerProgram } from './compiled-layers.ts'
import { declarationTargets } from '../model/targets.ts'
import type { ResolvedLayoutConfiguration } from '../model/layout.ts'
import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import {
  cascadeProperty,
  compositionLayerSelection,
  resolveLayerCascade,
  resolveDeclarationCascade,
  targetTiming,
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

/** Rendered instructions retain their authored identity for layout provenance.
 * Only updates within the same playback scope have a previous frame snapshot. */
export interface ResolvedTransition extends GuardedTransition {
  readonly declaration?: GuardedTransition
  readonly previous?: Transition
}

function resolvedTransition(
  declaration: GuardedTransition,
  transition: Transition,
  previous?: Transition,
): ResolvedTransition {
  return { ...declaration, declaration, transition, previous }
}

export interface LayerResolution extends LayerLayoutResolution {
  /** Self-transitions start a new state lifetime even without directional playback. */
  readonly reentered?: ReadonlySet<string>
  /** Names selected by this occurrence, dispatched once after presentation succeeds. */
  readonly outgoing?: readonly string[]
  /** Ordinary declarations before controller CSS/fallback formatting; retained by reference. */
  readonly declarations?: LayerResolution['presentation']
  readonly selection?: readonly LayerSelection[]
  /** Reuse the playback tables when rebuilding this resolution from its selection. */
  readonly prepared?: boolean
  readonly composition: Composition
  readonly states: ReadonlyMap<string, string>
  readonly transitions: ReadonlyMap<string, ResolvedTransition>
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
  readonly transitions: ReadonlyMap<string, ResolvedTransition>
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

type TransitionOwners = readonly Target<{ readonly name: string; readonly owner: string }>[]

/** Only the winning owner can contribute a directional track. Preserve target
 * timing even when the owned properties have no explicit frame instructions. */
export function ownedTransition(
  transition: Transition,
  name: string,
  owners: TransitionOwners,
): Transition | undefined {
  // An unrelated declaration can outlive the last directional track. Check
  // the same property instructions and inherited timing as the playback planner.
  const owned = owners.filter((target) =>
    target.properties.some((property) => {
      if (property.owner !== name) {
        return false
      }

      const sources = transitionPropertySources(transition, target.name, property.name)

      return sources.property || sources.timing
    }),
  )

  if (!owned.length) {
    return undefined
  }

  const targets = transition.targets.flatMap((target) => {
    const winner = owned.find((item) => item.name === target.name)

    if (!winner) {
      return []
    }

    const properties = target.properties.filter((property) =>
      winner.properties.some((item) => item.name === property.name && item.owner === name),
    )

    if (properties.length === target.properties.length) {
      return [target]
    }

    // A shared transition timing can still animate an unrelated property.
    // Do not retain a covered target block just because that timing applies.
    if (
      !properties.length &&
      !winner.properties.some((item) => item.owner === name && targetTiming(target, item.name))
    ) {
      return []
    }

    return [{ ...target, properties }]
  })

  return targets.length === transition.targets.length &&
    targets.every((target, index) => target === transition.targets[index])
    ? transition
    : { ...transition, targets }
}

// Include reserved declarations such as $layout as well as CSS, without
// evaluating the declarations or their independent timing providers.
function transitionOwners(
  selection: readonly LayerSelection[],
  values?: VariableValues,
  scopedFallbacks?: readonly string[],
): TransitionOwners {
  return resolveDeclarationCascade(
    (_declaration): _declaration is Declaration => true,
    selection,
    () => undefined,
    () => undefined,
  ).map(({ name: target, properties }) => ({
    name: target,
    properties: properties.flatMap(({ name, source, declarations }) => {
      const { property } = source

      if (!isCssProperty(property) || property.value.kind !== 'binding') {
        return [{ name, owner: source.layer.name }]
      }

      // Controller attachments compile to references, including inline calls
      // and aliases. Read the existing snapshot before live control is acquired.
      const { expression } = property.value
      const snapshot = expression.kind === 'reference' && values?.[expression.path[0]]

      // A scoped owner on any receiver suspends control for the whole target,
      // even when the controller can still read its representative receiver.
      if (
        !scopedFallbacks?.includes(layerPropertyKey(target, name)) &&
        (typeof snapshot !== 'object' || snapshot.attached !== false)
      ) {
        return []
      }

      // An unreadable controller restores the last ordinary declaration,
      // skipping every earlier controller just like the fallback CSS cascade.
      const fallback = declarations.findLast(
        ({ property: candidate }) => isCssProperty(candidate) && candidate.value.kind !== 'binding',
      )

      return fallback ? [{ name, owner: fallback.layer.name }] : []
    }),
  }))
}

function captureTransitionInputs(
  values: VariableValues,
  source: State | undefined,
  transition: GuardedTransition,
): VariableValues {
  const parents = [...(source?.letBindings ?? []), ...(transition.letBindings ?? [])]

  return Object.fromEntries(parents.map(({ name }) => [name, values[name]]))
}

function renderCapturedTransition(
  transition: Transition,
  values: VariableValues,
  captured: VariableValues,
  transient: boolean,
) {
  const inputs: VariableValues = Object.assign(
    Object.defineProperties({}, Object.getOwnPropertyDescriptors(values)),
    captured,
  )

  evaluateLocals(inputs, transition.letBindings, transient)

  return renderTransition(transition, inputs)
}

/** Validate only the tracks selected by the full cascade, before accepting
 * subscriptions. Unchanged instructions must not reset the playback clock. */
function resolveTransitions(
  selection: readonly LayerSelection[],
  transitions: Map<string, GuardedTransition>,
  capturedInputs: ReadonlyMap<string, VariableValues>,
  values: VariableValues,
  scopes?: Map<string, TransitionScope>,
  scopedFallbacks?: readonly string[],
) {
  let owners: TransitionOwners | undefined

  // Without a live store only captured transitions need eager resolution.
  const names = scopes ? new Set([...transitions.keys(), ...scopes.keys()]) : capturedInputs.keys()

  for (const name of names) {
    const previous = scopes?.get(name)
    const selected = transitions.get(name)
    // Each entry is either a new selection or an existing playback scope.
    const declaration = selected ?? previous!.declaration
    // Initial guards run before binding. Only live playback can observe a
    // controller fallback and start a track for the underlying declaration.
    owners ??= transitionOwners(selection, scopes ? values : undefined, scopedFallbacks)
    const transition = ownedTransition(declaration.transition, name, owners)

    if (!transition) {
      scopes?.delete(name)
      transitions.delete(name)

      continue
    }

    if (selected) {
      scopes?.delete(name)

      if (previous?.declaration === selected) {
        retireLocals(values, transition.letBindings)
      }
    }

    const captured = selected ? capturedInputs.get(name)! : previous!.captured
    const rendered = renderCapturedTransition(transition, values, captured, !scopes)

    if (scopes && transition.letBindings?.length) {
      if (!selected && JSON.stringify(previous!.rendered) === JSON.stringify(rendered)) {
        continue
      }

      scopes.set(name, { declaration, captured, rendered })
    }

    transitions.set(
      name,
      resolvedTransition(declaration, rendered, selected ? undefined : previous!.rendered),
    )
  }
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
  event: RuntimeValue | undefined,
  capturedInputs: Map<string, VariableValues>,
  live: boolean,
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

        evaluateLocals(values, item.letBindings, true)

        return evaluate(item.when, values) === true
      })
    : undefined
  const next = transition?.to ?? current
  const state = layer.states?.find((candidate) => candidate.name === next)

  if (!state) {
    throw new Error(`Unknown current state in layer ${layer.name}: ${next}`)
  }

  if (transition) {
    if (
      live ||
      transition.transition.letBindings?.length ||
      (source === state && state.letBindings?.length)
    ) {
      // Preserve outgoing lexical parents even if this state reenters immediately.
      capturedInputs.set(layer.name, captureTransitionInputs(values, source, transition))
    }

    leaveState(values, source, state)
  }

  evaluateLocals(values, state.letBindings)

  return [state, transition]
}

export function resolveLayers(
  definition: Definition,
  values: VariableValues,
  previous: ReadonlyMap<string, string> = new Map(),
  advance = true,
  event?: RuntimeValue,
  derive?: DeriveLayerResolution,
  scopes?: Map<string, TransitionScope>,
  controllerFallbacks?: (resolution: LayerResolution) => readonly string[],
): LayerResolution {
  const activeLayers: Record<string, boolean> = Object.create(null)
  const states = new Map<string, string>()
  const transitions = new Map<string, GuardedTransition>()
  const selection: LayerSelection[] = []
  let outgoing: string[] | undefined
  let reentered: Set<string> | undefined
  const capturedInputs = new Map<string, VariableValues>()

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

        evaluateLocals(values, item.letBindings, true)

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

    const [state, selected] = selectStatefulLayer(
      layer,
      source,
      advance,
      values,
      event,
      capturedInputs,
      !!scopes,
    )
    states.set(layer.name, state.name)

    if (selected) {
      transitions.set(layer.name, selected)

      if (state === source) {
        reentered ??= new Set()
        reentered.add(layer.name)
      }
    }

    selection.push({ layer, state })
  }

  const resolved = resolveSelection(
    selection,
    activeLayers,
    states,
    transitions,
    values,
    derive,
    compiledDefinitionFacts(definition) !== undefined,
    outgoing,
    (resolution) => {
      if (transitions.size || scopes?.size) {
        const scopedFallbacks = controllerFallbacks?.(resolution)

        resolveTransitions(selection, transitions, capturedInputs, values, scopes, scopedFallbacks)
      }
    },
  )

  return reentered ? { ...resolved, reentered } : resolved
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
  prepareTransitions?: (resolution: LayerResolution) => void,
): LayerResolution {
  const resolution = {
    outgoing,
    layout: undefined,
    selection: selectedLayers,
    prepared,
    composition: { layers: activeLayers, states: Object.fromEntries(states) },
    states,
    transitions,
    presentation: {
      name: '@layers',
      targets: renderLayerSelection(selectedLayers, values, undefined, prepared),
    },
  }

  // Controller fallback depends on the scoped presentation. Resolve its
  // directional instructions before layout reads their timing providers.
  prepareTransitions?.(resolution)

  return {
    ...resolution,
    ...derive?.({ selection: selectedLayers, values, transitions, prepared }),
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
  const capturedInputs = new Map<string, VariableValues>()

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
      evaluateLocals(values, transition.letBindings, true)

      // Track expressions see the outgoing state, but ownership must see
      // the new controller snapshots from every reentered state.
      if (state?.letBindings?.length && source === state) {
        capturedInputs.set(layer.name, captureTransitionInputs(values, source, transition))
        leaveState(values, source, state)
      }
    }

    evaluateLocals(values, state?.letBindings)
  }

  // Later layers and states may provide the winning controller alias.
  let owners: TransitionOwners | undefined

  for (const [name, transition] of transitions) {
    owners ??= transitionOwners(selection, values)
    const owned = ownedTransition(transition.transition, name, owners)

    if (!owned) {
      transitions.delete(name)

      continue
    }

    const captured = capturedInputs.get(name)

    if (captured) {
      const instruction = renderCapturedTransition(owned, values, captured, true)
      transitions.set(name, resolvedTransition(transition, instruction))

      continue
    }

    evaluateLocals(values, owned.letBindings, true)

    if (owned !== transition.transition) {
      transitions.set(name, resolvedTransition(transition, owned))
    }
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

// Compare only the winning timing (including inherited defaults) and frames.
// Other properties on the same target may have changed independently.
function trackInstruction(sources: ReturnType<typeof transitionPropertySources>) {
  return JSON.stringify([sources.timing?.timing, sources.property?.keyframes])
}

/**
 * One authored comparison feeds writes, playback selection and Presence takeovers.
 * @yields The declarations and transition sources in the next presentation.
 */
export function* layerChanges(previous: LayerResolution, next: LayerResolution) {
  for (const { name: target, properties } of next.presentation.targets) {
    const before = previous.presentation.targets.find((entry) => entry.name === target)?.properties
    for (const property of properties) {
      // Controller declarations cannot play directional tracks. Counting one
      // here would interrupt the scoped owner that determines its fallback.
      // A restored ordinary declaration has no binding and can animate.
      const selected = property.binding ? undefined : next.transitions.get(property.owner)
      const changed = differs(
        before?.find((candidate) => candidate.name === property.name),
        property,
      )
      let transition = selected?.transition
      let sources = transitionPropertySources(transition, target, property.name)

      if (!changed && selected?.previous) {
        const prior = transitionPropertySources(selected.previous, target, property.name)

        if (trackInstruction(prior) === trackInstruction(sources)) {
          transition = undefined
          sources = transitionPropertySources(undefined, target, property.name)
        }
      }

      yield {
        target,
        property,
        transition,
        sources,
        key: layerPropertyKey(target, property.name),
        changed,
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
