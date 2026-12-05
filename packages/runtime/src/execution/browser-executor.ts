import { getOrAdd } from '../evaluation/map.ts'
import { definitionFacts } from '../model/targets.ts'
import { editorRuntime } from './editor-runtime.ts'
import type { EffectOwner, Feature, MotionHooks, PresentationInput } from './feature.ts'
import { writeOwnedStyle, type OwnedElement } from './style-ownership.ts'
import { isLayoutStyleProperty } from '../layout/style-properties.ts'
import {
  observeLayoutStyles,
  trackLayoutStyleSource,
  changeLayoutStyleSource,
} from '../layout/style-observation.ts'
import { releaseResources } from '../evaluation/resource-cleanup.ts'
import { materializeEffect } from './native-effect.ts'
import { layerPropertyKey } from '../model/presentation.ts'
import {
  prepareLayerChange,
  ownsCanonicalProperty,
  trackObservationNeeds,
  planTrackObservations,
  planTrack,
  trackTiming,
  presentationWrites,
} from './presentation-planner.ts'
import type {
  TrackPlan,
  DeclarationAddresses,
  PresentationPlan,
  PresentationFacts,
  ReceiverAddresses,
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
import { propertyReference, propertyAddresses, canonicalTracks } from '../motion/property-codec.ts'
import {
  completeLayerTrack,
  composeEvaluatedLayers,
  type EvaluatedLayer,
  type LayerResolution,
} from '../composition/layers.ts'
import type { VariableValues } from '../evaluation/expression.ts'
import type { Definition } from '../model/definition.ts'
import { type ResolvedTrack } from '../composition/resolve.ts'
import { registerLayoutAnimation, trackLayoutAnimation } from '../layout/geometry-animations.ts'
import { MotionHistory } from '../motion/motion-history.ts'

let nextEffectId = 0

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

/** Preparing previews suppress live restoration; completed previews also survive reduced-motion changes. */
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
    if (this.#frozen) return this.#frozen.definition

    /* v8 ignore if -- @preserve: Integration attaches before binding; detached execution installs frozen data before requesting definition or values. */
    if (!this.environment) throw new Error('Presentation executor is not attached')

    return this.environment.definition()
  }

  get values() {
    if (this.#frozen) return this.#frozen.values

    /* v8 ignore if -- @preserve: Integration attaches before binding; detached execution installs frozen data before requesting definition or values. */
    if (!this.environment) throw new Error('Presentation executor is not attached')

    return this.environment.values()
  }

  freezeEnvironment() {
    this.#frozen = { definition: this.definition, values: this.values }
  }

  attach(environment: ExecutionEnvironment) {
    this.environment = environment
    this.motion = matchMedia('(prefers-reduced-motion: reduce)')
    this.attached = true
    this.motion.addEventListener('change', this.motionChanged)
  }

  initialize(resolution: LayerResolution) {
    this.layerResolution = resolution
    if (!editorRuntime) this.#liveHooks.onInitialize?.()
    else for (const hooks of this.#hooks) hooks.onInitialize?.()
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

    for (const receiver of retained) this.receivers.set(receiver.id, receiver)

    this.targetReceivers.clear()

    const register = (element: HTMLElement): Receiver => {
      const previous = byElement.get(element)

      if (previous) return previous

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
      if (retained.has(id)) continue

      this.receivers.delete(id)

      // Preview restoration still owns its saved inline baseline until preview
      // teardown. Final disposal also retains failed restoration for an explicit
      // Executor retry; other live terminal failures have no later owner.
      if ((!editorRuntime || this.presentationMode === 'live') && !this.disposed) {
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
      effectOwner:
        editorRuntime && preview ? undefined : this.#effectOwner(receiver.id, plan.track.property),
      ...(editorRuntime ? { preview } : { preview: false }),
    }
  }

  readonly targetReceivers = new Map<string, TargetReceivers>()
  active: ActiveTrack[] = []
  /** Failed final cancellations stay owned without remaining live execution entries. */
  readonly #disposalAnimations = new Set<Animation>()
  readonly propertyMotion = new MotionHistory()
  readonly dirtyProperties = new Map<HTMLElement, Set<string>>()
  private referenceFrame?: number

  private readonly owned = new Map<HTMLElement, OwnedElement>()
  presentationMode: PresentationMode = 'live'
  #bindingStatus: BindingStatus = 'unbound'
  disposed = false
  private attached = false
  motion!: MediaQueryList
  readonly report: (diagnostic: RuntimeDiagnostic) => void

  #hooks: readonly MotionHooks[] = []
  readonly #liveHooks: MotionHooks = {}
  #timingPlayback?: Feature['playback']

  get playback() {
    return this.#timingPlayback
  }

  constructor(report: (diagnostic: RuntimeDiagnostic) => void) {
    this.report = report
  }

  /** Installs assembled browser hooks before Runtime initialization acquires receivers. */
  installHooks(hooks: readonly MotionHooks[], playback?: Feature['playback']) {
    this.#hooks = hooks
    this.#timingPlayback = playback
  }

  /** Compiled built-ins own disjoint motion hook slots. */
  addLiveHooks(hooks: MotionHooks) {
    Object.assign(this.#liveHooks, hooks)
  }

  presentationContextChanged() {
    if (!editorRuntime) this.#liveHooks.onPresentationContextChanged?.()
    else releaseResources(this.#hooks.map((hook) => () => hook.onPresentationContextChanged?.()))
  }

  releaseGeometry() {
    if (!editorRuntime) this.#liveHooks.releaseGeometry?.()
    else releaseResources(this.#hooks.map((hooks) => () => hooks.releaseGeometry?.()))
  }

  withStyleSources<T>(elements: readonly HTMLElement[], read: () => T): T {
    return observeLayoutStyles(elements, read)
  }

  #retainedBindings() {
    if (!editorRuntime) return this.#liveHooks.retainedBindings?.() ?? []
    return this.#hooks.flatMap((hooks) => hooks.retainedBindings?.() ?? [])
  }

  #hasRetainedPresentation() {
    if (!editorRuntime) return !!this.#liveHooks.hasRetainedPresentation?.()
    return this.#hooks.some((hooks) => hooks.hasRetainedPresentation?.())
  }

  #allowsIncompleteBindings(definition: Definition) {
    if (!editorRuntime) return !!this.#liveHooks.allowsIncompleteBindings?.(definition)
    return this.#hooks.some((hooks) => hooks.allowsIncompleteBindings?.(definition))
  }

  #presentationContributions(input: PresentationInput) {
    if (!editorRuntime) {
      const contribution = this.#liveHooks.planPresentation?.(input)
      return contribution ? [contribution] : []
    }
    return this.#hooks.flatMap((hooks) => hooks.planPresentation?.(input) ?? [])
  }

  /** Scoped contributions without accepting the resulting presentation. */
  presentationLayers(previous: LayerResolution, next: LayerResolution, values: VariableValues) {
    return this.#presentationContributions({ previous, next, values }).flatMap(
      ({ layers }) => layers,
    )
  }

  validateUpdate(previous: LayerResolution, next: LayerResolution, values: VariableValues) {
    if (!editorRuntime) this.#liveHooks.validateUpdate?.({ previous, next, values })
    else for (const hooks of this.#hooks) hooks.validateUpdate?.({ previous, next, values })
  }

  #effectOwner(receiver: number, property: string) {
    if (!editorRuntime) return this.#liveHooks.effectOwner?.(receiver, property)

    for (const hooks of this.#hooks) {
      const owner = hooks.effectOwner?.(receiver, property)
      if (owner) return owner
    }

    return undefined
  }

  #cancelTransientEffects(reason: 'superseded' | 'owner-teardown') {
    if (!editorRuntime) this.#liveHooks.cancelTransientEffects?.(reason)
    else releaseResources(this.#hooks.map((hooks) => () => hooks.cancelTransientEffects?.(reason)))
  }

  lifecycleOwns(element: HTMLElement, property: string): boolean {
    if (!editorRuntime) return !!this.#liveHooks.ownsStyle?.(element, property)
    return this.#hooks.some((hooks) => hooks.ownsStyle?.(element, property))
  }

  configureFeatures(definition: Definition, values: VariableValues) {
    if (!editorRuntime) this.#liveHooks.configure?.(definition, values)
    else for (const hook of this.#hooks) hook.configure?.(definition, values)
  }

  releaseBindings(time?: number) {
    if (!editorRuntime) this.#liveHooks.releaseBindings?.(time)
    else releaseResources(this.#hooks.map((hook) => () => hook.releaseBindings?.(time)))
  }

  setPreviewMode(enabled: boolean) {
    if (editorRuntime) for (const hook of this.#hooks) hook.onPreviewChanged?.(enabled)
  }

  preparePresentation(time: number) {
    if (!editorRuntime) this.#liveHooks.preparePresentation?.(time)
    else for (const hook of this.#hooks) hook.preparePresentation?.(time)

    this.flushMotionSamples(time)
  }

  endTransientPresentation() {
    if (editorRuntime) for (const hook of this.#hooks) hook.endTransientPresentation?.()
  }

  get suspended() {
    return this.#bindingStatus !== 'ready'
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
    if (this.#allowsIncompleteBindings(definition)) return 'ready'
    if (repeated) return 'duplicate'

    const optional = !editorRuntime
      ? this.#liveHooks.optionalTargets?.(definition)
      : new Set(this.#hooks.flatMap((hook) => [...(hook.optionalTargets?.(definition) ?? [])]))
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
    if (!presence.length) return resolution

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
    const contributions = this.#presentationContributions({ previous, next, values })
    const overlays = contributions.flatMap(({ layers }) => layers)
    const facts = this.presentationFacts()
    const cancel = new Set<number>()
    const writes: StyleWrite[] = []
    const start: TrackPlan[] = []
    let restore = false
    const accepted = new Map<string, LayerResolution>()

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
        retargets,
      })
      const element = this.receiver(receiver.id).element
      const displayed = this.withStyleSources(
        preparation.templates.some(
          ({ implicitStart, property }) => implicitStart && isLayoutStyleProperty(property),
        )
          ? [element]
          : [],
        () => {
          const style = preparation.templates.some(({ implicitStart }) => implicitStart)
            ? getComputedStyle(element)
            : undefined
          return preparation.templates.map((template) =>
            completeLayerTrack(
              template,
              template.implicitStart ? style!.getPropertyValue(template.property) : '',
            ),
          )
        },
      )
      const changed = new Set(preparation.changed)
      const declarations: DeclarationAddresses =
        changed.size || displayed.length
          ? to.presentation.targets.flatMap(({ properties }) =>
              properties.map(({ name }) => ({ name, addresses: propertyAddresses(element, name) })),
            )
          : []
      for (const { name, addresses } of declarations) {
        if (preparation.changed.has(layerPropertyKey(receiver.target, name)))
          for (const address of addresses) changed.add(layerPropertyKey(receiver.target, address))
      }
      for (const message of preparation.diagnostics)
        this.report({ code: 'runtime.endpoint', message })

      const timings = displayed.map((source) => trackTiming(source, this.playback))
      const requests: TrackObservationRequest[] = []
      const requestedTimings: ReturnType<typeof trackTiming>[] = []
      if (!facts.suspended && !facts.reduced) {
        for (const [index, source] of displayed.entries()) {
          const timing = timings[index]
          if (timing.durationMs === 0) continue
          for (const track of canonicalTracks(element, source)) {
            if (!ownsCanonicalProperty(declarations, source.property, track.property)) continue
            changed.add(layerPropertyKey(track.target, track.property))
            const interrupted = active.some((effect) => effect.track.property === track.property)
            requests.push({
              receiver: receiver.id,
              source,
              track,
              declarations,
              interrupted,
              needs: trackObservationNeeds(track, interrupted, true),
              reference: true,
            })
            requestedTimings.push(timing)
          }
        }
      }
      for (const [index, snapshot] of this.observeTracks(requests).entries())
        start.push(planTrack(snapshot, requestedTimings[index], 'both', this.playback)!)

      const removed = preparation.removedProperties
      for (const effect of active) {
        const propertyKey = layerPropertyKey(receiver.target, effect.track.property)
        const authored = layerPropertyKey(receiver.target, effect.sourceProperty)
        if (
          !(
            removed.has(propertyKey) ||
            removed.has(authored) ||
            changed.has(propertyKey) ||
            changed.has(authored)
          )
        )
          continue
        const declaration = declarations.findLast(({ addresses }) =>
          addresses.includes(effect.track.property),
        )
        if (
          declaration &&
          !preparation.forced.has(propertyKey) &&
          preparation.unchanged.some(
            (row) =>
              row.property === declaration.name &&
              row.owner === effect.track.owner &&
              row.sourceProperty === effect.sourceProperty,
          )
        )
          continue
        cancel.add(effect.id)
      }
      if (!facts.suspended) {
        restore ||= removed.size > 0
        if (!restore) writes.push(...presentationWrites(to, [receiver], changed))
      }
      accepted.set(key, to)
    }

    this.applyPlan(
      {
        resolution: next,
        mode: 'live',
        cancel: [...cancel],
        restore,
        preserveLifecycle: facts.preserveLifecycle,
        // Restoration affects all receivers, so reapply every accepted scoped cascade.
        writes: restore
          ? facts.receivers.flatMap((receiver) =>
              presentationWrites(
                accepted.get(layerPropertyKey(String(receiver.id), receiver.target))!,
                [receiver],
              ),
            )
          : writes,
        start,
      },
      () => {
        for (const contribution of contributions) contribution.accept?.()
      },
    )
    this.presented.clear()

    for (const [key, resolution] of accepted) this.presented.set(key, resolution)
  }

  /** Detaches native handles from active ownership before any callback may observe them. */
  takeEffects(select: (entry: ActiveTrack) => boolean): ActiveTrack[] {
    const removed: ActiveTrack[] = []
    const retained = this.active.filter((entry) => {
      if (!select(entry)) return true
      removed.push(entry)
      return false
    })
    this.active = retained
    return removed
  }

  retireEffects(select: (entry: ActiveTrack) => boolean) {
    for (const entry of this.takeEffects(select)) {
      this.retainMotion(entry)
      entry.animation.cancel()
    }
  }

  /** Capture a running effect before cancellation; this preserves its displayed derivative. */
  retainMotion(entry: ActiveTrack) {
    const time = performance.now()
    const sample = this.withStyleSources(
      isLayoutStyleProperty(entry.track.property) ? [entry.element] : [],
      () => this.propertyMotion.read(entry.element, entry.track.property, time),
    )

    if (sample)
      this.propertyMotion.endControl(entry.element, entry.track.property, sample.velocity, time)
  }

  /** Metadata has no live style values; Runtime chooses which CSS observations follow. */
  presentationFacts(): PresentationFacts {
    const receivers = [...this.targetReceivers].flatMap(([target, bindings]) =>
      bindings.map((receiver) => ({ id: receiver.id, target })),
    )

    const retained = this.#retainedBindings()

    for (const { receiver, target } of retained) {
      if (!receivers.some((item) => item.id === receiver.id && item.target === target))
        receivers.push({ id: receiver.id, target })
    }

    return {
      mode: this.presentationMode,
      suspended: this.suspended,
      reduced: this.motion.matches,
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
            id: nextEffectId++,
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
                  request.source.property,
                  request.source.keyframes.at(-1)!.value,
                )
              : undefined,
          }
        }),
    )
  }

  clearReferenceFrame() {
    if (this.referenceFrame !== undefined) cancelAnimationFrame(this.referenceFrame)
    this.referenceFrame = undefined
  }

  #refreshReferences = () => {
    this.clearReferenceFrame()
    const changed: ActiveTrack[] = []
    const retargets = new Set<string>()

    for (const entry of this.active) {
      if (
        (editorRuntime && entry.preview) ||
        entry.reference === undefined ||
        entry.animation.playState === 'paused'
      )
        continue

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
        if (!editorRuntime || this.presentationMode === 'live') {
          this.present(this.layerResolution, this.layerResolution, this.values, retargets)
        } else {
          // Retained live effects keep observing their relative references. Rebuild
          // only those tracks: the frozen preview owns all of its styles and handles.
          const candidates = changed.map((entry) => ({
            receiver: entry.receiver,
            source: {
              ...entry.track,
              sourceProperty: entry.sourceProperty,
              sourceDestination: entry.sourceDestination,
            },
            track: entry.track,
            declarations: [],
          }))
          const observations = planTrackObservations(
            candidates,
            this.presentationFacts().active.filter((entry) => !entry.preview),
            true,
          )
          // These retained tracks already own their canonical address; empty
          // declarations cannot reject them in planTrack's ownership check.
          const start = this.observeTracks(observations.requests).map((snapshot) =>
            planTrack(
              snapshot,
              trackTiming(snapshot.source, this.playback),
              'both',
              this.playback,
            )!,
          )

          // Live plans register playback and completion membership without changing
          // presentationMode. No restoration or writes may touch the manual preview.
          this.applyPlan(
            {
              resolution: this.layerResolution,
              mode: 'live',
              cancel: changed.map((entry) => entry.id),
              restore: false,
              preserveLifecycle: true,
              writes: [],
              start,
            },
            undefined,
            // Each retained canonical track produces one observation/plan in order.
            new Map(start.map((plan, index) => [plan.id, changed[index].animation])),
          )
        }
      } catch (error) {
        this.report({ code: 'runtime.animation', message: String(error), error })

        const operations = new Set(
          changed.flatMap((entry) => (entry.effectOwner ? [entry.effectOwner] : [])),
        )

        for (const operation of operations) operation.fail(error)
      }
    }

    this.#scheduleReferences()
  }

  #scheduleReferences() {
    if (
      this.referenceFrame !== undefined ||
      !this.active.some(
        (entry) => (!editorRuntime || !entry.preview) && entry.reference !== undefined,
      )
    )
      return
    this.referenceFrame = requestAnimationFrame(this.#refreshReferences)
  }

  motionChanged = () => {
    this.presentationContextChanged()
    if (this.disposed) {
      if (this.motion.matches)
        this.present(
          this.layerResolution,
          this.layerResolution,
          this.values,
          new Set(
            this.active.map((entry) => layerPropertyKey(entry.track.target, entry.sourceProperty)),
          ),
        )

      return
    }

    this.environment?.motionChanged()
  }

  /** Shared resource reset for explicit teardown and planned motion-policy changes. */
  #clearMotionHistory(preserveControllerSnapshot = false) {
    this.clearReferenceFrame()

    if (editorRuntime && !preserveControllerSnapshot) {
      this.setPreviewMode(false)
    }

    this.propertyMotion.reset()
    this.dirtyProperties.clear()
  }

  cancel(cancelEnter = true, preserveControllerSnapshot = false) {
    this.#clearMotionHistory(preserveControllerSnapshot)

    if (cancelEnter) this.#cancelTransientEffects('superseded')

    const retained = this.active.filter(
      (entry) => entry.effectOwner && (!cancelEnter || entry.effectOwner.retainOnDispose),
    )

    for (const entry of this.active) {
      if (!retained.includes(entry)) entry.animation.cancel()
    }

    this.active = retained
    this.pruneReceivers()

    for (const entry of retained)
      this.propertyMotion.register(
        entry.element,
        entry.track.property,
        entry.animation,
        entry.trajectory,
      )

    if (editorRuntime) this.presentationMode = 'live'
    this.#scheduleReferences()
  }

  write(element: HTMLElement, property: string, value: string, priority = '') {
    const write = () => {
      if (isLayoutStyleProperty(property)) changeLayoutStyleSource(element)
      if (!editorRuntime) this.#liveHooks.beforeStyleWrite?.(element, property)
      else for (const hooks of this.#hooks) hooks.beforeStyleWrite?.(element, property)

      writeOwnedStyle(this.owned, element, property, value, priority)

      const dirty = this.dirtyProperties.get(element) ?? new Set<string>()
      dirty.add(property)
      this.dirtyProperties.set(element, dirty)
    }

    if (!editorRuntime) {
      const around = this.#liveHooks.aroundStyleWrite
      if (around) around(element, property, write)
      else write()
      return
    }

    let next = write
    for (const hooks of this.#hooks.toReversed()) {
      const around = hooks.aroundStyleWrite
      if (!around) continue

      const inner = next
      next = () => around(element, property, inner)
    }
    next()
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

          for (const property of properties)
            this.propertyMotion.record(element, property, time, protectedAddresses)
        }
      },
    )
  }

  restore(preserveLifecycle = false, elements?: ReadonlySet<HTMLElement>) {
    const restoreLive = !editorRuntime ? this.#liveHooks.beforeStyleRestore?.(elements) : undefined
    const restorations = editorRuntime
      ? this.#hooks.flatMap((hooks) => hooks.beforeStyleRestore?.(elements) ?? [])
      : undefined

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

      for (const property of written.keys()) dirty.add(property)

      this.dirtyProperties.set(element, dirty)
      if ([...written.keys()].some(isLayoutStyleProperty)) changeLayoutStyleSource(element)
      element.style.cssText = entry.history.current().cssText
    }

    // Rebase retained ownership on the restored baseline. Retired declarations no
    // longer retain old originals when another session continues on the element.
    for (const [element, entry] of owned)
      if (this.owned.get(element) === entry) this.owned.delete(element)

    for (const { element, property, value, priority } of protectedValues) {
      this.write(element, property, value, priority)
    }

    if (editorRuntime) releaseResources(restorations!.toReversed())
    else restoreLive?.()
  }

  bind(entries: readonly (readonly [string, HTMLElement])[]) {
    if (this.disposed) return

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
    const unchanged =
      status === 'ready' &&
      !this.suspended &&
      entries.length === [...this.targetReceivers.values()].flat().length &&
      entries.every(([key, value]) =>
        this.targetReceivers.get(key)?.some((receiver) => receiver.element === value),
      )

    if (unchanged) return

    this.releaseGeometry()
    this.endTransientPresentation()
    this.environment?.invalidateBinding()

    const previousInputs = JSON.stringify(this.values)

    this.releaseBindings()
    this.environment?.clearBindings()
    this.propertyMotion.reset()
    this.dirtyProperties.clear()
    this.cancel(false)
    this.restore(this.#hasRetainedPresentation())
    this.#replaceReceivers(next)

    this.#bindingStatus = status
    this.presentationContextChanged()

    this.environment?.rebound(previousInputs !== JSON.stringify(this.values))

    if (this.suspended) {
      this.report({
        code: 'runtime.targets',
        message: status === 'duplicate' ? 'Duplicate target binding' : 'Missing target binding',
      })
    } else {
      this.environment?.reconcile()
    }
  }

  applyWrites(writes: readonly StyleWrite[]) {
    for (const write of writes)
      this.write(this.receiver(write.receiver).element, write.property, write.value)
  }

  applyPlan(
    plan: PresentationPlan,
    accept?: () => void,
    /** Existing live handles preserve native composite order below a frozen preview. */
    retainedAnimations?: ReadonlyMap<number, Animation>,
  ) {
    const prepared: ActiveTrack[] = []

    try {
      for (const track of plan.start)
        prepared.push(
          this.#prepareEffect(
            track,
            this.receiver(track.receiver),
            editorRuntime && plan.mode === 'preview',
          ),
        )
    } catch (error) {
      for (const entry of prepared) entry.animation.cancel()

      throw error
    }

    accept?.()

    if (plan.resetMotion) {
      this.#clearMotionHistory()
      if (editorRuntime) this.presentationMode = 'live'
    }

    const cancelled = new Set(plan.cancel)
    const replaced = this.takeEffects((entry) => cancelled.has(entry.id))

    if (plan.mode === 'live') {
      this.layerResolution = plan.resolution
      if (!editorRuntime) this.#liveHooks.onResolutionAccepted?.()
      else for (const hooks of this.#hooks) hooks.onResolutionAccepted?.()

      if (!this.disposed) this.environment?.acceptPresentation(plan.resolution)
    }

    if (!editorRuntime) this.#liveHooks.beforeStyleCommit?.()
    else for (const hooks of this.#hooks) hooks.beforeStyleCommit?.()

    const groups = new Set(
      [...replaced, ...prepared].flatMap((entry) => (entry.effectOwner ? [entry.effectOwner] : [])),
    )

    for (const owner of groups) {
      owner.replaceEffects(
        replaced.filter((entry) => entry.effectOwner === owner).map(({ id }) => id),
        prepared.filter((entry) => entry.effectOwner === owner).map(({ id }) => id),
      )
    }

    for (const entry of replaced) entry.animation.cancel()

    if (editorRuntime)
      for (const entry of prepared) {
        const retained = retainedAnimations?.get(entry.id)

        if (!retained) continue

        // Animation creation order controls native compositing. Keep the retained
        // live handle below the existing paused preview, while replacing its effect
        // and completion ID through the same prepared plan as ordinary retargeting.
        const preparedAnimation = entry.animation

        retained.effect = preparedAnimation.effect
        retained.playbackRate = preparedAnimation.playbackRate
        preparedAnimation.cancel()
        entry.animation = retained
      }

    if (plan.restore) this.restore(plan.preserveLifecycle)

    this.applyWrites(plan.writes)

    if (plan.mode === 'maintenance') return

    if (editorRuntime && plan.mode === 'preview') {
      this.active.push(...prepared)
      this.presentationMode = 'preview'

      for (const entry of prepared) {
        entry.animation.pause()
        entry.animation.currentTime = 0

        // A paused preview remains an ordinary paint source for opted-in
        // descendants in other Motion roots. Its native clock changes on seek;
        // registering that clock avoids caching an inherited intermediate value.
        if (isLayoutStyleProperty(entry.track.property))
          trackLayoutStyleSource(entry.element, entry.animation)
      }

      return
    }

    this.active.push(...prepared)
    this.flushMotionSamples()

    for (const entry of prepared) {
      entry.animation.play()
      const untrack = editorRuntime
        ? trackLayoutAnimation(entry.element, entry.track.property, entry.animation)
        : registerLayoutAnimation(entry.element, entry.track.property, entry.animation)
      this.propertyMotion.register(
        entry.element,
        entry.track.property,
        entry.animation,
        entry.trajectory,
      )
      void entry.animation.finished
        .then(
          () => {
            untrack?.()
            if (!this.active.includes(entry)) return undefined

            if (
              entry.reference !== undefined &&
              propertyReference(
                entry.element,
                entry.track.property,
                entry.track.keyframes.at(-1)!.value,
              ) !== entry.reference
            ) {
              this.#refreshReferences()

              return undefined
            }

            if (entry.effectOwner) {
              entry.effectOwner.finish(entry.id)

              return undefined
            }

            const layers = this.presentationLayers(
              this.layerResolution,
              this.layerResolution,
              this.values,
            )
            const resolution = this.project(this.layerResolution, entry.receiver, layers)
            const receiver = entry.receiver
            this.applyPlan({
              resolution,
              mode: 'maintenance',
              cancel: [entry.id],
              restore: false,
              preserveLifecycle: false,
              writes: [
                { receiver, property: entry.sourceProperty, value: entry.sourceDestination },
                ...presentationWrites(
                  resolution,
                  this.presentationFacts().receivers.filter((fact) => fact.id === receiver),
                ),
              ],
              start: [],
            })
            this.propertyMotion.beginControl(entry.element, entry.track.property, performance.now())

            return undefined
          },
          (error) => {
            untrack?.()
            if (!this.active.includes(entry)) return undefined

            if (entry.effectOwner) {
              entry.effectOwner.fail(error)

              return undefined
            }

            this.active = this.active.filter((item) => item !== entry)
            this.report({ code: 'runtime.animation', message: String(error), error })

            return undefined
          },
        )
        // Reconciliation may already have removed the effect before a write fails.
        // Such failures must be reported independently of expected cancellation.
        .catch((error) => {
          if (entry.effectOwner && !entry.effectOwner.isFinished) entry.effectOwner.fail(error)
          else this.report({ code: 'runtime.animation', message: String(error), error })
        })
    }
    if (!editorRuntime) this.#liveHooks.afterEffectsStarted?.(prepared)
    else for (const hooks of this.#hooks) hooks.afterEffectsStarted?.(prepared)
    this.#scheduleReferences()
  }

  dispose() {
    // Runtime disposal is terminal even if a browser cleanup fails. Invalidate
    // callbacks first; detached leave retains its accepted data and normal lifetime.
    this.disposed = true

    releaseResources([
      () => this.releaseGeometry(),
      () => this.presentationContextChanged(),
      () => this.releaseBindings(),
      () => this.#cancelTransientEffects('owner-teardown'),
      () => {
        // Native cancellation may notify synchronously. Retire live entries before
        // attempting it, while retaining failed handles for a later Executor retry.
        const ending = this.takeEffects((entry) => !entry.effectOwner?.retainOnDispose)
        const pending = [...this.#disposalAnimations]
        for (const entry of ending) this.#disposalAnimations.add(entry.animation)

        const cancel = (animation: Animation) => () => {
          animation.cancel()
          this.#disposalAnimations.delete(animation)
        }

        releaseResources([
          ...ending.flatMap((entry) => [() => this.retainMotion(entry), cancel(entry.animation)]),
          ...pending.map(cancel),
        ])
      },
      () => {
        if (editorRuntime) this.presentationMode = 'live'
        // Final restoration must not replay a projection whose release failed.
        // Each inline owner is independent, so one CSSOM failure cannot skip the
        // remaining receivers. Failed entries stay retained for an Executor retry.
        releaseResources(
          [...this.owned.keys()].map(
            (element) => () => this.restore(this.#hasRetainedPresentation(), new Set([element])),
          ),
        )
      },
      ...(editorRuntime
        ? this.#hooks.map((hook) => () => hook.dispose?.())
        : [() => this.#liveHooks.dispose?.()]),
      () => {
        this.dirtyProperties.clear()
        this.targetReceivers.clear()
        this.pruneReceivers()
        // Detached execution retains accepted data, never Runtime callbacks.
        this.environment = undefined
      },
      () => {
        if (!this.#hasRetainedPresentation()) {
          releaseResources([
            () => this.clearReferenceFrame(),
            () => {
              if (this.attached) this.motion.removeEventListener('change', this.motionChanged)
            },
            () => this.receivers.clear(),
          ])
        }
      },
    ])
  }
}
