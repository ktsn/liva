import { type SpringObservation, type MotionSample } from '../motion/motion-history.ts'
import { isCssProperty } from '../model/definition.ts'
import type { RenderedFrame } from '../model/presentation.ts'
import {
  changedLayerProperties,
  removedLayerProperties,
  layerChanges,
  layerTrackTemplate,
  completeLayerTrack,
  type LayerTrackTemplate,
  type LayerResolution,
} from '../composition/layers.ts'
import type { ResolvedTrack } from '../composition/resolve.ts'
import type { Definition } from '../model/definition.ts'
import type { SpringPlayback } from '../motion/spring-playback.ts'
import type { VariableValues } from '../evaluation/expression.ts'

import { layerPropertyKey } from './execution-contracts.ts'
export { layerPropertyKey } from './execution-contracts.ts'

export function orderedResolution(
  resolution: LayerResolution,
  definition: Definition,
): LayerResolution {
  const priority = (
    target: string,
    property: LayerResolution['presentation']['targets'][number]['properties'][number],
  ): readonly number[] => {
    const layerIndex = definition.layers.findIndex((layer) => layer.name === property.owner)
    // Presentation owners are emitted by resolveLayers from this definition.
    const layer = definition.layers[layerIndex]
    const state = layer.states?.find(
      (candidate) => candidate.name === resolution.states.get(layer.name),
    )
    const stateProperty =
      state?.targets
        .find((candidate) => candidate.name === target)
        ?.properties.findIndex(
          (candidate) =>
            isCssProperty(candidate) &&
            candidate.name === property.name &&
            (candidate.value.kind !== 'binding' || property.binding !== undefined),
        ) ?? -1
    const commonProperty =
      layer.targets
        .find((candidate) => candidate.name === target)
        ?.properties.findIndex((candidate) => candidate.name === property.name) ?? -1

    return [
      layerIndex,
      stateProperty >= 0 ? 1 : 0,
      stateProperty >= 0 ? stateProperty : commonProperty,
    ]
  }

  return {
    ...resolution,
    presentation: {
      ...resolution.presentation,
      targets: resolution.presentation.targets.map((target) => ({
        ...target,
        properties: target.properties.toSorted((left, right) => {
          if (left.order !== undefined && right.order !== undefined) {
            return left.order - right.order
          }

          const a = priority(target.name, left)
          const b = priority(target.name, right)

          return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
        }),
      })),
    },
  }
}

/** Canonical addresses captured for declarations on one receiving element. */
export type DeclarationAddresses = readonly {
  readonly name: string
  readonly addresses: readonly string[]
}[]

/** Final authored declaration addressing a canonical component, in source order. */
function canonicalPropertyOwner(declarations: DeclarationAddresses, property: string) {
  return declarations.findLast((declaration) => declaration.addresses.includes(property))?.name
}

/** Tests target-wide cascade ownership from receiver-specific writing-context facts. */
export function ownsCanonicalProperty(
  declarations: DeclarationAddresses,
  sourceProperty: string,
  canonicalProperty: string,
): boolean {
  const contributes = declarations.some(
    (declaration) =>
      declaration.name === sourceProperty && declaration.addresses.includes(canonicalProperty),
  )

  return !contributes || canonicalPropertyOwner(declarations, canonicalProperty) === sourceProperty
}

/** A shorthand still contributes when only some of its components are covered. */
export function ownsAnyComponent(declarations: DeclarationAddresses, name: string): boolean {
  return declarations.some(
    (declaration) =>
      declaration.name === name &&
      declaration.addresses.some(
        (component) => canonicalPropertyOwner(declarations, component) === name,
      ),
  )
}

/**
 * Ordinary takeovers compare winning canonical declarations, independently of
 * controller output/fallback CSS. A changed obscured shorthand cannot take over
 * its unchanged higher longhand; removing that longhand reveals its predecessor.
 * Address facts must cover every declaration in both ordered presentations.
 */
