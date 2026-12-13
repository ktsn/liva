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
import { getOrAdd } from '../../evaluation/map.ts'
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
type Capture = {
  readonly revision: number
  readonly states: ReadonlyMap<HTMLElement, ProjectionVectorState>
}
type MotionEntries = ReadonlyMap<HTMLElement, Motion>
type Motion = {
  readonly candidate: Candidate
  readonly baseline: LayoutProjectionSnapshot
  readonly destination: LayoutProjectionSnapshot
  readonly shape: ProjectionVector
  frame: LayoutProjectionSnapshot
  frameParent?: HTMLElement
  destinationAncestors: readonly HTMLElement[]
  insets: LayoutProjectionSnapshot['insets']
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

function sameGeometry(a: LayoutProjectionSnapshot, b: LayoutProjectionSnapshot): boolean {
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

function sameInsets(a: LayoutProjectionSnapshot['insets'], b: LayoutProjectionSnapshot['insets']) {
  return a.every((inset, index) => inset === b[index])
}

function parentMotion(
  element: HTMLElement,
  motions: ReadonlyMap<HTMLElement, Motion>,
): Motion | undefined {
  let parent = element.parentElement

  while (parent) {
    const motion = motions.get(parent)

    if (motion) {
      return motion
    }

    parent = parent.parentElement
  }

  return undefined
}

/** The target itself is excluded. A change to its own frame is handled by its owner. */
function hasAncestor(element: HTMLElement, ancestors: ReadonlySet<HTMLElement>): boolean {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (ancestors.has(parent)) {
      return true
    }
  }

  return false
}

function projectionAncestors(element: HTMLElement, projected: ReadonlySet<HTMLElement>) {
  const ancestors: HTMLElement[] = []

  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (projected.has(parent)) {
      ancestors.push(parent)
    }
  }

  return ancestors
}

function inAncestorOrder<Entry>(
  entries: Iterable<Entry>,
  elementOf: (entry: Entry) => HTMLElement,
): Entry[] {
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

    for (const ancestor of path.toReversed()) {
      depths.set(ancestor, ++value)
    }

    return value
  }

  return Array.from(entries, (entry) => ({ entry, depth: depth(elementOf(entry)) }))
    .toSorted((a, b) => a.depth - b.depth)
    .map(({ entry }) => entry)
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
  let result!: Result

  releaseResources([
    () => {
      batchLayoutWrites(() => {
        for (const entry of entries) {
          acquire(entry, (release) => {
            owners.set(entry, release)
          })
        }
      })
      result = read(owners)
    },
    () => batchLayoutWrites(() => releaseResources([...owners.values()].toReversed())),
  ])

  // A failure in either phase throws before the successful result is returned.
  return result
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
 * Executor owns all style output. Geometry is read in explicit batches; ordinary
 * playback samples retained physical shapes/velocities without measuring the DOM.
 */
export class LayoutCoordinator {
  readonly #participants = new Set<LayoutParticipant>()
  #motions = new Map<HTMLElement, Motion>()
  readonly #captures = new Map<LayoutParticipant, Capture>()
  readonly #releasedFrames = new Set<HTMLElement>()
  #observed = new Set<HTMLElement>()
  #cleanup?: () => void
  #frame?: number

  private readonly report: (error: unknown) => void
  constructor(report: (error: unknown) => void) {
    this.report = report
  }

  register(participant: LayoutParticipant): () => void {
    this.#participants.add(participant)
    participant.onLayoutChange = () => this.#ownershipChanged(participant)

    return () => {
      participant.onLayoutChange = undefined
      this.#participants.delete(participant)
      this.#captures.delete(participant)
      const removed = [...this.#motions].filter(
        ([, motion]) => motion.candidate.participant === participant,
      )

      for (const [element] of removed) {
        this.#forgetMotion(element)
      }

      this.#stopIfIdle()

      releaseResources([
        () => this.#release(removed, [participant]),
        () => this.#refreshObservation(),
      ])
    }
  }

  #candidates(captures: ReadonlyMap<LayoutParticipant, Capture>): Candidate[] {
    const candidates = new Map<HTMLElement, Candidate>()

