import { LayoutReadBatch } from '../../layout/layout-bounds.ts'
import { readLayoutStyleObservations } from '../../layout/style-observation.ts'
import { layoutConstraintPhases, type LayoutConstraintProperty } from './layout-constraints.ts'
import { batchLayoutWrites } from './layout-write-phase.ts'
import { releaseResources } from '../../evaluation/resource-cleanup.ts'
import { ProjectionReadPhase, type LayoutProjectionSnapshot } from './projection-read.ts'
import { captureInheritedVector } from './layout-capture.ts'
import { registerLayoutRead } from '../../layout/layout-scheduler.ts'
import type { LayoutCandidate, LayoutParticipant } from './layout-participant.ts'
import type { ProjectionMatrix } from '../../layout/projection-matrix.ts'
import { identityProjection } from './projection.ts'
import {
  projectVector,
  planProjectionVector,
  projectionVectorTransform,
  type ProjectionVector,
  type ProjectionVectorState,
  type ProjectionMotionResultFor,
} from './projection-shape.ts'

const axes = ['x', 'y', 'width', 'height'] as const
const zero = Object.freeze([0, 0, 0, 0, 0, 0])

type Candidate = LayoutCandidate & { readonly participant: LayoutParticipant }
type Motion = {
  readonly candidate: Candidate
  readonly destination: LayoutProjectionSnapshot
  readonly shape: ProjectionVector
  frame: LayoutProjectionSnapshot
  readonly motion: ProjectionMotionResultFor<ProjectionVectorState>
  start: number
  cumulative: ProjectionMatrix
  constraints?: Map<LayoutConstraintProperty, string>
}

function enabled(candidate: LayoutCandidate): boolean {
  return (
    !candidate.blocked &&
    !!candidate.configuration &&
    axes.some((axis) => candidate.configuration?.axes[axis])
  )
}

function sameGeometry(
  a: LayoutProjectionSnapshot | undefined,
  b: LayoutProjectionSnapshot | undefined,
): boolean {
  if (!a || !b) return a === b

  return (
    axes.every(
      (axis) =>
        Math.abs(a.box[axis] - b.box[axis]) <=
        (axis === 'x' || axis === 'y' ? a.positionPrecision + b.positionPrecision : 1e-7),
    ) &&
    (['a', 'b', 'c', 'd'] as const).every(
      (axis) => Math.abs(a.frame[axis] - b.frame[axis]) < 1e-7,
    ) &&
    a.absolute?.containingBlock === b.absolute?.containingBlock &&
    (a.absolute?.lengths.every((value, index) => value === b.absolute?.lengths[index]) ??
      !b.absolute)
  )
}

function parentMotion(
  element: HTMLElement,
  motions: ReadonlyMap<HTMLElement, Motion>,
): Motion | undefined {
  let parent = element.parentElement

  while (parent) {
    const motion = motions.get(parent)
    if (motion) return motion
    parent = parent.parentElement
  }

  return undefined
}

function sample(motion: Motion, time: number): ProjectionVectorState {
  return motion.motion.kind === 'motion'
    ? motion.motion.sample(time - motion.start)
    : { shape: motion.shape, velocity: zero }
}

/** Acquires temporary owners in one write phase and releases them in reverse order. */
function withLayoutOverrides<Entry, Result>(
  entries: readonly Entry[],
  acquire: (entry: Entry, remember: (release: () => void) => void) => void,
  read: (owners: Map<Entry, () => void>) => Result,
): Result {
  const owners = new Map<Entry, () => void>()
  try {
    batchLayoutWrites(() => {
      for (const entry of entries)
        acquire(entry, (release) => {
          owners.set(entry, release)
        })
    })
    return read(owners)
  } finally {
    batchLayoutWrites(() => releaseResources([...owners.values()].toReversed()))
  }
}

/** Browser-native interpolation; derivatives use the performance clock in milliseconds. */
function tweenSampler(duration: number, easing: string) {
  const effect = new KeyframeEffect(null, [], { duration, easing, fill: 'both' })
  const animation = new Animation(effect)
  animation.pause()
  const progress = (time: number) => {
    animation.currentTime = Math.max(0, Math.min(duration, time))
    // Positive duration and fill:both keep every clamped sample in an active interval.
    return effect.getComputedTiming().progress!
  }

  return (time: number) => {
    const low = Math.max(0, time - 0.01)
    const high = Math.min(duration, time + 0.01)

    return { value: progress(time), velocity: (progress(high) - progress(low)) / (high - low) }
  }
}

