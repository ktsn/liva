import { getOrAdd } from '../evaluation/map.ts'
import { definitionFacts } from '../model/targets.ts'
import type {
  EffectOwner,
  Feature,
  MotionHooks,
  PresentationContribution,
  PresentationInput,
} from './feature.ts'
import { writeOwnedStyle, type OwnedElement } from './style-ownership.ts'
import { isLayoutStyleProperty } from '../layout/style-properties.ts'
import { observeLayoutStyles, changeLayoutStyleSource } from '../layout/style-observation.ts'
import { releaseResources } from '../evaluation/resource-cleanup.ts'
import { materializeEffect } from './native-effect.ts'
import { layerPropertyKey } from '../model/presentation.ts'
import {
  ownsAnyComponent,
  prepareLayerChange,
  planLayerChange,
  planTrackObservations,
  planPresentation,
  planEffectCompletion,
  planTrack,
  trackTiming,
} from './presentation-planner.ts'
import type {
  TrackPlan,
  DeclarationAddresses,
  PresentationPlan,
  PresentationFacts,
  ReceiverAddresses,
  ReceiverPresentationChange,
  StyleWrite,
  TrackCandidate,
  TrackObservationRequest,
  TrackSnapshot,
} from './presentation-planner.ts'
import type {
  RuntimeDiagnostic,
  BindingFacts,
  ExecutionEnvironment,
  DisplayedRequest,
  DisplayedValue,
} from './execution-contracts.ts'
import {
  propertyReference,
  propertyAddresses,
  canonicalTracks,
  probeDestination,
} from '../motion/property-codec.ts'
import {
  composeEvaluatedLayers,
  type EvaluatedLayer,
  type LayerResolution,
} from '../composition/layers.ts'
import type { VariableValues } from '../evaluation/expression.ts'
import type { Definition } from '../model/definition.ts'
import { type ResolvedTrack } from '../composition/resolve.ts'
import { PropertyCompletions } from './property-completions.ts'
import { NativeEffects } from './native-effects.ts'
import { MotionHistory } from '../motion/motion-history.ts'

/** One physical receiver shared by every logical target alias in the current binding. */
export type Receiver = {
  readonly id: number
  readonly element: HTMLElement
}

export type ActiveTrack = TrackPlan & {
  readonly element: HTMLElement
  animation: Animation
  effectOwner?: EffectOwner
  readonly preview: boolean
}

/** Binding validity is retained until rebinding or an explicit definition refresh. */
type BindingStatus = 'unbound' | 'ready' | 'missing' | 'duplicate'

/** Release progress and the original reconnect operation for a retryable binding change. */
type BindingChange = { reconnect?: () => void }

/** Preparing previews suppress live restoration until the preview takes ownership. */
type PresentationMode = 'live' | 'preparing-preview' | 'preview'

/** Nonempty input group assembled while validating bind entries. */
type TargetElements = [HTMLElement, ...HTMLElement[]]

/** Accepted receiver order for one logical target; aliases can share Receiver records. */
type TargetReceivers = [Receiver, ...Receiver[]]

const emptyResolution = (): LayerResolution => ({
  composition: { layers: {}, states: {} },
  states: new Map(),
  transitions: new Map(),
  presentation: { name: '@layers', targets: [] },
})

/** Optional owner of a temporary presentation layered above retained live effects. */
export interface PresentationSession {
  readonly mode: PresentationMode
  end(): void
  reset(): void
  releaseSnapshots(): void
  retarget(effects: readonly ActiveTrack[]): void
}

/**
 * Owns browser receivers, source connections, styles and native effects. Construct
 * before Runtime, then attach its environment once before binding or capture.
 * dispose also supports failed assembly before attachment. Captured leave may
 * continue with retained browser resources after logical Runtime teardown.
 */
export class BrowserExecutor {
  layerResolution: LayerResolution = emptyResolution()

  readonly presented = new Map<string, LayerResolution>()

  #frozen?: { readonly definition: Definition; readonly values: VariableValues }
  environment?: ExecutionEnvironment

  get definition() {
    if (this.#frozen) {
      return this.#frozen.definition
    }

    /* v8 ignore if -- @preserve: Integration attaches before binding; detached execution installs frozen data before requesting definition or values. */
    if (!this.environment) {
      throw new Error('Presentation executor is not attached')
    }

    return this.environment.definition()
  }