export function planDeclarationTakeovers(
  previous: LayerResolution,
  next: LayerResolution,
  target: string,
  addresses: DeclarationAddresses,
): readonly string[] {
  const before = { ...previous, presentation: previous.declarations ?? previous.presentation }
  const after = { ...next, presentation: next.declarations ?? next.presentation }
  const changed = changedLayerProperties(before, after)
  const properties = (resolution: LayerResolution) =>
    resolution.presentation.targets.find((item) => item.name === target)?.properties ?? []
  const sources = (resolution: LayerResolution) =>
    properties(resolution).map((property) => ({
      name: property.name,
      addresses: addresses.find((declaration) => declaration.name === property.name)!.addresses,
    }))
  const oldSources = sources(before)
  const newSources = sources(after)

  return [
    ...new Set([...oldSources, ...newSources].flatMap((declaration) => declaration.addresses)),
  ].filter((address) => {
    const oldName = canonicalPropertyOwner(oldSources, address)
    const newName = canonicalPropertyOwner(newSources, address)

    if (oldName !== newName) {
      return true
    }

    // The address came from at least one side's declarations; equal names are
    // therefore both defined, including when ownership remains unchanged.
    return changed.has(layerPropertyKey(target, newName!))
  })
}

interface UnchangedDeclaration {
  readonly sourceProperty: string
  readonly property: string
  readonly owner: string
}

interface LayerPlanningSnapshot {
  readonly previous: LayerResolution
  readonly next: LayerResolution
  readonly values: VariableValues
  readonly active: readonly { readonly track: ResolvedTrack }[]
  readonly retargets: ReadonlySet<string>
}

/**
 * Selects changed declarations and track instructions before browser observation.
 * Reuses layer resolution for timing, explicit frames, and declaration identity.
 * Returned templates identify the omitted endpoints that need displayed snapshots;
 * unchanged declarations need no observation.
 */
export function prepareLayerChange(snapshot: LayerPlanningSnapshot): LayerChangePreparation {
  const { previous, next } = snapshot
  const changed = new Set(snapshot.retargets)

  for (const { track } of snapshot.active) {
    if (
      track.directionalOwner !== undefined &&
      next.states.get(track.directionalOwner) !== track.ownerState
    ) {
      changed.add(layerPropertyKey(track.target, track.property))
    }
  }

  const forced = new Set(changed)
  const removedProperties = removedLayerProperties(previous, next)
  const diagnostics: string[] = []
  const templates: LayerTrackTemplate[] = []
  const unchanged: UnchangedDeclaration[] = []
  const retarget = (target: string, property: string) =>
    forced.has(layerPropertyKey(target, property))
  const warn = (message: string) => diagnostics.push(message)

  for (const change of layerChanges(previous, next)) {
    const { property, key } = change

    const template = layerTrackTemplate(change, next.states, snapshot.values, warn, retarget)

    // Directional timing can replace an effect without changing the destination.
    // Include instant requests here because they never create native tracks.
    if (change.changed || template) {
      changed.add(key)
    }

    if (template) {
      templates.push(template)
    } else if (!changed.has(key)) {
      unchanged.push({
        property: property.name,
        sourceProperty: property.sourceProperty ?? property.name,
        owner: property.owner,
      })
    }
  }

  return { changed, removedProperties, templates, diagnostics, unchanged, forced }
}

interface LayerChangePreparation {
  readonly changed: ReadonlySet<string>
  readonly removedProperties: ReadonlySet<string>
  readonly templates: readonly LayerTrackTemplate[]
  readonly diagnostics: readonly string[]
  readonly unchanged: readonly UnchangedDeclaration[]
  /** Explicit reference/directional invalidations must not be preserved as unchanged owners. */
  readonly forced: ReadonlySet<string>
}

