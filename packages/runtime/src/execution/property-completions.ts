import type { LayerResolution } from '../composition/layers.ts'
import { finishedProperty } from '../evaluation/events.ts'
import type { Definition } from '../model/definition.ts'
import { layerPropertyKey } from '../model/presentation.ts'
import { decodeProperty, probeDestination } from '../motion/property-codec.ts'
import { propertyRule } from '../motion/property-rules.ts'
import type { ExecutionEnvironment } from './execution-contracts.ts'
import type {
  EffectId,
  ReceiverPresentationChange,
  TrackPlan,
  TrackSnapshot,
} from './presentation-planner.ts'

/** A request can own several native effects when CSS expands a shorthand. */
type Request = Set<TrackPlan['id']>

function address({ track, sourceProperty }: TrackPlan) {
  return layerPropertyKey(track.target, sourceProperty)
}

/**
 * One generation per observed property, owned by a single Motion instance.
 * Generation identity stays valid through queued delivery, until cancellation
 * or replacement. Motions without handlers do no completion bookkeeping.
 */
export class PropertyCompletions {
  readonly #requests = new Map<string, Request>()
  readonly #watched: ReadonlySet<string>

  private constructor(watched: ReadonlySet<string>) {
    this.#watched = watched
  }

  static forDefinition(definition: Definition) {
    const watched = new Set<string>()

    for (const layer of definition.layers) {
      for (const handler of [...(layer.transitions ?? []), ...(layer.occurrences ?? [])]) {
        const key = handler.event && finishedProperty(handler.event)

        if (key) {
          watched.add(key)
        }
      }
    }

    return watched.size ? new PropertyCompletions(watched) : undefined
  }

  cancel() {
    this.#requests.clear()
  }

  /** Entering a new state can request exactly the previous timing and endpoint. */
  retargets(from: LayerResolution, to: LayerResolution, forced: ReadonlySet<string>) {
    const result = new Set(forced)

    for (const target of to.presentation.targets) {
      for (const property of target.properties) {
        const key = layerPropertyKey(target.name, property.name)

        if (
          !this.#watched.has(key) ||
          from.states.get(property.owner) === to.states.get(property.owner)
        ) {
          continue
        }

        const state = to.selection?.find(({ layer }) => layer.name === property.owner)?.state
        const declaration = state?.targets.find((entry) => entry.name === target.name)

        if (declaration?.properties.some((entry) => entry.name === property.name)) {
          result.add(key)
        }
      }
    }

    return result
  }

  /** Authored intermediate frames and momentum can move even between equal endpoints. */
  stationary(
    element: HTMLElement,
    snapshot: TrackSnapshot,
    plan: TrackPlan,
    preparation: ReceiverPresentationChange['preparation'],
  ) {
    if (!this.#watched.has(address(plan)) || plan.track.keyframes.length !== 2) {
      return false
    }

    // Probes still see the previous CSS context. A simultaneous declaration
    // change can alter a percentage basis or custom property after the writes.
    if (plan.reference !== undefined || plan.track.keyframes.at(-1)!.value.includes('var(')) {
      const key = layerPropertyKey(snapshot.source.target, snapshot.source.property)

      if (
        preparation.removedProperties.size ||
        [...preparation.changed].some((other) => other !== key)
      ) {
        return false
      }
    }

    const { start, end } = snapshot.motion ?? {}

    if (start?.velocity.some((velocity) => velocity !== 0)) {
      return false
    }

    // Numeric springs synthesize many samples. Their observed endpoints are
    // already in the receiver's canonical coordinates.
    const first = plan.frames[0].value
    const last = plan.frames.at(-1)!.value

    if (first === last) {
      return true
    }

    const property = plan.track.property

    // The implicit start is already displayed. Only probe authored values
    // whose computed representation was not observed for spring handoff.
    function endpoint(value: string, displayed: boolean) {
      function read() {
        return propertyRule(property)
          ? decodeProperty(element, property)?.values
          : [displayed ? value : getComputedStyle(element).getPropertyValue(property)]
      }

      return displayed ? read() : probeDestination(element, property, value, read)
    }

    const origin =
      snapshot.displayed !== undefined || plan.trajectory
        ? (start?.value ?? endpoint(first, true))
        : endpoint(first, false)
    const destination = end ?? endpoint(last, false)

    return !!origin && origin.every((value, index) => value === destination?.[index])
  }

  /** Commit only after successful native effect installation and final style writes. */
  accept(
    changes: readonly ReceiverPresentationChange[],
    cancel: readonly EffectId[],
    instant: ReadonlySet<string>,
    environment: ExecutionEnvironment,
  ) {
    const requested = new Map<string, Request>()
    const cancelled = new Set(cancel)

    for (const key of instant) {
      if (this.#watched.has(key)) {
        requested.set(key, new Set())
      }
    }

    for (const { preparation, active, start } of changes) {
      // A changed shorthand expands to every canonical address, including
      // longhands still owned by a higher declaration. Only retire a physical
      // effect when the accepted plan cancels it.
      for (const effect of active) {
        if (cancelled.has(effect.id)) {
          this.#requests.delete(layerPropertyKey(effect.track.target, effect.sourceProperty))
        }
      }

      // Queued completions no longer have an effect to cancel.
      for (const key of [...preparation.removedProperties, ...preparation.changed]) {
        this.#requests.delete(key)
      }

      for (const plan of start) {
        const key = address(plan)

        if (!this.#watched.has(key)) {
          continue
        }

        const effects = requested.get(key) ?? new Set()
        requested.set(key, effects)

        effects.add(plan.id)
      }
    }

    for (const [key, effects] of requested) {
      this.#requests.set(key, effects)

      if (!effects.size) {
        this.#notify(key, effects, environment)
      }
    }
  }

  finish(entry: TrackPlan, environment: ExecutionEnvironment) {
    const key = address(entry)
    const effects = this.#requests.get(key)

    if (effects?.delete(entry.id) && !effects.size) {
      this.#notify(key, effects, environment)
    }
  }

  #notify(key: string, request: Request, environment: ExecutionEnvironment) {
    environment.notify({
      time: performance.now(),
      snapshots: new Map(),
      event: key,
      isCurrent: () => this.#requests.get(key) === request,
    })
  }
}