  get values() {
    if (this.#frozen) {
      return this.#frozen.values
    }

    /* v8 ignore if -- @preserve: Integration attaches before binding; detached execution installs frozen data before requesting definition or values. */
    if (!this.environment) {
      throw new Error('Presentation executor is not attached')
    }

    return this.environment.values()
  }

  freezeEnvironment() {
    this.#frozen = { definition: this.definition, values: this.values }
  }

  attach(environment: ExecutionEnvironment) {
    this.environment = environment
    this.#completions = PropertyCompletions.forDefinition(environment.definition())
  }

  initialize(resolution: LayerResolution) {
    this.layerResolution = resolution
    this.#hooks.onInitialize?.()
  }

  get bindingFacts(): BindingFacts {
    return {
      suspended: this.suspended,
    }
  }

  nextReceiverId = 0
  readonly receivers = new Map<number, Receiver>()

  receiver(id: number): Receiver {
    // Requests/plans are synchronous and use IDs supplied for the current binding.
    return this.receivers.get(id)!
  }

  /** Replaces both binding indexes; the element lookup exists only during registration. */
  #replaceReceivers(targets: ReadonlyMap<string, TargetElements>) {
    const retained = this.#retainedBindings().map(({ receiver }) => receiver)
    const byElement = new Map(retained.map((receiver) => [receiver.element, receiver]))

    this.receivers.clear()

    for (const receiver of retained) {
      this.receivers.set(receiver.id, receiver)
    }

    this.targetReceivers.clear()

    const register = (element: HTMLElement): Receiver => {
      const previous = byElement.get(element)

      if (previous) {
        return previous
      }

      const receiver = { id: this.nextReceiverId++, element }
      byElement.set(element, receiver)
      this.receivers.set(receiver.id, receiver)

      return receiver
    }