/**
 * Completes authored tracks with displayed values keyed by property name on one
 * receiver. Expands changed declarations to that receiver's canonical addresses.
 * Missing implicit starts fail before any effects or styles are replaced.
 */
export function planLayerChange(
  preparation: LayerChangePreparation,
  receiver: ReceiverDeclarationAddresses,
  displayed: ReadonlyMap<string, string>,
) {
  const changed = new Set(preparation.changed)

  // Writing a shorthand or alias can put it after a higher declaration in CSSOM.
  // Reapply overlapping declarations in cascade order to preserve the winner.
  for (const { name, addresses } of receiver.addresses) {
    const key = layerPropertyKey(receiver.target, name)

    if (
      changed.has(key) ||
      addresses.some((address) => changed.has(layerPropertyKey(receiver.target, address)))
    ) {
      changed.add(key)

      for (const address of addresses) {
        changed.add(layerPropertyKey(receiver.target, address))
      }
    }
  }

  const tracks = preparation.templates.map((template) => {
    const source = template.implicitStart ? displayed.get(template.property) : ''

    if (source === undefined) {
      throw new Error(`Missing displayed snapshot: ${template.target}.${template.property}`)
    }

    return completeLayerTrack(template, source)
  })

  return { changed, tracks }
}

/** One planned effect's identity, unique across executors and replacements. */
export type EffectId = symbol

/** Receiver identities; no browser objects cross this boundary. */
export interface ReceiverFacts {
  readonly id: number
  readonly target: string
}

/** Canonical declaration addresses observed for one receiver. */
export interface ReceiverDeclarationAddresses extends ReceiverFacts {
  readonly addresses: DeclarationAddresses
}

export interface ReceiverAddresses extends ReceiverDeclarationAddresses {
  /** Effective controller declarations after receiver-scoped evaluated layers compose. */
  readonly bindings?: readonly string[]
  /** Controller property names needing lower ordinary values during scoped ownership; empty when none. */
  readonly fallbacks: readonly string[]
}

export interface PresentationFacts {
  readonly suspended: boolean
  readonly preserveLifecycle: boolean
  readonly receivers: readonly ReceiverFacts[]
  readonly active: readonly {
    readonly id: EffectId
    /** Frozen manual effects remain seekable even when live playback settles. */
    readonly preview: boolean
    readonly receiver: number
    readonly sourceProperty: string
    readonly sourceDestination: string
    readonly track: ResolvedTrack
  }[]
}

export interface TrackCandidate {
  readonly receiver: number
  readonly source: ResolvedTrack
  readonly track: ResolvedTrack
  readonly declarations: DeclarationAddresses
}

export interface TrackObservationRequest extends TrackCandidate {
  readonly interrupted: boolean
  readonly needs: ReturnType<typeof trackObservationNeeds>
  readonly reference: boolean
}

/** Filters canonical owners and requests only observations used by the final planner. */
export function planTrackObservations(
  candidates: readonly TrackCandidate[],
  active: PresentationFacts['active'],
  live: boolean,
) {
  const changed = new Set<string>()
  const requests: TrackObservationRequest[] = []

  for (const candidate of candidates) {
    const { source, track, receiver, declarations } = candidate

    if (!ownsCanonicalProperty(declarations, source.property, track.property)) {
      continue
    }

    changed.add(layerPropertyKey(track.target, track.property))

    const interrupted =
      live &&
      active.some(
        (effect) => effect.receiver === receiver && effect.track.property === track.property,
      )

    requests.push({
      ...candidate,
      interrupted,
      needs: trackObservationNeeds(track, interrupted, live),
      reference: live,
    })
  }

  return { changed, requests }
}

export interface StyleWrite {
  readonly receiver: number
  readonly property: string
  readonly value: string
}