/**
 * One Vue application's mutation transactions and retained full-shape trajectories.
 * A reproducible transaction needs natural before/after border boxes and renderer
 * frames for coordinated receiver identities/binding generations. Retained shape
 * uses physical origin/xEdge/yEdge in scroll-neutral reference CSS px, velocity in
 * px/ms, and one absolute performance-ms clock. Underlying paint is observed apart
 * from generated correction; authored effect clocks remain native effect-local.
 * These browser snapshots are execution state, never serialized Definition IR or
 * source edits. Ordinary property previews have no such geometry capture.
 *
 * begin() precedes DOM mutation; finish() follows binding/input reconciliation in
 * the same microtask checkpoint, before paint. Capture includes disabled potential
 * receivers. Only these transactions start motion; shared external observations
 * refresh geometry and terminate correction on actual change.
 *
 * Executor owns all style output. Geometry is read in explicit batches; ordinary
 * playback samples retained physical shapes/velocities without measuring the DOM.
 */
export class LayoutCoordinator {
  readonly #participants = new Set<LayoutParticipant>()
  readonly #motions = new Map<HTMLElement, Motion>()
  #captures?: Map<HTMLElement, ProjectionVectorState>
  #revisions = new Map<LayoutParticipant, number>()
  #baseline: ReadonlyMap<HTMLElement, LayoutProjectionSnapshot | undefined> = new Map()
  #observed: HTMLElement[] = []
  #cleanup?: () => void
  #frame?: number
  private disposed = false

  private readonly report: (error: unknown) => void
  constructor(report: (error: unknown) => void) {
    this.report = report
  }

  register(participant: LayoutParticipant): () => void {
    this.#participants.add(participant)
    participant.onLayoutChange = this.#ownershipChanged

    return () => {
      participant.onLayoutChange = undefined
      this.#participants.delete(participant)
      const removed = [...this.#motions].filter(
        ([, motion]) => motion.candidate.participant === participant,
      )
      for (const [element] of removed) this.#motions.delete(element)
      this.#stopIfIdle()

      releaseResources([
        () => this.#release(removed, [participant]),
        () => this.#refreshObservation(),
      ])
    }
  }

  #candidates(transaction = false): Candidate[] {
    const candidates = new Map<HTMLElement, Candidate>()

    for (const participant of this.#participants) {
      for (const candidate of participant.layoutCandidates(
        transaction ? this.#revisions.get(participant) : undefined,
      )) {
        const previous = candidates.get(candidate.element)
        candidates.set(candidate.element, {
          ...candidate,
          participant,
          blocked: candidate.blocked || !!previous?.blocked,
        })
      }
    }

    // Ancestor-only comparisons are not transitive when an unrelated root lies
    // between child and parent registrations. A shared depth rank gives every
    // ancestor precedence, independently of participant/Teleport registration order.
    const depths = new Map<HTMLElement, number>()
    const depth = (element: HTMLElement) => {
      const path: HTMLElement[] = []
      let current: HTMLElement | null = element
      let value = 0

      while (current) {
        const known = depths.get(current)

        if (known !== undefined) {
          value = known
          break
        }

        path.push(current)
        current = current.parentElement
      }

      for (const ancestor of path.toReversed()) depths.set(ancestor, ++value)

      return value
    }