    for (const [target, elements] of targets) {
      const [first, ...rest] = elements
      this.targetReceivers.set(target, [register(first), ...rest.map(register)])
    }
  }

  /** Retires strong registrations only after bindings, operations, and effects release them. */
  pruneReceivers() {
    const retained = new Set([
      ...[...this.targetReceivers.values()].flat().map((receiver) => receiver.id),
      ...this.#retainedBindings().map(({ receiver }) => receiver.id),
      ...this.active.map((entry) => entry.receiver),
    ])

    for (const [id, receiver] of this.receivers) {
      if (retained.has(id)) {
        continue
      }

      this.receivers.delete(id)

      // Preview restoration still owns its saved inline baseline until preview
      // teardown. Final disposal also retains failed restoration for an explicit
      // Executor retry; other live terminal failures have no later owner.
      if (this.presentationMode === 'live' && !this.disposed) {
        this.owned.delete(receiver.element)
        this.dirtyProperties.delete(receiver.element)
      }
    }
  }

  /** Materializes a final identifier-based plan; all timing/frame decisions are already pure. */
  #prepareEffect(plan: TrackPlan, receiver: Receiver, preview: boolean): ActiveTrack {
    const animation = materializeEffect(plan, receiver.element)

    return {
      ...plan,
      element: receiver.element,
      animation,
      effectOwner: preview
        ? undefined
        : this.#hooks.effectOwner?.(receiver.id, plan.track.property),
      preview,
    }
  }

  readonly targetReceivers = new Map<string, TargetReceivers>()
  readonly propertyMotion = new MotionHistory()
  #completions?: PropertyCompletions
  readonly #effects = new NativeEffects(this.propertyMotion)

  get active(): readonly ActiveTrack[] {
    return this.#effects.active
  }

  readonly dirtyProperties = new Map<HTMLElement, Set<string>>()
  private referenceFrame?: number

  private readonly owned = new Map<HTMLElement, OwnedElement>()
  #presentationSession?: PresentationSession

  get presentationMode(): PresentationMode {
    return this.#presentationSession?.mode ?? 'live'
  }

  installPresentationSession(session: PresentationSession) {
    this.#presentationSession = session
  }
  #bindingStatus: BindingStatus = 'unbound'
  #bindingChange?: BindingChange
  disposed = false
  readonly report: (diagnostic: RuntimeDiagnostic) => void

  #hooks: MotionHooks = {}
  #timingPlayback?: Feature['playback']

  get playback() {
    return this.#timingPlayback
  }

  constructor(report: (diagnostic: RuntimeDiagnostic) => void) {
    this.report = report
  }

  /** Installs assembled browser hooks before Runtime initialization acquires receivers. */
  installHooks(hooks: MotionHooks, playback?: Feature['playback']) {
    this.#hooks = hooks
    this.#timingPlayback = playback
  }

  /** Compiled built-ins own disjoint motion hook slots. */
  addLiveHooks(hooks: MotionHooks) {
    Object.assign(this.#hooks, hooks)
  }

  presentationContextChanged() {
    this.#hooks.onPresentationContextChanged?.()
  }

  releaseGeometry() {
    this.#hooks.releaseGeometry?.()
  }

  withStyleSources<T>(elements: readonly HTMLElement[], read: () => T): T {
    return observeLayoutStyles(elements, read)
  }

  #retainedBindings() {
    return this.#hooks.retainedBindings?.() ?? []
  }

  #hasRetainedPresentation() {
    return !!this.#hooks.hasRetainedPresentation?.()
  }

  #presentationContribution(input: PresentationInput): PresentationContribution | undefined {
    return this.#hooks.planPresentation?.(input)
  }

  /** Scoped contributions without accepting the resulting presentation. */
  presentationLayers(previous: LayerResolution, next: LayerResolution, values: VariableValues) {
    return this.#presentationContribution({ previous, next, values })?.layers ?? []
  }

  validateUpdate(previous: LayerResolution, next: LayerResolution, values: VariableValues) {
    this.#hooks.validateUpdate?.({ previous, next, values })
  }

  #cancelTransientEffects(reason: 'superseded' | 'owner-teardown') {
    this.#hooks.cancelTransientEffects?.(reason)
  }

  lifecycleOwns(element: HTMLElement, property: string): boolean {
    return !!this.#hooks.ownsStyle?.(element, property)
  }

  configureFeatures(definition: Definition, values: VariableValues) {
    this.#hooks.configure?.(definition, values)
  }

  releaseBindings(time?: number) {
    this.#hooks.releaseBindings?.(time)
  }

  preparePresentation(time: number) {
    this.#hooks.preparePresentation?.(time)
    this.flushMotionSamples(time)
  }

  endTransientPresentation() {
    this.#presentationSession?.end()
  }

  get suspended() {
    return this.#bindingStatus !== 'ready'
  }

  /** Whether the receiver indexes can still describe a partially completed rebind. */
  get bindingInterrupted() {
    return this.#bindingStatus === 'unbound' && this.#bindingChange !== undefined
  }

  /**
   * Single-receiver consumers use the last entry, matching Map construction from bind entries.
   * @yields Logical target names paired with their last accepted receiving element.
   */
  *representativeTargets() {
    for (const [name, receivers] of this.targetReceivers) {
      // bind creates each group with its first receiver, so every tuple is nonempty.
      yield [name, receivers[receivers.length - 1].element] as const
    }
  }

  #resolveBindingStatus(
    definition: Definition,
    targets: ReadonlyMap<string, unknown>,
    repeated: boolean,
  ): BindingStatus {
    if (this.#hooks.allowsIncompleteBindings?.(definition)) {
      return 'ready'
    }

    if (repeated) {
      return 'duplicate'
    }

    const optional = this.#hooks.optionalTargets?.(definition)
    const missing = definitionFacts(definition).required.some(
      (name) => !optional?.has(name) && !targets.has(name),
    )

    return missing ? 'missing' : 'ready'
  }

  /** Controller outputs are already accepted in presentation; retain their observation phase. */
  project(
    resolution: LayerResolution,
    receiver: number,
    presence: readonly EvaluatedLayer[],
  ): LayerResolution {
    if (!presence.length) {
      return resolution
    }

    const evaluated = [
      { id: '@application', targets: resolution.presentation.targets },
      ...presence,
    ]

    return {
      ...resolution,
      presentation: {
        ...resolution.presentation,
        targets: composeEvaluatedLayers(evaluated, receiver),
      },
    }
  }

  /**
   * One observation/planning/commit path serves attached layers and detached presence.
   * Each pure planner stage determines the following observation requests. Effects are
   * prepared together before publication; scopes never alter public composition.
   */
  present(
    previous: LayerResolution,
    next: LayerResolution,
    values: VariableValues,
    retargets: ReadonlySet<string> = new Set(),
  ) {
    const contribution = this.#presentationContribution({ previous, next, values })
    const overlays = contribution?.layers ?? []
    const facts = this.presentationFacts()
    const changes: ReceiverPresentationChange[] = []
    const accepted = new Map<string, LayerResolution>()
    const tracker = facts.suspended ? undefined : this.#completions
    const batch = tracker && {
      completions: tracker,
      instant: new Set<string>(),
      stationary: new Array<ActiveTrack>(),
    }

    for (const receiver of facts.receivers) {
      const key = layerPropertyKey(String(receiver.id), receiver.target)
      const restrict = (resolution: LayerResolution): LayerResolution => ({
        ...resolution,
        presentation: {
          ...resolution.presentation,
          targets: resolution.presentation.targets.filter(
            (target) => target.name === receiver.target,
          ),
        },
      })
      const from = this.presented.get(key) ?? restrict(previous)
      const to = restrict(this.project(next, receiver.id, overlays))
      const active = facts.active.filter(
        (entry) => entry.receiver === receiver.id && entry.track.target === receiver.target,
      )
      const preparation = prepareLayerChange({
        previous: from,
        next: to,
        values: this.values,
        active,
        retargets: tracker?.retargets(from, to, retargets) ?? retargets,
      })
      const displayed = new Map(
        this.observeDisplayed(
          preparation.templates.flatMap(({ implicitStart, property }) =>
            implicitStart ? [{ receiver: receiver.id, property }] : [],
          ),
        ).map(({ property, value }) => [property, value]),
      )
      const element = this.receiver(receiver.id).element
      const addresses: DeclarationAddresses =
        preparation.changed.size || preparation.templates.length
          ? to.presentation.targets.flatMap(({ properties }) =>
              properties.map(({ name }) => ({ name, addresses: propertyAddresses(element, name) })),
            )
          : []
      const scoped = { ...receiver, addresses }
      const { tracks, changed } = planLayerChange(preparation, scoped, displayed)

      for (const message of preparation.diagnostics) {
        this.report({ code: 'runtime.endpoint', message })
      }

      const timings = new Map(tracks.map((track) => [track, trackTiming(track, this.playback)]))
      const candidates = facts.suspended
        ? []
        : this.expandTracks(
            tracks
              .filter((track) => timings.get(track)!.durationMs !== 0)
              .map((source) => ({ receiver: receiver.id, source, declarations: addresses })),
          )
      const observations = planTrackObservations(candidates, active, true)

      for (const property of observations.changed) {
        changed.add(property)
      }

      // Requests already passed canonical ownership and retain their original source timing.
      const start = this.observeTracks(observations.requests).map((snapshot) =>
        planTrack(snapshot, timings.get(snapshot.source)!, 'both', this.playback)!,
      )

      if (batch) {
        for (const [track, timing] of timings) {
          if (timing.durationMs !== 0) {
            continue
          }

          // Zero-duration tracks skip native expansion, but the same cascade
          // applies. One winning component is enough for a shorthand request.
          if (ownsAnyComponent(addresses, track.property)) {
            batch.instant.add(
              layerPropertyKey(track.target, track.sourceProperty ?? track.property),
            )
          }
        }
      }

      changes.push({ receiver: scoped, resolution: to, changed, preparation, active, start })
      accepted.set(key, to)
    }

    const plan = planPresentation(next, facts, changes)

    this.applyPlan(plan, () => contribution?.accept?.(), {
      afterWrites: (prepared) => this.#selectPlayback(prepared, batch),
    })
    this.presented.clear()

    for (const [key, resolution] of accepted) {
      this.presented.set(key, resolution)
    }

    if (batch && this.environment) {
      const { completions, instant, stationary } = batch

      completions.accept(changes, plan.cancel, instant, this.environment)

      for (const entry of stationary) {
        completions.finish(entry, this.environment)
      }
    }
  }

  /** Resolve native references and coincident endpoints in the committed CSS context. */
  #selectPlayback(
    prepared: readonly ActiveTrack[],
    batch?: { completions: PropertyCompletions; stationary: ActiveTrack[] },
  ) {
    const moving: ActiveTrack[] = []

    // All inline destinations are present now, including instant updates on
    // other receivers. A concurrent effect can still change a percentage basis
    // at time zero, even when the final styles make both endpoints coincide.
    const candidates =
      batch &&
      new Set(prepared.filter((entry) => batch.completions.stationary(entry.element, entry)))
    // Either endpoint can be relative, including a displayed translate of 100%
    // moving to absolute pixels. Seek the prepared group before rechecking.
    const projectStart =
      prepared.length > 1 &&
      (candidates?.size || prepared.some((entry) => entry.reference !== undefined))

    if (projectStart) {
      for (const entry of prepared) {
        entry.animation.currentTime = 0
      }
    }

    if (batch && candidates && projectStart) {
      const checkContext = () => {
        for (const entry of candidates) {
          if (!batch.completions.stationary(entry.element, entry)) {
            candidates.delete(entry)
          }
        }
      }

      checkContext()

      // A size can return to its initial value after an excursion. Probe the
      // authored intermediate values directly, independently of offset, easing
      // and the generated samples of numeric springs.
      for (const { element, track } of prepared) {
        for (const frame of track.keyframes) {
          if (candidates.size && frame.offset > 0 && frame.offset < 1) {
            probeDestination(element, track.property, frame.value, checkContext)
          }
        }
      }
    }

    for (const entry of prepared) {
      if (batch && candidates?.has(entry)) {
        batch.stationary.push(entry)

        continue
      }

      // Native CSS resolves relative units at playback start regardless of
      // handlers. Numeric springs retain their sampling-time reference.
      if (entry.reference !== undefined && !entry.trajectory) {
        const reference = propertyReference(
          entry.element,
          entry.track.property,
          entry.track.keyframes.at(-1)!.value,
        )
        moving.push({ ...entry, reference })
      } else {
        moving.push(entry)
      }
    }

    if (batch) {
      this.#effects.replace(batch.stationary, [])
    }

    return moving
  }

  takeEffects(select: (entry: ActiveTrack) => boolean) {
    return this.#effects.take(select)
  }

  retireEffects(select: (entry: ActiveTrack) => boolean) {
    for (const entry of this.takeEffects(select)) {
      this.retainMotion(entry)
      entry.animation.cancel()
    }

    // Removed effects no longer deliver native completion callbacks. A partial
    // Presence takeover can leave other tracks of the same transition alive.
    this.environment?.reconcileTransitions()
  }

  /** Capture a running effect before cancellation; this preserves its displayed derivative. */
  retainMotion(entry: ActiveTrack) {
    const time = performance.now()
    const sample = this.withStyleSources(
      isLayoutStyleProperty(entry.track.property) ? [entry.element] : [],
      () => this.propertyMotion.read(entry.element, entry.track.property, time),
    )

    if (sample) {
      this.propertyMotion.endControl(entry.element, entry.track.property, sample.velocity, time)
    }
  }

  /** Metadata has no live style values; Runtime chooses which CSS observations follow. */
  presentationFacts(): PresentationFacts {
    const receivers = [...this.targetReceivers].flatMap(([target, bindings]) =>
      bindings.map((receiver) => ({ id: receiver.id, target })),
    )

    const retained = this.#retainedBindings()

    for (const { receiver, target } of retained) {
      if (!receivers.some((item) => item.id === receiver.id && item.target === target)) {
        receivers.push({ id: receiver.id, target })
      }
    }

    return {
      suspended: this.suspended,
      preserveLifecycle: this.#hasRetainedPresentation(),
      receivers,
      active: this.active,
    }
  }

  expandTracks(
    tracks: readonly {
      readonly receiver: number
      readonly source: ResolvedTrack
      readonly declarations?: ReceiverAddresses['addresses']
    }[],
  ): readonly TrackCandidate[] {
    return tracks.flatMap(({ receiver, source, declarations }) => {
      const element = this.receiver(receiver).element

      return canonicalTracks(element, source).map((track) => ({
        receiver,
        source,
        track,
        declarations: declarations ?? [
          { name: source.property, addresses: propertyAddresses(element, source.property) },
        ],
      }))
    })
  }

  observeDisplayed(requests: readonly DisplayedRequest[]): readonly DisplayedValue[] {
    const styles = new Map<number, CSSStyleDeclaration>()

    return this.withStyleSources(
      requests
        .filter((request) => isLayoutStyleProperty(request.property))
        .map((request) => this.receiver(request.receiver).element),
      () =>
        requests.map((request) => {
          const style = getOrAdd(styles, request.receiver, () =>
            getComputedStyle(this.receiver(request.receiver).element),
          )

          return { ...request, value: style.getPropertyValue(request.property) }
        }),
    )
  }

  observeTracks(requests: readonly TrackObservationRequest[]): readonly TrackSnapshot[] {
    return this.withStyleSources(
      requests
        .filter((request) => isLayoutStyleProperty(request.track.property))
        .map((request) => this.receiver(request.receiver).element),
      () =>
        requests.map((request) => {
          const element = this.receiver(request.receiver).element

          return {
            id: Symbol(),
            receiver: request.receiver,
            source: request.source,
            track: request.track,
            declarations: request.declarations,
            interrupted: request.interrupted,
            displayed: request.needs.displayed
              ? getComputedStyle(element).getPropertyValue(request.track.property)
              : undefined,
            motion: request.needs.motion
              ? this.propertyMotion.observeSpring(
                  element,
                  request.track.property,
                  request.track.keyframes.at(-1)!.value,
                )
              : undefined,
            reference: request.reference
              ? propertyReference(
                  element,
                  request.track.property,
                  request.track.keyframes.at(-1)!.value,
                )
              : undefined,
          }
        }),
    )
  }

  clearReferenceFrame() {
    if (this.referenceFrame !== undefined) {
      cancelAnimationFrame(this.referenceFrame)
    }

    this.referenceFrame = undefined
  }

  #refreshReferences = () => {
    this.clearReferenceFrame()
    const changed: ActiveTrack[] = []
    const retargets = new Set<string>()

    for (const entry of this.active) {
      if (
        entry.preview ||
        entry.reference === undefined ||
        entry.animation.playState === 'paused'
      ) {
        continue
      }

      const next = propertyReference(
        entry.element,
        entry.track.property,
        entry.track.keyframes.at(-1)!.value,
      )

      if (next !== entry.reference) {
        changed.push(entry)
        retargets.add(layerPropertyKey(entry.track.target, entry.sourceProperty))
      }
    }

    if (retargets.size > 0) {
      try {
        if (this.presentationMode === 'live') {
          this.present(this.layerResolution, this.layerResolution, this.values, retargets)
        } else {
          this.#presentationSession?.retarget(changed)
        }
      } catch (error) {
        this.report({ code: 'runtime.animation', message: String(error), error })

        const operations = new Set(
          changed.flatMap((entry) => (entry.effectOwner ? [entry.effectOwner] : [])),
        )

        for (const operation of operations) {
          operation.fail(error)
        }
      }
    }

    this.#scheduleReferences()
  }

  #scheduleReferences() {
    if (
      this.referenceFrame !== undefined ||
      !this.active.some((entry) => !entry.preview && entry.reference !== undefined)
    ) {
      return
    }

    this.referenceFrame = requestAnimationFrame(this.#refreshReferences)
  }

  cancel(cancelEnter = true, preserveControllerSnapshot = false) {
    this.#completions?.cancel()
    this.clearReferenceFrame()

    if (!preserveControllerSnapshot) {
      this.#presentationSession?.releaseSnapshots()
    }

    this.propertyMotion.reset()
    this.dirtyProperties.clear()

    if (cancelEnter) {
      this.#cancelTransientEffects('superseded')
    }

    const retained = this.#effects.cancel(cancelEnter)
    this.pruneReceivers()

    for (const entry of retained) {
      this.propertyMotion.register(
        entry.element,
        entry.track.property,
        entry.animation,
        entry.trajectory,
      )
    }

    this.#presentationSession?.reset()
    this.#scheduleReferences()

    // Release live scopes before preview tracks can reuse the same layer name.
    this.environment?.reconcileTransitions()
  }

  write(element: HTMLElement, property: string, value: string, priority = '') {
    const write = () => {
      if (isLayoutStyleProperty(property)) {
        changeLayoutStyleSource(element)
      }

      this.#hooks.beforeStyleWrite?.(element, property)

      writeOwnedStyle(this.owned, element, property, value, priority)

      const dirty = this.dirtyProperties.get(element) ?? new Set<string>()
      dirty.add(property)
      this.dirtyProperties.set(element, dirty)
    }

    const around = this.#hooks.aroundStyleWrite

    if (around) {
      around(element, property, write)
    } else {
      write()
    }
  }

  flushMotionSamples(time = performance.now()) {
    const pending = new Map(this.dirtyProperties)
    this.dirtyProperties.clear()

    this.withStyleSources(
      [...pending]
        .filter(([, properties]) => [...properties].some(isLayoutStyleProperty))
        .map(([element]) => element),
      () => {
        for (const [element, properties] of pending) {
          const protectedAddresses = new Set(
            this.active
              .filter((entry) => entry.element === element)
              .flatMap((entry) => [...propertyAddresses(element, entry.track.property)]),
          )

          for (const property of properties) {
            this.propertyMotion.record(element, property, time, protectedAddresses)
          }
        }
      },
    )
  }

  restore(preserveLifecycle = false, elements?: ReadonlySet<HTMLElement>) {
    const resume = this.#hooks.beforeStyleRestore?.(elements)

    const owned = [...this.owned].filter(([element]) => !elements || elements.has(element))
    const protectedValues = preserveLifecycle
      ? owned.flatMap(([element, { written }]) =>
          [...written.keys()]
            .filter((property) => this.lifecycleOwns(element, property))
            .map((property) => ({
              element,
              property,
              value: element.style.getPropertyValue(property),
              priority: element.style.getPropertyPriority(property),
            })),
        )
      : []

    for (const [element, entry] of owned) {
      const { written } = entry
      const dirty = this.dirtyProperties.get(element) ?? new Set<string>()

      for (const property of written.keys()) {
        dirty.add(property)
      }

      this.dirtyProperties.set(element, dirty)

      if ([...written.keys()].some(isLayoutStyleProperty)) {
        changeLayoutStyleSource(element)
      }

      element.style.cssText = entry.history.current().cssText
    }

    // Rebase retained ownership on the restored baseline. Retired declarations no
    // longer retain old originals when another session continues on the element.
    for (const [element, entry] of owned) {
      if (this.owned.get(element) === entry) {
        this.owned.delete(element)
      }
    }

    for (const { element, property, value, priority } of protectedValues) {
      this.write(element, property, value, priority)
    }

    resume?.()
  }

  #beginBindingChange() {
    return (this.#bindingChange ??= {})
  }

  #releaseBinding(change: BindingChange) {
    this.releaseGeometry()
    this.endTransientPresentation()
    this.environment?.invalidateBinding()

    this.releaseBindings()
    const reconnect = this.environment?.clearBindings()
    change.reconnect ??= reconnect
    this.propertyMotion.reset()
    this.dirtyProperties.clear()
    this.cancel(false)
    this.restore(this.#hasRetainedPresentation())

    this.#bindingStatus = 'unbound'
  }

  /** Invalidates an attached executor after a failed bind and leaves it eligible for retry. */
  interruptBinding() {
    this.#beginBindingChange()
    this.#bindingStatus = 'unbound'
    this.presentationContextChanged()
  }

  /** Checks whether a binding plan can keep the current live presentation. */
  hasCurrentBinding(entries: readonly (readonly [string, HTMLElement])[]) {
    return (
      !this.suspended &&
      !this.#bindingChange &&
      entries.length === [...this.targetReceivers.values()].flat().length &&
      entries.every(([key, value]) =>
        this.targetReceivers.get(key)?.some((receiver) => receiver.element === value),
      )
    )
  }

  bind(entries: readonly (readonly [string, HTMLElement])[]) {
    if (this.disposed) {
      return
    }

    const next = new Map<string, TargetElements>()

    for (const [name, element] of entries) {
      const elements = next.get(name)

      if (elements) {
        elements.push(element)
      } else {
        next.set(name, [element])
      }
    }

    const status = this.#resolveBindingStatus(this.definition, next, next.size !== entries.length)

    if (status === 'ready' && this.hasCurrentBinding(entries)) {
      return
    }

    const change = this.#beginBindingChange()

    try {
      this.#releaseBinding(change)

      // Installing receivers can partially acquire resources before an error.
      // A retry must release them even when the receiver identities match.
      this.#replaceReceivers(next)
      this.#bindingStatus = status
      this.presentationContextChanged()

      change.reconnect?.()

      if (this.suspended) {
        this.report({
          code: 'runtime.targets',
          message: status === 'duplicate' ? 'Duplicate target binding' : 'Missing target binding',
        })
      } else {
        this.environment?.reconcile()
      }

      this.#bindingChange = undefined
    } catch (error) {
      this.#bindingStatus = 'unbound'
      throw error
    }
  }

  applyWrites(writes: readonly StyleWrite[]) {
    for (const write of writes) {
      this.write(this.receiver(write.receiver).element, write.property, write.value)
    }
  }

  applyPlan(
    plan: PresentationPlan,
    accept?: () => void,
    effects?: {
      readonly afterWrites?: (prepared: readonly ActiveTrack[]) => ActiveTrack[]
      readonly reuseHandles?: (prepared: readonly ActiveTrack[]) => void
      readonly startTransient?: (prepared: readonly ActiveTrack[]) => void
    },
  ) {
    let prepared: ActiveTrack[] = []

    try {
      for (const track of plan.start) {
        prepared.push(
          this.#prepareEffect(
            track,
            this.receiver(track.receiver),
            effects?.startTransient !== undefined,
          ),
        )
      }
    } catch (error) {
      for (const entry of prepared) {
        entry.animation.cancel()
      }

      throw error
    }

    accept?.()

    const cancelled = new Set(plan.cancel)
    const replaced = this.takeEffects((entry) => cancelled.has(entry.id))

    if (plan.mode === 'live') {
      this.layerResolution = plan.resolution
      this.#hooks.onResolutionAccepted?.()

      if (!this.disposed) {
        this.environment?.acceptPresentation(plan.resolution)
      }
    }

    this.#hooks.beforeStyleCommit?.()

    this.#effects.replace(replaced, prepared)

    effects?.reuseHandles?.(prepared)

    if (plan.restore) {
      this.restore(plan.preserveLifecycle)
    }

    this.applyWrites(plan.writes)

    if (plan.mode === 'maintenance') {
      this.environment?.reconcileTransitions()

      return
    }

    prepared = effects?.afterWrites?.(prepared) ?? prepared
    this.#effects.publish(prepared)

    if (effects?.startTransient) {
      effects.startTransient(prepared)

      return
    }

    this.flushMotionSamples()

    this.#effects.start(
      prepared,
      (entry) => this.#finishEffect(entry),
      this.report,
      () => this.environment?.reconcileTransitions(),
    )
    this.#hooks.afterEffectsStarted?.(prepared)
    this.#scheduleReferences()
  }

  #finishEffect(entry: ActiveTrack) {
    if (
      entry.reference !== undefined &&
      propertyReference(
        entry.element,
        entry.track.property,
        entry.track.keyframes.at(-1)!.value,
      ) !== entry.reference
    ) {
      this.#refreshReferences()

      return
    }

    if (entry.effectOwner) {
      // An ordinary track replacing enter playback owes completion to both
      // the presence session and its own property request.
      entry.effectOwner.finish(entry.id)
    } else {
      const layers = this.presentationLayers(
        this.layerResolution,
        this.layerResolution,
        this.values,
      )
      const resolution = this.project(this.layerResolution, entry.receiver, layers)
      this.applyPlan(planEffectCompletion(resolution, this.presentationFacts().receivers, entry))
      this.propertyMotion.beginControl(entry.element, entry.track.property, performance.now())
    }

    if (this.environment) {
      this.#completions?.finish(entry, this.environment)
    }
  }

  dispose() {
    // Runtime disposal is terminal even if a browser cleanup fails. Invalidate
    // callbacks first; detached leave retains its accepted data and normal lifetime.
    this.#completions?.cancel()
    this.disposed = true

    releaseResources([
      () => this.releaseGeometry(),
      () => this.presentationContextChanged(),
      () => this.releaseBindings(),
      () => this.#presentationSession?.releaseSnapshots(),
      () => this.#cancelTransientEffects('owner-teardown'),
      () => this.#effects.dispose((entry) => this.retainMotion(entry)),
      () => {
        this.#presentationSession?.reset()
        // Final restoration must not replay a projection whose release failed.
        // Each inline owner is independent, so one CSSOM failure cannot skip the
        // remaining receivers. Failed entries stay retained for an Executor retry.
        releaseResources(
          [...this.owned.keys()].map(
            (element) => () => this.restore(this.#hasRetainedPresentation(), new Set([element])),
          ),
        )
      },
      () => this.#hooks.dispose?.(),
      () => {
        this.dirtyProperties.clear()
        this.#bindingChange = undefined
        this.targetReceivers.clear()
        this.pruneReceivers()
        // Detached execution retains accepted data, never Runtime callbacks.
        this.environment = undefined
      },
      () => {
        if (!this.#hasRetainedPresentation()) {
          releaseResources([() => this.clearReferenceFrame(), () => this.receivers.clear()])
        }
      },
    ])
  }
}
