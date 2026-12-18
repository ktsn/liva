import {
  controllerFallbacks,
  controllerTargets,
  observeReceiverDeclarations,
} from '../../execution/receiver-declarations.ts'
import { activeEvaluation, LetBindingGraph } from '../../evaluation/let-bindings.ts'
import { releaseResources } from '../../evaluation/resource-cleanup.ts'
import { getOrAdd } from '../../evaluation/map.ts'
import { layerPropertyKey, layerPropertyMatchesTarget } from '../../model/presentation.ts'
import { orderedResolution, presentationWrites } from '../../execution/presentation-planner.ts'
import type { ReceiverAddresses } from '../../execution/presentation-planner.ts'
import { propertyAddresses, canonicalTracks } from '../../motion/property-codec.ts'
import {
  changedLayerProperties,
  type EvaluatedLayer,
  type LayerResolution,
} from '../../composition/layers.ts'
import { type VariableValues } from '../../evaluation/expression.ts'
import type { Definition } from '../../model/definition.ts'
import { type ResolvedTrack } from '../../composition/resolve.ts'
import type { PresenceCapture } from '../../execution/presence-contracts.ts'
import {
  captureLifecycleTracks,
  evaluateLifecycleTrack,
  hasLifecycle,
} from '../../execution/lifecycle.ts'
import {
  createPresenceCapture,
  type LifecycleCaptureOptions,
  type PresenceParticipant,
  type PresenceOperation,
} from './presence-operation.ts'
import {
  presencePropertyKey as receiverPropertyKey,
  presenceDeclarationNames,
  planPresenceExclusions,
  resolvePresenceTrack,
  normalizePresenceLayers,
} from './presence-calculation.ts'
import type { BrowserExecutor, Receiver } from '../../execution/browser-executor.ts'
import type { EffectOwner, PresentationInput } from '../../execution/feature.ts'

// Presence redraws the accepted cascade. Directional instructions belong only
// to the Motion update that selected them, even if a local publishes later.
function presentPresence(host: PresenceHost, inputs: VariableValues) {
  const previous = host.layerResolution
  const next = previous.transitions.size ? { ...previous, transitions: new Map() } : previous

  host.present(previous, next, inputs)
}

/**
 * A capture can outlive its Motion. Evaluate against its original receivers and
 * connect sources only when playback takes ownership of the captured work.
 */
function playbackScope(
  host: PresenceHost,
  bindings: NonNullable<Definition['letBindings']>,
  targets: ReadonlyMap<string, HTMLElement>,
) {
  const graph = LetBindingGraph.playback(host.values, bindings)
  const evaluation = host.environment?.playbackEvaluation(graph, targets)
  type Snapshot = { inputs: VariableValues; values: VariableValues }
  let current: Snapshot | undefined
  let candidate: Snapshot | undefined

  function read(inputs: VariableValues) {
    const cached = candidate ?? current

    if (cached?.inputs === inputs) {
      return cached.values
    }

    const values = evaluation
      ? evaluation.evaluate(inputs, (snapshot) => snapshot)
      : graph.evaluate(inputs, undefined, (snapshot) => snapshot)
    const parent = activeEvaluation(inputs)

    // Properties share one candidate, but a later track or event may still reject it.
    if (parent?.defer) {
      candidate = { inputs, values }
      parent.defer(
        () => {
          current = candidate
          candidate = undefined
        },
        () => {
          candidate = undefined
        },
      )
    } else {
      current = { inputs, values }
    }

    return values
  }

  return {
    read,
    bind(operation: PresenceState) {
      // Source connection can change the first snapshot (e.g. an already focused target).
      current = undefined
      evaluation?.bind((notification) => {
        try {
          const inputs = host.values

          // A local source may publish independently of a Motion transaction.
          // Validate all of its tracks before accepting the source and cache.
          current = evaluation.evaluate(
            inputs,
            (values) => {
              candidate = { inputs, values }

              if (operation.playing && host.presentationMode === 'live') {
                presentPresence(host, inputs)
              }

              return candidate
            },
            notification,
          )
        } catch (error) {
          host.report({ code: 'runtime.expression', message: String(error), error })
        } finally {
          candidate = undefined
        }
      })
    },
    dispose: () => evaluation?.dispose(),
  }
}