/** Source-ordered writes; omitted changed means a complete presentation, including previews. */
export function presentationWrites(
  resolution: LayerResolution,
  receivers: readonly ReceiverFacts[],
  changed?: ReadonlySet<string>,
): StyleWrite[] {
  return resolution.presentation.targets.flatMap((target) =>
    target.properties.flatMap((property) => {
      if (changed && !changed.has(layerPropertyKey(target.name, property.name))) {
        return []
      }

      return receivers
        .filter((receiver) => receiver.target === target.name)
        .map((receiver) => ({
          receiver: receiver.id,
          property: property.name,
          value: property.value,
        }))
    }),
  )
}

/** Complete application instructions. The executor materializes effects without replanning. */
export interface PresentationPlan {
  readonly resolution: LayerResolution
  readonly mode: 'live' | 'preview' | 'maintenance'
  readonly cancel: readonly EffectId[]
  /** Restore owned inline declarations before applying writes, preserving external edits. */
  readonly restore: boolean
  readonly preserveLifecycle: boolean
  readonly writes: readonly StyleWrite[]
  readonly start: readonly TrackPlan[]
}

export interface ReceiverPresentationChange {
  readonly receiver: ReceiverDeclarationAddresses
  /** Cascade restricted to this receiver's logical target. */
  readonly resolution: LayerResolution
  /** Includes accepted canonical tracks as well as changed authored declarations. */
  readonly changed: ReadonlySet<string>
  readonly preparation: LayerChangePreparation
  /** Effects on this physical receiver and logical target only. */
  readonly active: PresentationFacts['active']
  readonly start: readonly TrackPlan[]
}

/**
 * Plans live cancellation and writes from the scoped cascades. Restoration affects
 * every receiver, so any removal requires a full reapply outside suspension.
 */
export function planPresentation(
  resolution: LayerResolution,
  facts: PresentationFacts,
  changes: readonly ReceiverPresentationChange[],
): PresentationPlan {
  const cancel = new Set<EffectId>()
  const writes: StyleWrite[] = []
  const restore =
    !facts.suspended && changes.some(({ preparation }) => preparation.removedProperties.size > 0)

  for (const { receiver, resolution: scoped, preparation, active, changed } of changes) {
    const removed = preparation.removedProperties

    for (const effect of active) {
      const propertyKey = layerPropertyKey(receiver.target, effect.track.property)
      const authored = layerPropertyKey(receiver.target, effect.sourceProperty)

      if (
        !removed.has(propertyKey) &&
        !removed.has(authored) &&
        !changed.has(propertyKey) &&
        !changed.has(authored)
      ) {
        continue
      }

      const declaration = canonicalPropertyOwner(receiver.addresses, effect.track.property)

      if (
        !preparation.forced.has(propertyKey) &&
        preparation.unchanged.some(
          (row) =>
            row.property === declaration &&
            row.owner === effect.track.owner &&
            row.sourceProperty === effect.sourceProperty,
        )
      ) {
        continue
      }

      cancel.add(effect.id)
    }

    if (!facts.suspended) {
      writes.push(...presentationWrites(scoped, [receiver], restore ? undefined : changed))
    }
  }

  return {
    resolution,
    mode: 'live',
    cancel: [...cancel],
    restore,
    preserveLifecycle: facts.preserveLifecycle,
    writes,
    start: changes.flatMap((change) => change.start),
  }
}

/** Reconciles the completed effect's physical receiver across its accepted target aliases. */
export function planEffectCompletion(
  resolution: LayerResolution,
  receivers: readonly ReceiverFacts[],
  effect: PresentationFacts['active'][number],
): PresentationPlan {
  return {
    resolution,
    mode: 'maintenance',
    cancel: [effect.id],
    restore: false,
    preserveLifecycle: false,
    writes: [
      {
        receiver: effect.receiver,
        property: effect.sourceProperty,
        value: effect.sourceDestination,
      },
      ...presentationWrites(
        resolution,
        receivers.filter((receiver) => receiver.id === effect.receiver),
      ),
    ],
    start: [],
  }
}