    return [...candidates.values()]
      .map((candidate) => ({ candidate, depth: depth(candidate.element) }))
      .toSorted((a, b) => a.depth - b.depth)
      .map(({ candidate }) => candidate)
  }

  #release(
    motions: Iterable<readonly [HTMLElement, Motion]> = this.#motions,
    participants: Iterable<LayoutParticipant> = [],
  ) {
    batchLayoutWrites(() =>
      releaseResources([
        ...Array.from(
          motions,
          ([element, motion]) =>
            () =>
              motion.candidate.participant.layoutTransform(element, undefined),
        ),
        ...Array.from(participants, (participant) => () => participant.layoutCleanup()),
      ]),
    )
  }

  private read(candidates: readonly Candidate[], shared?: LayoutReadBatch) {
    const initial = shared ?? new LayoutReadBatch()
    const phase = new ProjectionReadPhase(
      candidates.map((candidate) => candidate.element),
      initial,
    )
    const owners = new Map(
      candidates.map((candidate) => [candidate.element, candidate.participant]),
    )
    const fallback = candidates[0]?.participant

    try {
      return withLayoutOverrides(
        fallback ? phase.suspensions : [],
        ({ element, properties }, remember) => {
          remember((owners.get(element) ?? fallback).layoutMeasure(element, properties))
        },
        (prepared) => {
          // Materialize effectiveness for every overlay before restoring any owner.
          const preservesViewports = phase.preservesViewports()
          const ineffective = [...prepared.keys()].filter(
            ({ element }) => !preservesViewports || !phase.neutral(element),
          )
          batchLayoutWrites(() => {
            for (const entry of ineffective) {
              const restore = prepared.get(entry)!
              prepared.delete(entry)
              restore()
            }
          })

          const batch = phase.suspensions.length ? new LayoutReadBatch() : initial
          return new Map(candidates.map(({ element }) => [element, phase.read(element, batch)]))
        },
      )
    } finally {
      if (phase.suspensions.length) shared?.invalidate()
    }
  }

  begin() {
    try {
      if (this.disposed || this.#captures) return

      const time = performance.now()
      this.#render(time)
      const candidates = this.#candidates()
      const displayed = this.read(candidates)
      this.#revisions = new Map(
        [...this.#participants].map((participant) => [participant, participant.layoutRevision]),
      )
      this.#captures = new Map()

      for (const candidate of candidates) {
        const visual = displayed.get(candidate.element)
        if (!visual) continue

        const motion = this.#motions.get(candidate.element)
        const parent = parentMotion(candidate.element, this.#motions)
        const shape = projectVector(visual.box, visual.frame)
        const state = motion
          ? sample(motion, time)
          : parent
            ? captureInheritedVector(
                visual,
                {
                  cumulative: parent.cumulative,
                  frame: parent.frame,
                  sample: (at) => sample(parent, at),
                },
                time,
              )
            : shape
              ? { shape, velocity: zero }
              : undefined
        if (state) this.#captures.set(candidate.element, state)
      }
    } catch (error) {
      this.#recover(error)
      throw error
    }
  }

  finish() {
    try {
      this.#commit()
    } catch (error) {
      this.#recover(error)
      throw error
    }
  }

  #commit() {
    if (this.disposed) return

    const captures = this.#captures
    this.#captures = undefined
    const candidates = this.#candidates(true)
    this.#release()
    const snapshots = this.read(candidates)
    const previousMotions = new Map(this.#motions)
    let fresh = this.#plan(candidates, snapshots, captures, previousMotions)
    const stable = this.#readOwnedDestinations(candidates, snapshots)
    if (stable !== snapshots) fresh = this.#plan(candidates, stable, captures, previousMotions)

    this.#baseline = stable
    this.#installFrames(candidates)
    const start = performance.now()
    for (const motion of fresh) motion.start = start
    this.#render(start)
    this.#refreshObservation()
    this.#schedule()
  }

  /**
   * Once projection is known to own a target, observe its overridden CSS transform
   * in the same identity basis used for output. Only an already non-none natural
   * transform is replaced here: its containing block remains unchanged. In
   * particular, natural none/transform changes can still reflow absolute children.
   * Unrelated ancestor presentation stays under the ordinary read-only/overlay path.
   */
  #readOwnedDestinations(
    candidates: readonly Candidate[],
    snapshots: ReadonlyMap<HTMLElement, LayoutProjectionSnapshot | undefined>,
    shared?: LayoutReadBatch,
  ) {
    const owned = [...this.#motions.values()].filter(
      (motion) => snapshots.get(motion.candidate.element)?.cssTransform,
    )
    if (owned.length === 0) return snapshots

    try {
      return withLayoutOverrides(
        owned,
        ({ candidate: { element, participant } }, remember) => {
          // An interrupted identity write can still acquire native or inline resources.
          remember(() => participant.layoutTransform(element, undefined))
          participant.layoutTransform(element, 'matrix(1, 0, 0, 1, 0, 0)')
        },
        () => this.read(candidates),
      )
    } finally {
      shared?.invalidate()
    }
  }

  /** Shared selection/trajectory planning for natural and owned observation bases. */
  #plan(
    candidates: readonly Candidate[],
    snapshots: ReadonlyMap<HTMLElement, LayoutProjectionSnapshot | undefined>,
    captures: ReadonlyMap<HTMLElement, ProjectionVectorState> | undefined,
    previousMotions: ReadonlyMap<HTMLElement, Motion>,
  ): Motion[] {
    this.#motions.clear()
    const fresh: Motion[] = []
    // Snapshot replay consumes this set synchronously. Grow it only after each
    // accepted ancestor, preserving the same prefix for every following candidate.
    const excluded = new Set<HTMLElement>()

    for (const candidate of candidates) {
      const destination = snapshots.get(candidate.element)?.withoutTransforms(excluded)
      const previous = captures?.get(candidate.element)
      if (!enabled(candidate) || !destination || !previous) continue

      const configuration = candidate.configuration!
      const existing = previousMotions.get(candidate.element)
      const unchanged =
        existing &&
        sameGeometry(existing.destination, destination) &&
        axes.every(
          (axis) => existing.candidate.configuration?.axes[axis] === configuration.axes[axis],
        )

      if (unchanged) {
        this.#motions.set(candidate.element, { ...existing, candidate })
        excluded.add(candidate.element)
        continue
      }

      const shape = projectVector(destination.box, destination.frame)
      if (!shape) continue

      const timing = configuration.timing
      const tween =
        timing?.kind === 'tween' && timing.durationMs > 0 && timing.easing !== 'linear'
          ? tweenSampler(timing.durationMs, timing.easing)
          : undefined
      const motion = planProjectionVector(
        previous,
        shape,
        configuration.axes,
        timing,
        tween,
        candidate.spring,
      )
      if (motion.kind === 'settle' && !parentMotion(candidate.element, this.#motions)) continue

      const entry: Motion = {
        candidate,
        destination,
        shape,
        frame: destination,
        motion,
        start: 0,
        cumulative: identityProjection,
      }
      this.#motions.set(candidate.element, entry)
      excluded.add(candidate.element)
      fresh.push(entry)
    }

    return fresh
  }

  #installFrames(candidates: readonly Candidate[]) {
    if (this.#motions.size === 0) return

    // Identity establishes the same containing blocks as the generated transform.
    // The renderer uses these actual local dimensions/frames while the trajectory
    // retains the natural physical destination, including absolute percentage boxes.
    batchLayoutWrites(() => {
      for (const [element, motion] of this.#motions) {
        motion.constraints = undefined
        motion.candidate.participant.layoutTransform(element, 'matrix(1, 0, 0, 1, 0, 0)')
      }
    })
    let frames = this.read(candidates)

    // Transform establishes a containing block for absolute descendants. Preserve
    // their destination text layout with fixed used-size constraints, not dimension
    // animation. CSSOM logical sizes already account for box-sizing/writing-mode.
    // Restore differing percentage padding first, then inline layout; auto block
    // size can recover naturally before the final block-size check.
    for (const rules of layoutConstraintPhases) {
      let changed = false
      batchLayoutWrites(() => {
        for (const [element, motion] of this.#motions) {
          const natural = motion.destination.absolute
          const actual = frames.get(element)?.absolute
          if (!natural || !actual || natural.containingBlock === actual.containingBlock) continue

          const constraints = motion.constraints ?? new Map<LayoutConstraintProperty, string>()
          let constrained = false
          for (const [property, source] of rules) {
            if (natural.lengths[source] === actual.lengths[source]) continue
            constraints.set(property, natural.lengths[source])
            constrained = true
          }
          if (!constrained) continue

          motion.constraints = constraints
          motion.candidate.participant.layoutTransform(
            element,
            'matrix(1, 0, 0, 1, 0, 0)',
            constraints,
          )
          changed = true
        }
      })

      if (changed) frames = this.read(candidates)
    }

    batchLayoutWrites(() => {
      for (const [element, motion] of this.#motions) {
        const frame = frames.get(element)
        if (frame) motion.frame = frame
        else {
          this.#motions.delete(element)
          motion.candidate.participant.layoutTransform(element, undefined)
        }
      }
    })
  }

  #render(time: number) {
    let released = false

    batchLayoutWrites(() => {
      for (const [element, motion] of this.#motions) {
        const running =
          motion.motion.kind === 'motion' && time - motion.start < motion.motion.durationMs
        if (running || parentMotion(element, this.#motions)) continue

        this.#motions.delete(element)
        motion.candidate.participant.layoutTransform(element, undefined)
        released = true
      }
    })

    // An ending ancestor can release a containing block or ordinary CSS rotation.
    // Refresh only at this ownership boundary, never on ordinary playback frames.
    if (released && this.#motions.size > 0)
      this.#installFrames([...this.#motions.values()].map((motion) => motion.candidate))

    const settled: { element: HTMLElement; motion: Motion }[] = []
    const outputs: {
      element: HTMLElement
      motion: Motion
      output: Extract<ReturnType<typeof projectionVectorTransform>, { kind: 'projection' }>
    }[] = []

    for (const [element, motion] of this.#motions) {
      const parent = parentMotion(element, this.#motions)
      const output = projectionVectorTransform(
        sample(motion, time).shape,
        motion.frame.box,
        motion.frame.frame,
        parent?.cumulative,
        motion.frame.origin,
      )

      if (output.kind === 'settle') {
        this.#motions.delete(element)
        settled.push({ element, motion })
      } else {
        motion.cumulative = output.cumulative
        outputs.push({ element, motion, output })
      }
    }

    batchLayoutWrites(() => {
      for (const { element, motion } of settled)
        motion.candidate.participant.layoutTransform(element, undefined)
    })

    readLayoutStyleObservations(outputs, ({ element, motion }) =>
      motion.candidate.participant.layoutStyleObservation(
        element,
        motion.destination.box.width,
        motion.destination.box.height,
      ),
    )

    batchLayoutWrites(() => {
      for (const { element, motion, output } of outputs)
        motion.candidate.participant.layoutTransform(
          element,
          output.transform,
          motion.constraints,
          {
            width: motion.destination.box.width,
            height: motion.destination.box.height,
            distortion: output.distortion,
          },
        )
    })
  }

  #schedule() {
    if (this.#frame !== undefined || this.#motions.size === 0) return

    this.#frame = requestAnimationFrame((time) => {
      this.#frame = undefined

      try {
        this.#render(time)
        this.#schedule()
      } catch (error) {
        this.#observationFailed(error)
      }
    })
  }

  #ownershipChanged = () => {
    const candidates = new Map(
      this.#candidates().map((candidate) => [candidate.element, candidate]),
    )

    batchLayoutWrites(() => {
      for (const [element, motion] of this.#motions) {
        const candidate = candidates.get(element)
        const sourceChanged =
          candidate?.configuration?.source.declaration !==
          motion.candidate.configuration?.source.declaration
        if (
          candidate &&
          enabled(candidate) &&
          !sourceChanged &&
          !axes.some(
            (axis) =>
              motion.candidate.configuration?.axes[axis] && !candidate.configuration?.axes[axis],
          )
        )
          continue

        this.#motions.delete(element)
        motion.candidate.participant.layoutTransform(element, undefined)
      }
    })

    this.#stopIfIdle()
  }

  #stopIfIdle() {
    if (this.#motions.size === 0 && this.#frame !== undefined) {
      cancelAnimationFrame(this.#frame)
      this.#frame = undefined
    }
  }

  #refreshObservation() {
    const elements = this.#candidates()
      .filter(enabled)
      .map((candidate) => candidate.element)
    if (
      elements.length === this.#observed.length &&
      elements.every((element, index) => element === this.#observed[index])
    )
      return

    this.#cleanup?.()
    this.#cleanup = undefined
    this.#observed = elements
    if (elements.length === 0) return

    let initializing = true
    this.#cleanup = registerLayoutRead(
      elements[0].ownerDocument,
      (batch) => {
        if (initializing || this.#captures) return () => {}

        const candidates = this.#candidates().filter(enabled)
        const snapshots = this.#readOwnedDestinations(
          candidates,
          this.read(candidates, batch),
          batch,
        )
        const changed = [...snapshots].some(
          ([element, snapshot]) => !sameGeometry(snapshot, this.#baseline.get(element)),
        )

        return () => {
          this.#baseline = snapshots
          if (changed) this.settle()
        }
      },
      elements,
      {
        visual: true,
        prepare: () => {
          if (initializing || this.#captures) return () => {}
          this.#release()
          return () => this.#render(performance.now())
        },
        onError: this.#observationFailed,
      },
    )
    initializing = false
  }

  private settle(participants: Iterable<LayoutParticipant> = []) {
    const motions = [...this.#motions]
    this.#motions.clear()
    this.#stopIfIdle()
    this.#release(motions, participants)
  }

  #recover(error: unknown) {
    this.#captures = undefined
    const cleanup = this.#cleanup
    this.#cleanup = undefined
    this.#observed = []

    try {
      releaseResources([() => this.settle(this.#participants), () => cleanup?.()])
    } catch (cleanupError) {
      this.report(
        new AggregateError([error, cleanupError], 'Layout recovery failed', { cause: error }),
      )
    }
  }

  #observationFailed = (error: unknown) => {
    this.#recover(error)
    this.report(error)
  }

  dispose() {
    this.disposed = true
    const cleanup = this.#cleanup
    this.#cleanup = undefined
    this.#captures = undefined
    this.#baseline = new Map()
    this.#revisions.clear()
    this.#observed = []
    const participants = [...this.#participants]
    for (const participant of participants) participant.onLayoutChange = undefined
    this.#participants.clear()

    releaseResources([() => this.settle(participants), () => cleanup?.()])
  }
}
