import { getOrAdd } from '../evaluation/map.ts'
import type { ActiveTrack } from './browser-executor.ts'
import type { LayerResolution } from '../composition/layers.ts'
import { finishedProperty } from '../evaluation/events.ts'
import type { Definition } from '../model/definition.ts'
import { layerPropertyKey } from '../model/presentation.ts'
import { decodeProperty, probeDestination } from '../motion/property-codec.ts'
import { propertyRule } from '../motion/property-rules.ts'
import type { ExecutionEnvironment } from './execution-contracts.ts'
import {
  ownsAnyComponent,
  type EffectId,
  type ReceiverPresentationChange,
  type TrackPlan,
} from './presentation-planner.ts'

/** A request can own several native effects when CSS expands a shorthand. */
type Request = Set<TrackPlan['id']>

function address({ track, sourceProperty }: TrackPlan) {
  return layerPropertyKey(track.target, sourceProperty)
}

/**
 * A displayed matrix interpolates as a whole against another single matrix
 * or a different first primitive. Matching matrix prefixes can still have
 * independently interpolated suffixes, padded with identities on either side.
 * Keep the function lists when a variable could supply such a suffix.
 */
function usesMatrixInterpolation(first: string, last: string) {
  const singleMatrix = /^matrix(?:3d)?\([^()]*\)$/i

  return (
    singleMatrix.test(first) &&
    (singleMatrix.test(last) || /^(?:translate|scale|rotate|skew|perspective)/i.test(last))
  )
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

  /** Compare rendered endpoints after the entire presentation's style writes.
   * The first frame retains the displayed start captured before the update.
   * Intermediate frames and carried momentum still require playback. */
  stationary(element: HTMLElement, plan: TrackPlan) {
    if (!this.#watched.has(address(plan)) || plan.track.keyframes.length !== 2) {
      return false
    }

    if (plan.trajectory?.(0).velocity.some((velocity) => velocity !== 0)) {
      return false
    }

    const first = plan.frames[0].value
    // Spring frames may have been sampled against an earlier percentage basis.
    const last = plan.track.keyframes.at(-1)!.value

    if (first === last) {
      return true
    }

    const property = plan.track.property

    const compareFunctions =
      property === 'transform' && !usesMatrixInterpolation(first.trim(), last.trim())

    function endpoint(value: string) {
      return probeDestination(element, property, value, () => {
        if (compareFunctions) {
          // Computed matrices lose whole turns. Compare the function lists
          // and preserve authored values when Typed OM is unavailable.
          return [element.computedStyleMap?.().get(property)?.toString() ?? value]
        }

        return propertyRule(property)
          ? decodeProperty(element, property)?.values
          : [getComputedStyle(element).getPropertyValue(property)]
      })
    }

    const origin = endpoint(first)
    const destination = endpoint(last)

    return !!origin && origin.every((value, index) => value === destination?.[index])
  }

  /** Recheck coincident endpoints with the prepared group paused at zero.
   * Only the target and its ancestors supply the box and inherited values
   * used by relative endpoints. Keep unrelated receivers out of the probes. */
  checkIntermediateFrames(prepared: readonly ActiveTrack[], candidates: Set<ActiveTrack>) {
    const byElement = new Map<HTMLElement, ActiveTrack[]>()

    for (const entry of prepared) {
      getOrAdd(byElement, entry.element, () => []).push(entry)
    }

    for (const candidate of candidates) {
      const first = candidate.frames[0].value
      const last = candidate.track.keyframes.at(-1)!.value

      // Identical CSS values and literal opacity ratios cannot diverge with
      // layout. A var() or inherited opacity still needs its live context.
      if (
        first === last ||
        (candidate.track.property === 'opacity' &&
          Number.isFinite(parseFloat(first)) &&
          Number.isFinite(parseFloat(last)))
      ) {
        continue
      }

      if (
        !this.stationary(candidate.element, candidate) ||
        this.#movesBetweenEndpoints(candidate, byElement)
      ) {
        candidates.delete(candidate)
      }
    }
  }

  #movesBetweenEndpoints(
    candidate: ActiveTrack,
    byElement: ReadonlyMap<HTMLElement, ActiveTrack[]>,
  ) {
    const inputs: ActiveTrack[] = []
    const times = new Set<number>()

    for (let node: HTMLElement | null = candidate.element; node; node = node.parentElement) {
      for (const entry of byElement.get(node) ?? []) {
        if (entry === candidate) {
          continue
        }

        inputs.push(entry)

        for (const frame of entry.track.keyframes) {
          if (frame.offset > 0 && frame.offset < 1) {
            times.add(frame.offset * entry.durationMs)
          }
        }
      }
    }

    // Constraints can cross between authored frames. Even two linear tweens
    // (width increasing and max-width decreasing) can have identical endpoints.
    if (inputs.length > 1) {
      let previous = 0

      const boundaries = new Set([...times, ...inputs.map((entry) => entry.durationMs)])

      for (const end of [...boundaries].toSorted((a, b) => a - b)) {
        times.add((previous + end) / 2)
        previous = end
      }
    }

    if (!times.size) {
      return false
    }

    // Seek concurrent effects together. Applying just one width while
    // max-width stays at its start can hide a real change of reference.
    try {
      for (const time of times) {
        for (const { animation } of inputs) {
          animation.currentTime = time
        }

        if (!this.stationary(candidate.element, candidate)) {
          return true
        }
      }

      return false
    } finally {
      for (const { animation } of inputs) {
        animation.currentTime = 0
      }
    }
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

    for (const { receiver, preparation, active, start } of changes) {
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

      // A handler ahead of a queued completion may cover the original
      // declaration with a logical alias without changing its authored value.
      // The same target can still contribute in a different writing mode.
      for (const { name } of receiver.addresses) {
        const key = layerPropertyKey(receiver.target, name)

        if (this.#requests.get(key)?.size !== 0) {
          continue
        }

        const retained = changes.some(
          ({ receiver: other }) =>
            other.target === receiver.target && ownsAnyComponent(other.addresses, name),
        )

        if (!retained) {
          this.#requests.delete(key)
        }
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
      // The runtime checks once at dequeue. Consume this generation so later
      // unrelated updates do not recheck ownership of a delivered completion.
      isCurrent: () => {
        if (this.#requests.get(key) !== request) {
          return false
        }

        return this.#requests.delete(key)
      },
    })
  }
}