/** Reapplies the accepted cascade after restoration. Runtime requests this only for ready bindings. */
export function planReconciliation(
  resolution: LayerResolution,
  receivers: readonly ReceiverFacts[],
): PresentationPlan {
  return {
    resolution,
    mode: 'live',
    cancel: [],
    restore: false,
    preserveLifecycle: false,
    writes: presentationWrites(resolution, receivers),
    start: [],
  }
}

/** Final, browser-independent playback instructions for one canonical property. */
export interface TrackPlan {
  readonly id: EffectId
  readonly receiver: number
  readonly track: ResolvedTrack
  readonly sourceProperty: string
  readonly sourceDestination: string
  readonly frames: readonly RenderedFrame[]
  readonly progress?: ReturnType<SpringPlayback['timing']>['samples']
  readonly durationMs: number
  readonly easing: string
  readonly fill: 'both' | 'backwards'
  readonly reference?: string
  /** Pure analytic sampler using effect-local milliseconds and canonical units/ms. */
  readonly trajectory?: (milliseconds: number) => MotionSample
}

export interface TrackSnapshot {
  readonly id: EffectId
  readonly receiver: number
  readonly source: ResolvedTrack
  readonly track: ResolvedTrack
  readonly declarations: DeclarationAddresses
  readonly displayed?: string
  readonly interrupted: boolean
  readonly motion?: SpringObservation
  readonly reference?: string
}

export function trackTiming(track: ResolvedTrack, spring?: SpringPlayback) {
  if (track.timing.kind === 'tween') {
    return { durationMs: track.timing.durationMs, easing: 'linear' }
  }

  if (!spring) {
    throw new Error('Missing spring playback capability')
  }

  return spring.timing(track.timing)
}

/** Determines observation needs before the executor reads displayed/numeric values. */
export function trackObservationNeeds(
  track: ResolvedTrack,
  interrupted: boolean,
  handoff: boolean,
) {
  return {
    displayed: track.implicitStart === true || interrupted,
    motion:
      handoff &&
      track.timing.kind !== 'tween' &&
      track.keyframes.every((frame) => frame.offset === 0 || frame.offset === 1),
  }
}

/**
 * Plans ownership, displayed-start interruption, scalar or supported numeric spring
 * playback from supplied facts. No clock, browser state, or native effect is read.
 * Returns undefined when a later declaration owns the canonical property. Missing
 * requested displayed observations reject planning before effect replacement.
 */
export function planTrack(
  snapshot: TrackSnapshot,
  timing: ReturnType<typeof trackTiming>,
  fill: TrackPlan['fill'],
  spring?: SpringPlayback,
): TrackPlan | undefined {
  const { source, track } = snapshot

  if (!ownsCanonicalProperty(snapshot.declarations, source.property, track.property)) {
    return undefined
  }

  const needs = trackObservationNeeds(track, snapshot.interrupted, snapshot.motion !== undefined)

  let frames = track.keyframes

  if (needs.displayed) {
    const displayed = snapshot.displayed

    if (displayed === undefined) {
      throw new Error(`Missing displayed track snapshot: ${track.target}.${track.property}`)
    }

    frames = frames.map((frame, index) => (index === 0 ? { ...frame, value: displayed } : frame))
  }

  const handoff =
    track.timing.kind !== 'tween' && snapshot.motion
      ? spring?.frames(track.property, track.timing, needs.motion, snapshot.motion)
      : undefined

  return {
    id: snapshot.id,
    receiver: snapshot.receiver,
    track,
    sourceProperty: source.sourceProperty ?? source.property,
    sourceDestination: source.sourceDestination ?? source.destinationValue,
    frames: handoff?.frames ?? frames,
    progress: 'samples' in timing ? timing.samples : undefined,
    durationMs: handoff?.durationMs ?? timing.durationMs,
    easing: handoff ? 'linear' : timing.easing,
    fill,
    reference: snapshot.reference,
    trajectory: handoff?.sample,
  }
}