    for (const [participant, { revision }] of captures) {
      for (const candidate of participant.layoutCandidates(revision)) {
        const previous = candidates.get(candidate.element)
        candidates.set(candidate.element, {
          ...candidate,
          participant,
          blocked: candidate.blocked || !!previous?.blocked,
        })
      }
    }

    return inAncestorOrder(candidates.values(), (candidate) => candidate.element)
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
    const result = new Map<HTMLElement, LayoutProjectionSnapshot | undefined>()
    const first = candidates[0]

    if (!first) {
      return result
    }

    const initial = shared ?? new LayoutReadBatch()
    const phase = new ProjectionReadPhase(
      candidates.map((candidate) => candidate.element),
      initial,
    )
    const owners = new Map(
      candidates.map((candidate) => [candidate.element, candidate.participant]),
    )

    try {
      return withLayoutOverrides(
        phase.suspensions,
        ({ element, properties }, remember) => {
          const owner =
            this.#motions.get(element)?.candidate.participant ??
            owners.get(element) ??
            first.participant
          remember(owner.layoutMeasure(element, properties))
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

          for (const { element } of candidates) {
            result.set(element, phase.read(element, batch))
          }

          return result
        },
      )
    } finally {
      if (phase.suspensions.length) {
        shared?.invalidate()
      }
    }
  }

  /** Captures one registered Motion at most once until finish. Returns whether it is pending. */
  begin(participant: LayoutParticipant): boolean {
    try {
      if (!this.#participants.has(participant)) {
        return false
      }

      if (this.#captures.has(participant)) {
        return true
      }

      const candidates = participant.layoutCandidates().map((candidate) => ({
        ...candidate,
        participant,
      }))

      if (candidates.length === 0) {
        return false
      }

      const time = performance.now()
      const affected = this.#relatedMotions(candidates)
      this.#render(time, new Map(inAncestorOrder(affected, ([element]) => element)))
      const displayed = this.read(candidates)
      const states = new Map<HTMLElement, ProjectionVectorState>()

      for (const candidate of candidates) {
        const visual = displayed.get(candidate.element)

        if (!visual) {
          continue
        }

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

        if (state) {
          states.set(candidate.element, state)
        }
      }

      this.#captures.set(participant, { revision: participant.layoutRevision, states })
      return true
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
    if (this.#captures.size === 0) {
      return
    }

    const captures = new Map(this.#captures)
    this.#captures.clear()
    const candidates = this.#candidates(captures)
    const previousMotions = new Map<HTMLElement, Motion>()

    for (const [element, motion] of this.#motions) {
      if (captures.has(motion.candidate.participant)) {
        previousMotions.set(element, motion)
        this.#motions.delete(element)
      }
    }

    this.#release(previousMotions)
    const retained = this.#relatedMotions(candidates)
    const excluded = new Set(retained.keys())
    // Natural layout includes each ancestor's authored containing block. A
    // retained projection can change it even when its matrix is replayed out.
    const plan = this.#withoutMotionOutput(retained, () => {
      const natural = this.read(candidates)
      const measured = this.#plan(candidates, natural, captures, previousMotions, excluded)
      const stable = this.#readOwnedDestinations(measured.motions, candidates, natural)

      return stable === natural
        ? measured
        : this.#plan(candidates, stable, captures, previousMotions, excluded)
    })

    for (const [element, motion] of plan.motions) {
      this.#motions.set(element, motion)
    }

    if (this.#motions.size > plan.motions.size && plan.motions.size) {
      this.#motions = new Map(inAncestorOrder(this.#motions, ([element]) => element))
    }

    this.#installFrames(plan.motions)
    const start = performance.now()

    for (const motion of plan.fresh) {
      motion.start = start
    }

    this.#render(start, plan.motions)

    // Retained descendants need new frames only when a projecting ancestor's
    // destination or ownership changes. Repair them before paint independently
    // of the transaction's receiver reads and preserve their playback clocks.
    const changed = new Set(this.#releasedFrames)
    this.#releasedFrames.clear()

    for (const [element, motion] of previousMotions) {
      const next = this.#motions.get(element)
      if (
        !next ||
        !sameGeometry(next.destination, motion.destination) ||
        !sameInsets(next.insets, motion.insets)
      ) {
        changed.add(element)
      }
    }

    for (const [element] of plan.motions) {
      if (!previousMotions.has(element)) {
        changed.add(element)
      }
    }

    const dependents = this.#dependentMotions(changed)

    for (const [element] of plan.motions) {
      dependents.delete(element)
    }

    this.#queueFrameRepair(dependents)
    this.#refreshObservation()
    this.#schedule()
  }

  #withoutMotionOutput<Result>(motions: MotionEntries, read: () => Result): Result {
    const suspensions = new Map<LayoutParticipant, Set<HTMLElement>>()

    for (const [element, { candidate }] of motions) {
      getOrAdd(suspensions, candidate.participant, () => new Set()).add(element)
    }

    return withLayoutOverrides(
      [...suspensions],
      ([participant, elements], remember) => remember(participant.suspendLayout(elements)),
      read,
    )
  }

  #relatedMotions(candidates: readonly Candidate[]): Map<HTMLElement, Motion> {
    const related = new Map<HTMLElement, Motion>()

    if (this.#motions.size === 0) {
      return related
    }

    for (const candidate of candidates) {
      for (
        let element: HTMLElement | null = candidate.element;
        element;
        element = element.parentElement
      ) {
        const motion = this.#motions.get(element)

        if (motion) {
          related.set(element, motion)
        }
      }
    }

    return related
  }

  #dependentMotions(
    changed: ReadonlySet<HTMLElement>,
    include?: MotionEntries,
    scope: MotionEntries = this.#motions,
  ): Map<HTMLElement, Motion> {
    if (changed.size === 0) {
      return new Map()
    }

    return new Map(
      [...scope].filter(
        ([element, motion]) =>
          this.#motions.get(element) === motion &&
          (include?.has(element) || hasAncestor(element, changed)),
      ),
    )
  }

  #queueFrameRepair(motions: MotionEntries, verify = false) {
    if (motions.size === 0) {
      return
    }

    queueMicrotask(() => {
      const current = new Map(
        [...motions].filter(([element, motion]) => this.#motions.get(element) === motion),
      )

      const includeDescendants = (seeds: MotionEntries) =>
        this.#dependentMotions(new Set(seeds.keys()), seeds)

      try {
        // Repaired ancestors change the cumulative transform used by their
        // descendants, including receivers just planned in the same flush.
        const affected = verify ? current : includeDescendants(current)
        this.#settleObsoleteDestinations(affected)
        const repairs = verify ? includeDescendants(this.#changedFrames(affected)) : affected
        this.#installFrames(repairs)
        this.#render(performance.now(), repairs)
        this.#refreshObservation()
      } catch (error) {
        this.#observationFailed(error)
      }
    })
  }

  /** Reads the actual renderer basis with its containing blocks and constraints installed. */
  #changedFrames(motions: MotionEntries): MotionEntries {
    const projected = new Set(this.#motions.keys())
    const frames = this.read([...motions.values()].map((motion) => motion.candidate))

    return new Map(
      [...motions].filter(([element, { frame }]) => {
        const current = frames.get(element)?.withoutTransforms(projected)

        return (
          !current ||
          !sameGeometry(current, frame) ||
          current.origin.x !== frame.origin.x ||
          current.origin.y !== frame.origin.y
        )
      }),
    )
  }

  /**
   * An endpoint captured under an owning ancestor may exclude authored CSS that
   * reappears on ownership loss. Recheck that endpoint in natural layout before
   * continuing, without using the temporary containing block as its destination.
   */
  #settleObsoleteDestinations(motions: Map<HTMLElement, Motion>) {
    const projected = new Set(this.#motions.keys())
    const ownsAncestor = (element: HTMLElement, ancestor: HTMLElement) =>
      projected.has(ancestor) && ancestor.contains(element)
    const lostAncestor = (element: HTMLElement, motion: Motion) =>
      motion.destinationAncestors.some((ancestor) => !ownsAncestor(element, ancestor))

    if (![...motions].some(([element, motion]) => lostAncestor(element, motion))) {
      return
    }

    const candidates = [...motions.values()].map((motion) => motion.candidate)
    const natural = this.#withoutMotionOutput(this.#relatedMotions(candidates), () =>
      this.read(candidates),
    )
    const settled = new Map<HTMLElement, Motion>()

    for (const [element, motion] of motions) {
      if (!lostAncestor(element, motion)) {
        continue
      }

      const retained = motion.destinationAncestors.filter((ancestor) =>
        ownsAncestor(element, ancestor),
      )
      const current = natural.get(element)?.withoutTransforms(new Set([element, ...retained]))

      if (current && sameGeometry(current, motion.destination)) {
        motion.destinationAncestors = retained
      } else {
        projected.delete(element)
        this.#forgetMotion(element)
        motions.delete(element)
        settled.set(element, motion)
      }
    }

    this.#release(settled)
  }

  #forgetMotion(element: HTMLElement) {
    this.#motions.delete(element)
    this.#releasedFrames.add(element)
  }

  /**
   * Once projection is known to own a target, observe its overridden CSS transform
   * in the same identity basis used for output. Only an already non-none natural
   * transform is replaced here: its containing block remains unchanged. In
   * particular, natural none/transform changes can still reflow absolute children.
   * Unrelated ancestor presentation stays under the ordinary read-only/overlay path.
   */
  #readOwnedDestinations(
    motions: MotionEntries,
    candidates: readonly Candidate[],
    snapshots: ReadonlyMap<HTMLElement, LayoutProjectionSnapshot | undefined>,
    shared?: LayoutReadBatch,
  ) {
    const owned = [...motions.values()].filter(
      (motion) => snapshots.get(motion.candidate.element)?.cssTransform,
    )

    if (owned.length === 0) {
      return snapshots
    }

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
    captures: ReadonlyMap<LayoutParticipant, Capture>,
    previousMotions: MotionEntries,
    retained: ReadonlySet<HTMLElement>,
  ) {
    const motions = new Map<HTMLElement, Motion>()
    const fresh: Motion[] = []
    // Snapshot replay consumes this set synchronously. Grow it only after each
    // accepted ancestor, preserving the same prefix for every following candidate.
    const excluded = new Set(retained)

    for (const candidate of candidates) {
      const baseline = snapshots.get(candidate.element)
      const destination = baseline?.withoutTransforms(excluded)
      const previous = captures.get(candidate.participant)?.states.get(candidate.element)

      if (!enabled(candidate) || !destination || !baseline || !previous) {
        continue
      }

      const configuration = candidate.configuration!
      const existing = previousMotions.get(candidate.element)
      const unchanged =
        existing &&
        sameGeometry(existing.destination, destination) &&
        axes.every(
          (axis) => existing.candidate.configuration?.axes[axis] === configuration.axes[axis],
        )

      const destinationAncestors = projectionAncestors(candidate.element, excluded)

      if (unchanged) {
        motions.set(candidate.element, {
          ...existing,
          candidate,
          baseline,
          destinationAncestors,
          insets: baseline.insets,
        })
        excluded.add(candidate.element)
        continue
      }

      const shape = projectVector(destination.box, destination.frame)

      if (!shape) {
        continue
      }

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

      if (
        motion.kind === 'settle' &&
        !parentMotion(candidate.element, motions) &&
        !parentMotion(candidate.element, this.#motions)
      ) {
        continue
      }

      const entry: Motion = {
        candidate,
        baseline,
        destination,
        shape,
        frame: destination,
        destinationAncestors,
        insets: baseline.insets,
        motion,
        start: 0,
        cumulative: identityProjection,
      }
      motions.set(candidate.element, entry)
      excluded.add(candidate.element)
      fresh.push(entry)
    }

    return { motions, fresh }
  }

  #installFrames(motions: MotionEntries) {
    if (motions.size === 0) {
      return
    }

    const candidates = [...motions.values()].map((motion) => motion.candidate)
    const retained = new Set([...this.#motions.keys()].filter((element) => !motions.has(element)))

    // Identity establishes the same containing blocks as the generated transform.
    // The renderer uses these actual local dimensions/frames while the trajectory
    // retains the natural physical destination, including absolute percentage boxes.
    batchLayoutWrites(() => {
      for (const [element, motion] of motions) {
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
        for (const [element, motion] of motions) {
          const natural = motion.destination.absolute
          const actual = frames.get(element)?.absolute

          if (!natural || !actual || natural.containingBlock === actual.containingBlock) {
            continue
          }

          const constraints = motion.constraints ?? new Map<LayoutConstraintProperty, string>()
          let constrained = false
          for (const [property, source] of rules) {
            if (natural.lengths[source] === actual.lengths[source]) {
              continue
            }

            constraints.set(property, natural.lengths[source])
            constrained = true
          }

          if (!constrained) {
            continue
          }

          motion.constraints = constraints
          motion.candidate.participant.layoutTransform(
            element,
            'matrix(1, 0, 0, 1, 0, 0)',
            constraints,
          )
          changed = true
        }
      })

      if (changed) {
        frames = this.read(candidates)
      }
    }

    batchLayoutWrites(() => {
      for (const [element, motion] of motions) {
        const frame = frames.get(element)
        if (frame) {
          motion.frame = frame.withoutTransforms(retained)
          motion.frameParent = parentMotion(element, this.#motions)?.candidate.element
        } else {
          this.#forgetMotion(element)
          motion.candidate.participant.layoutTransform(element, undefined)
        }
      }
    })
  }

  #render(time: number, entries: MotionEntries = this.#motions) {
    batchLayoutWrites(() => {
      for (const [element, motion] of entries) {
        const running =
          motion.motion.kind === 'motion' && time - motion.start < motion.motion.durationMs

        if (running || parentMotion(element, this.#motions)) {
          continue
        }

        this.#forgetMotion(element)
        motion.candidate.participant.layoutTransform(element, undefined)
      }
    })

    // An ending ancestor can release a containing block or ordinary CSS rotation.
    // Refresh only at this ownership boundary, never on ordinary playback frames.
    if (this.#releasedFrames.size) {
      const dependents = this.#dependentMotions(this.#releasedFrames, undefined, entries)

      // Only a full render visits every branch that can use a released frame.
      if (entries === this.#motions) {
        this.#releasedFrames.clear()
      }

      this.#settleObsoleteDestinations(dependents)
      this.#installFrames(dependents)
    }

    const settled: { element: HTMLElement; motion: Motion }[] = []
    const outputs: {
      element: HTMLElement
      motion: Motion
      output: Extract<ReturnType<typeof projectionVectorTransform>, { kind: 'projection' }>
    }[] = []

    for (const [element, motion] of entries) {
      if (this.#motions.get(element) !== motion) {
        continue
      }

      const parent = parentMotion(element, this.#motions)
      const output = projectionVectorTransform(
        sample(motion, time).shape,
        motion.frame.box,
        motion.frame.frame,
        parent?.cumulative,
        motion.frame.origin,
      )

      if (output.kind === 'settle' || (motion.motion.kind === 'settle' && !parent)) {
        this.#forgetMotion(element)
        settled.push({ element, motion })
      } else {
        motion.cumulative = output.cumulative
        outputs.push({ element, motion, output })
      }
    }

    batchLayoutWrites(() => {
      for (const { element, motion } of settled) {
        motion.candidate.participant.layoutTransform(element, undefined)
      }
    })

    readLayoutStyleObservations(outputs, ({ element, motion }) =>
      motion.candidate.participant.layoutStyleObservation(
        element,
        motion.destination.box.width,
        motion.destination.box.height,
      ),
    )

    batchLayoutWrites(() => {
      for (const { element, motion, output } of outputs) {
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
      }
    })
  }

  #schedule() {
    if (this.#frame !== undefined || this.#motions.size === 0) {
      return
    }

    this.#frame = requestAnimationFrame((time) => {
      this.#frame = undefined

      try {
        const count = this.#motions.size
        this.#render(time)

        if (this.#motions.size !== count) {
          this.#refreshObservation()
        }

        this.#schedule()
      } catch (error) {
        this.#observationFailed(error)
      }
    })
  }

  #ownershipChanged(participant: LayoutParticipant) {
    const owned = [...this.#motions].filter(
      ([, motion]) => motion.candidate.participant === participant,
    )

    if (owned.length === 0) {
      return
    }

    const candidates = new Map(
      participant.layoutCandidates().map((candidate) => [candidate.element, candidate]),
    )

    const retired = owned.filter(([element, motion]) => {
      const candidate = candidates.get(element)
      const previous = motion.candidate.configuration
      const current = candidate?.configuration

      return (
        !candidate ||
        !enabled(candidate) ||
        current?.source.declaration !== previous?.source.declaration ||
        axes.some((axis) => previous?.axes[axis] && !current?.axes[axis])
      )
    })

    // Retire the renderer entries before touching CSS. A failed restoration
    // must not let a later frame reacquire any of the old outputs.
    for (const [element] of retired) {
      this.#forgetMotion(element)
    }

    releaseResources([() => this.#release(retired), () => this.#refreshObservation()])
  }

  #stopIfIdle() {
    if (this.#motions.size > 0) {
      return
    }

    this.#releasedFrames.clear()
    if (this.#frame !== undefined) {
      cancelAnimationFrame(this.#frame)
      this.#frame = undefined
    }
  }

  #refreshObservation() {
    this.#stopIfIdle()
    const elements = [...this.#motions.keys()]

    if (
      elements.length === this.#observed.size &&
      elements.every((element) => this.#observed.has(element))
    ) {
      return
    }

    this.#cleanup?.()
    this.#cleanup = undefined
    this.#observed = new Set(elements)

    if (elements.length === 0) {
      return
    }

    this.#cleanup = registerLayoutRead(
      elements[0].ownerDocument,
      (batch) => {
        const candidates = [...this.#motions.values()].map((motion) => motion.candidate)
        const snapshots = this.#readOwnedDestinations(
          this.#motions,
          candidates,
          this.read(candidates, batch),
          batch,
        )
        const projected = new Set(this.#motions.keys())
        const invalid = new Set<LayoutParticipant>()

        for (const [element, motion] of this.#motions) {
          const snapshot = snapshots.get(element)
          if (
            !snapshot ||
            !sameGeometry(
              snapshot.withoutTransforms(projected),
              motion.baseline.withoutTransforms(projected),
            )
          ) {
            invalid.add(motion.candidate.participant)
          } else {
            motion.insets = snapshot.insets
          }
        }

        const changed = [...this.#motions].filter(([, motion]) =>
          invalid.has(motion.candidate.participant),
        )

        return () => {
          for (const [element] of changed) {
            this.#forgetMotion(element)
          }

          this.#release(changed)

          // Reorder active parents first when the DOM moved. Verify the actual
          // renderer frame after the shared read restores generated output; a
          // valid natural destination can still have a changed pivot or inset.
          let orderChanged = false

          for (const [element, motion] of this.#motions) {
            const parent = parentMotion(element, this.#motions)?.candidate.element

            if (motion.frameParent === parent) {
              continue
            }

            motion.frameParent = parent
            orderChanged = true
          }

          if (orderChanged) {
            this.#motions = new Map(inAncestorOrder(this.#motions, ([element]) => element))
          }

          this.#queueFrameRepair(new Map(this.#motions), true)
          this.#refreshObservation()
        }
      },
      elements,
      {
        initial: false,
        prepare: () => {
          // Keep the displayed before-state owned until the Vue transaction commits.
          if (this.#captures.size) {
            return undefined
          }

          this.#release()
          return () => this.#render(performance.now())
        },
        onError: this.#observationFailed,
      },
    )
  }

  private settle(participants: Iterable<LayoutParticipant> = []) {
    const motions = [...this.#motions]
    this.#motions.clear()
    this.#stopIfIdle()
    this.#release(motions, participants)
  }

  #recover(error: unknown) {
    this.#captures.clear()
    const cleanup = this.#cleanup
    this.#cleanup = undefined
    this.#observed.clear()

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
    const cleanup = this.#cleanup
    this.#cleanup = undefined
    this.#captures.clear()
    this.#observed.clear()
    const participants = [...this.#participants]

    for (const participant of participants) {
      participant.onLayoutChange = undefined
    }

    this.#participants.clear()

    releaseResources([() => this.settle(participants), () => cleanup?.()])
  }
}