/** Browser-owned capture data; opaque handles never expose these fields. */
export type CapturedPresenceWork = {
  readonly locals?: ReturnType<typeof playbackScope>
  readonly element: HTMLElement
  readonly track: ResolvedTrack
  readonly rebased: boolean
}

/** A scoped evaluated layer and its completion lifetime; native effects remain in active. */
export type PresenceState = {
  readonly id: number
  readonly phase: 'enter' | 'leave'
  readonly session: PresenceOperation
  readonly work: readonly (CapturedPresenceWork & { readonly receiver: Receiver })[]
  readonly interrupted: Set<string>
  playing: boolean
}

type PresenceHost = Pick<
  BrowserExecutor,
  | 'report'
  | 'representativeTargets'
  | 'withStyleSources'
  | 'definition'
  | 'values'
  | 'layerResolution'
  | 'disposed'
  | 'bindingInterrupted'
  | 'motion'
  | 'motionChanged'
  | 'receivers'
  | 'nextReceiverId'
  | 'environment'
  | 'write'
  | 'present'
  | 'active'
  | 'presentationMode'
  | 'takeEffects'
  | 'retireEffects'
  | 'restore'
  | 'presentationFacts'
  | 'receiver'
  | 'applyWrites'
  | 'project'
  | 'dirtyProperties'
  | 'presented'
  | 'pruneReceivers'
  | 'clearReferenceFrame'
  | 'targetReceivers'
>

export class PresenceExecution {
  readonly #host: PresenceHost

  constructor(host: PresenceHost) {
    this.#host = host
  }

  readonly #operations = new Map<PresenceOperation, PresenceState>()

  #nextLifecycleId = 0

  supports(definition: Definition) {
    return hasLifecycle(definition)
  }

  get hasOperations() {
    return this.#operations.size > 0
  }

  members() {
    return this.#operations.values()
  }

  plan({ previous, next, values }: PresentationInput) {
    const exclusions = this.enterExclusions(previous, next)

    return {
      layers: this.presenceLayers(next, values, exclusions),
      accept() {
        for (const { operation, excluded } of exclusions) {
          operation.interrupted.clear()

          for (const key of excluded) {
            operation.interrupted.add(key)
          }
        }
      },
    }
  }

  readonly #captures = new WeakMap<
    PresenceCapture,
    {
      readonly locals?: ReturnType<typeof playbackScope>
      readonly work: readonly CapturedPresenceWork[]
      readonly receivers: readonly { readonly target: string; readonly element: HTMLElement }[]
    }
  >()

  readonly #presenceParticipant: PresenceParticipant = {
    release: (captures) => this.#releasePresence(captures),
    initialize: (operation, phase, captures) =>
      this.#initializePresence(operation, phase, captures),
    play: (operation) => this.#playPresence(operation),
    end: (operation, _result, captures) => {
      try {
        // Cancellation or a sibling failure can precede initialization.
        releaseResources([
          ...captures.map((capture) => () => this.#captures.get(capture)!.locals?.dispose()),
          () => this.#endPresence(operation),
        ])
      } catch (error) {
        this.#host.report({ code: 'runtime.animation', message: String(error), error })

        throw error
      }
    },
  }

  /**
   * Captures this definition's accepted inputs and matching receivers behind an opaque
   * handle, including empty work. names selects logical targets; element selects one
   * repeated receiver (otherwise the last accepted receiver is used). properties
   * filters authored names after rendering the selected phase. Missing selections
   * produce an empty participant; expression failures throw without publishing a handle.
   * An interrupted capture rebases starts from displayed
   * CSS before the previous operation is cancelled. Capture itself does not write or
   * cancel effects. Detached leave remains usable after Runtime disposal.
   */
  capturePresence(
    phase: 'enter' | 'leave',
    names: readonly string[],
    options: LifecycleCaptureOptions = {},
  ): PresenceCapture {
    const elements = [...this.#host.representativeTargets()]
      .filter(([name]) => names.includes(name))
      .map(([, element]) => options.element ?? element)
    return this.#host.withStyleSources(elements, () =>
      this.#capturePresenceSource(phase, names, options),
    )
  }

  #capturePresenceSource(
    phase: 'enter' | 'leave',
    names: readonly string[],
    options: LifecycleCaptureOptions,
  ): PresenceCapture {
    const definition = this.#host.definition
    const targets = new Map(
      [...this.#host.representativeTargets()]
        .filter(([name]) => names.includes(name))
        .map(([name, element]) => [name, options.element ?? element]),
    )
    const styles = new Map<HTMLElement, CSSStyleDeclaration>()
    const read = (target: string, property: string) => {
      const element = targets.get(target)

      if (!element) {
        return undefined
      }

      const style = getOrAdd(styles, element, () =>
        element.isConnected ? getComputedStyle(element) : element.style,
      )

      return style.getPropertyValue(property)
    }
    const bindings = definition[phase]?.letBindings
    const locals =
      bindings &&
      playbackScope(
        this.#host,
        bindings,
        new Map([...this.#host.representativeTargets(), ...targets]),
      )
    let tracks: ResolvedTrack[]
    try {
      tracks = captureLifecycleTracks(
        phase,
        definition[phase],
        this.#host.layerResolution.presentation,
        locals?.read(this.#host.values) ?? this.#host.values,
        read,
      )
    } catch (error) {
      locals?.dispose()
      throw error
    }

    const work = tracks
      .filter((track) => !options.properties || options.properties.includes(track.property))
      .map((track): CapturedPresenceWork => ({
        // resolveLifecycleTracks only emits tracks whose receiver supplied a value.
        locals,
        element: targets.get(track.target)!,
        track: options.interrupted
          ? {
              ...track,
              keyframes: track.keyframes.map((frame, index) =>
                index === 0 ? { ...frame, value: read(track.target, track.property)! } : frame,
              ),
            }
          : track,
        rebased: options.interrupted === true,
      }))
    if (!work.length) {
      locals?.dispose()
    }

    const handle = createPresenceCapture(this.#presenceParticipant, phase)

    const elements = new Set(work.map((item) => item.element))

    this.#captures.set(handle, {
      locals: work.length ? locals : undefined,
      work,
      receivers: [...targets]
        .filter(([, element]) => elements.has(element))
        .map(([target, element]) => ({ target, element })),
    })

    return handle
  }

  /** Captures browser address facts; pure calculation decides which declarations take over. */
  enterExclusions(previous: LayerResolution, next: LayerResolution) {
    const operations = [...this.#operations.values()]
    const addresses = new Map<string, ReceiverAddresses['addresses']>()
    const exclusions = planPresenceExclusions(
      previous,
      next,
      operations.map((operation) => ({
        id: operation.id,
        phase: operation.phase,
        playing: operation.playing,
        interrupted: operation.interrupted,
        receivers:
          operation.phase === 'enter' && operation.playing
            ? operation.work.map(({ receiver, track: { target } }) => {
                const key = layerPropertyKey(String(receiver.id), target)
                const facts = getOrAdd(addresses, key, () =>
                  presenceDeclarationNames(previous, next, target).map((name) => ({
                    name,
                    addresses: propertyAddresses(receiver.element, name),
                  })),
                )

                return { id: receiver.id, target, addresses: facts }
              })
            : [],
      })),
    )

    return operations.map((operation) => ({ operation, excluded: exclusions.get(operation.id)! }))
  }

  /** Observes/canonicalizes browser values around DOM-free presence evaluation and normalization. */
  presenceLayers(
    resolution: LayerResolution,
    values: VariableValues | undefined,
    exclusions: readonly {
      readonly operation: PresenceState
      readonly excluded: ReadonlySet<string>
    }[],
    expand = true,
  ): EvaluatedLayer[] {
    return exclusions.flatMap(({ operation, excluded }) =>
      operation.work.flatMap((item, index) => {
        const { track } = item
        const binding = item.receiver
        const rendered = !values
          ? track
          : resolvePresenceTrack({
              receiver: binding.id,
              phase: operation.phase,
              track,
              rebased: item.rebased,
              definition: this.#host.definition,
              values: item.locals?.read(values) ?? values,
              presentation: resolution.presentation,
              addresses: propertyAddresses(binding.element, track.property),
              excluded,
            })

        if (!rendered) {
          return []
        }

        const components = expand ? canonicalTracks(binding.element, rendered) : [rendered]

        return normalizePresenceLayers({
          operation: operation.id,
          index,
          receiver: binding.id,
          source: rendered,
          components: components.map((component) => ({
            track: component,
            addresses: propertyAddresses(binding.element, component.property),
          })),
          excluded,
        })
      }),
    )
  }

  /** Determine controller overlap from captured track addresses only. Reading
   * candidate expressions must wait until directional ownership is final. */
  controllerFallbacks(next: LayerResolution) {
    if (!this.hasOperations) {
      return []
    }

    const targets = controllerTargets(next)

    if (!targets.size) {
      return []
    }

    const ordered = orderedResolution(next, this.#host.definition)
    const exclusions = this.enterExclusions(this.#host.layerResolution, ordered)
    const overlays = this.presenceLayers(ordered, undefined, exclusions)

    return controllerFallbacks(observeReceiverDeclarations(this.#host, ordered, targets, overlays))
  }

  validatePresence(previous: LayerResolution, next: LayerResolution, values: VariableValues) {
    this.presenceLayers(next, values, this.enterExclusions(previous, next), false)
  }

  /** Resolves only executor-owned captures; the boundary receives numeric membership and results. */
  #initializePresence(
    session: PresenceOperation,
    phase: 'enter' | 'leave',
    captures: readonly PresenceCapture[],
  ) {
    // The operation registry dispatches each capture only to its registered owner.
    // Every handle was stored in this WeakMap before publication and is never deleted.
    const work = captures.flatMap((capture) => this.#captures.get(capture)!.work)

    if (this.#host.disposed) {
      this.#host.motion.addEventListener('change', this.#host.motionChanged)
    }

    const boundWork = work.map((item) => {
      const { element } = item
      let receiver = [...this.#host.receivers.values()].find(
        (candidate) => candidate.element === element,
      )

      if (!receiver) {
        receiver = { id: this.#host.nextReceiverId++, element }
        this.#host.receivers.set(receiver.id, receiver)
      }

      return { ...item, receiver }
    })
    const operation: PresenceState = {
      id: this.#nextLifecycleId++,
      phase,
      session,
      work: boundWork,
      interrupted: new Set(),
      playing: false,
    }

    this.#operations.set(session, operation)

    // Multiple properties from one capture must share one subscription.
    for (const capture of captures) {
      this.#captures.get(capture)!.locals?.bind(operation)
    }

    if (!this.#host.disposed) {
      this.#host.environment?.refreshOwnership()
    }

    if (session.isFinished) {
      return
    }

    for (const item of work) {
      const { element, track } = item
      const rendered = evaluateLifecycleTrack(
        phase,
        this.#host.definition[phase],
        this.#host.layerResolution.presentation,
        item.locals?.read(this.#host.values) ?? this.#host.values,
        track,
        item.rebased,
      )

      this.#host.write(element, track.property, rendered.keyframes[0].value)
    }
  }

  #playPresence(session: PresenceOperation) {
    // PresenceOperation starts playback only after this participant initialized successfully.
    const operation = this.#operations.get(session)!

    operation.playing = true
    presentPresence(this.#host, this.#host.values)
  }

  effectOwnerFor(receiver: number, property: string): EffectOwner | undefined {
    return [...this.#operations.values()].findLast((operation) =>
      operation.work.some(
        (entry) =>
          entry.receiver.id === receiver &&
          (entry.track.property === property ||
            propertyAddresses(entry.element, entry.track.property).includes(property)),
      ),
    )?.session
  }

  #endPresence(session: PresenceOperation) {
    const operation = this.#operations.get(session)

    // A sibling can fail before this participant has begun initialization.
    if (!operation) {
      return
    }

    const effects = this.#host.active.filter((entry) => entry.effectOwner === session)

    try {
      this.#operations.delete(session)
      const previous = this.#host.layerResolution
      const elements = new Set(operation.work.map(({ element }) => element))

      if (!this.#host.disposed && this.#host.presentationMode === 'live') {
        this.#host.environment?.refreshOwnership()
      }

      this.#host.retireEffects((entry) => entry.effectOwner === session)

      if (this.#host.presentationMode !== 'live') {
        return
      }

      this.#host.restore(this.#operations.size > 0, elements)

      const facts = this.#host.presentationFacts()
      // An ending operation still owns its terminal styles. While a binding
      // change is incomplete, the ordinary receivers can describe an old binding.
      const changed = this.#host.bindingInterrupted
        ? []
        : [...changedLayerProperties(previous, this.#host.layerResolution)]
      const presence = this.presenceLayers(
        this.#host.layerResolution,
        this.#host.values,
        this.enterExclusions(this.#host.layerResolution, this.#host.layerResolution),
      )

      if (!this.#host.disposed) {
        for (const receiver of facts.receivers) {
          if (
            !elements.has(this.#host.receiver(receiver.id).element) &&
            !changed.some((key) => layerPropertyMatchesTarget(key, receiver.target))
          ) {
            continue
          }

          this.#host.applyWrites(
            presentationWrites(
              this.#host.project(this.#host.layerResolution, receiver.id, presence),
              [receiver],
            ),
          )
        }
      }

      // Restoration is a temporary ownership change, not a fresh input sample.
      // Keep the outgoing trajectory derivative available to immediate re-entry.
      for (const element of elements) {
        this.#host.dirtyProperties.delete(element)
      }
    } finally {
      this.#host.takeEffects((entry) => entry.effectOwner === session)

      for (const entry of effects) {
        entry.animation.cancel()
      }

      for (const { receiver, track } of operation.work) {
        this.#host.presented.delete(layerPropertyKey(String(receiver.id), track.target))
      }

      this.#host.pruneReceivers()

      if (this.#host.disposed && this.#operations.size === 0) {
        this.#host.clearReferenceFrame()
        this.#host.motion.removeEventListener('change', this.#host.motionChanged)
        this.#host.targetReceivers.clear()
        this.#host.receivers.clear()
      }
    }
  }

  /** Releases only captured canonical addresses across their selected logical aliases. */
  #releasePresence(captures: readonly PresenceCapture[]) {
    const selected = new Map<HTMLElement, Map<string, Set<string>>>()

    for (const capture of captures) {
      // The registry dispatches only this participant's stored captures.
      const data = this.#captures.get(capture)!

      const observed = new Map<HTMLElement, Set<string>>()

      for (const item of data.work) {
        const addresses = getOrAdd(observed, item.element, () => new Set())

        addresses.add(item.track.property)

        for (const address of propertyAddresses(item.element, item.track.property)) {
          addresses.add(address)
        }
      }

      for (const { target, element } of data.receivers) {
        const targets = getOrAdd(selected, element, () => new Map())

        const addresses = targets.get(target) ?? new Set<string>()

        // Captures retain receiver aliases only for elements represented in their work.
        for (const address of observed.get(element)!) {
          addresses.add(address)
        }

        targets.set(target, addresses)
      }
    }

    this.#host.retireEffects(
      (entry) =>
        selected.get(entry.element)?.get(entry.track.target)?.has(entry.track.property) === true,
    )
  }

  /** Detaches registrations before cancellation so queued completion cannot publish stale work. */
  cancelEnterSessions(reason: 'superseded' | 'owner-teardown') {
    const sessions = [...this.#operations.values()].filter((entry) => entry.phase === 'enter')

    for (const { session } of sessions) {
      session.cancel(reason)
      this.#operations.delete(session)
    }
  }

  lifecycleOwns(element: HTMLElement, property: string): boolean {
    return [...this.#operations.values()].some((operation) => {
      return operation.work.some((item) => {
        if (item.element !== element) {
          return false
        }

        const addresses = propertyAddresses(element, item.track.property)
        const receiver = item.receiver.id
        const active = addresses.filter(
          (address) =>
            !operation.interrupted.has(receiverPropertyKey(receiver, item.track.target, address)),
        )

        return (item.track.property === property && active.length > 0) || active.includes(property)
      })
    })
  }
}
