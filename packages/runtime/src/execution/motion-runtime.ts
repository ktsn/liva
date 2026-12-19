import { getOrAdd } from '../evaluation/map.ts'
import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import { releaseResources } from '../evaluation/resource-cleanup.ts'
import { resolveLayers, type LayerResolution, type TransitionScope } from '../composition/layers.ts'
import {
  parameterValues,
  LetBindingGraph,
  localProgram,
  targetValues,
  type EvaluationOwner,
} from '../evaluation/let-bindings.ts'
import { evaluate, type VariableValues } from '../evaluation/expression.ts'
import { standaloneEvaluation } from '../evaluation/interpreter.ts'
import { definitionEvaluation, type EvaluationMode } from '../evaluation/scope.ts'
import {
  deriveLayers,
  featureScope,
  resolveFeatures,
  presentationResolver,
  type MotionFeatures,
} from './motion-features.ts'
import type { LivePresentationInput, MotionEvaluation, MotionFeature } from './feature.ts'
import type { ReactiveNotification } from '../evaluation/events.ts'
import type { Definition } from '../model/definition.ts'
import {
  compositionSnapshot,
  type ExecutionPort,
  type RuntimeDiagnostic,
} from './execution-contracts.ts'

import { planReconciliation } from './presentation-planner.ts'

/** Compare enumerable observations once per pair, even when many bindings share a record. */
function sameSnapshot(before: VariableValues, after: VariableValues): boolean {
  const compared = new Map<object, Set<object>>()

  function equal(a: RuntimeValue, b: RuntimeValue): boolean {
    if (typeof a !== 'object' || typeof b !== 'object') {
      return a === b
    }

    const matches = getOrAdd(compared, a, () => new Set<object>())

    if (matches.has(b)) {
      return true
    }

    matches.add(b)
    const keys = Object.keys(a)

    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]))
    )
  }

  return equal(before, after)
}

const maxImmediateEvents = 100

/** All updates synchronously triggered by the same input share one event budget. */
interface EventChain {
  count: number
}

/**
 * Owns accepted inputs, event and state-machine history,
 * and update ordering. Browser work is delegated through logical execution requests.
 * Calls stay provisional through native preparation.
 * Condition edges can invalidate the binding before presentation. Occurrence
 * listeners see committed state and playback before queued changes are evaluated.
 */
export class ResolvedMotionRuntime {
  readonly definition: Definition
  onUpdate?: () => void
  onEvent?: (name: string) => void
  private values: VariableValues
  private readonly graph: LetBindingGraph
  readonly #evaluation?: MotionEvaluation
  #resolution: LayerResolution
  #transitions = new Map<string, TransitionScope>()
  readonly #events = new Map<string, boolean>()
  #bindingRevision = 0
  #stateEvaluationRevision = 0
  #pendingInputResolution?: LayerResolution
  #applying?: EventChain
  #pendingCalls?: { commit(): void; discard(): void }
  readonly #inputOwner: EvaluationOwner = {
    defer: (commit, discard) => {
      this.#pendingCalls = { commit, discard }
    },
  }
  #scheduled = false
  private disposed = false
  readonly #queue: {
    values: VariableValues
    notification?: ReactiveNotification
    chain?: EventChain
  }[] = []

  readonly #execution: ExecutionPort
  private readonly report: (diagnostic: RuntimeDiagnostic) => void

  readonly #derive: ReturnType<typeof deriveLayers>
  readonly #controllerFallbacks: MotionFeature['controllerFallbacks']
  readonly #resolveFeaturePresentation: (input: LivePresentationInput) => LayerResolution

  constructor(
    execution: ExecutionPort,
    definition: Definition,
    inputs: Readonly<Record<string, unknown>>,
    report: (diagnostic: RuntimeDiagnostic) => void,
    features: MotionFeatures = [],
    hooks: readonly MotionFeature[] = [],
    fallbackMode: EvaluationMode = 'generated',
  ) {
    const scope = featureScope(features)
    this.#derive = deriveLayers(features)
    this.#controllerFallbacks = hooks.find((hook) => hook.controllerFallbacks)?.controllerFallbacks
    this.#resolveFeaturePresentation = presentationResolver(
      hooks.flatMap((hook) => hook.resolvePresentation ?? []),
    )
    this.#execution = execution
    this.report = report

    const variables = parameterValues(definition.parameters ?? [], targetValues(definition), inputs)
    const mode = definitionEvaluation(definition) ?? fallbackMode
    const localSources = hooks.find((hook) => hook.localSources)?.localSources
    this.graph = new LetBindingGraph(definition.letBindings ?? [], scope, mode, localSources)
    const evaluation = hooks.find((hook) => typeof hook.createEvaluation === 'function')
    this.#evaluation = evaluation?.createEvaluation?.({ graph: this.graph, scope })

    try {
      let initial: LayerResolution | undefined
      this.values = this.#evaluateValues(variables, (values) => {
        initial = this.#resolveLayers(definition, values)

        for (const event of definition.events ?? []) {
          evaluate(event.when, values)
        }
      })
      this.definition = definition
      execution.configureFeatures(definition, this.values)
      this.#evaluateEvents(false)
      // Graph evaluation and validation complete synchronously before publication.
      this.#resolution = initial!
      execution.initialize(this.#resolution)
    } catch (error) {
      try {
        this.#evaluation?.dispose()
      } catch (cleanupError) {
        this.report({
          code: 'runtime.initialization-cleanup',
          message: String(cleanupError),
          error: cleanupError,
        })
      }

      throw error
    }
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get composition() {
    return compositionSnapshot(this.#resolution.composition)
  }

  get evaluation(): MotionEvaluation | undefined {
    return this.#evaluation
  }

  readonly environment = {
    notify: (notification: ReactiveNotification) => this.#applyValues(this.values, notification),
    playbackEvaluation: (graph: LetBindingGraph, targets: ReadonlyMap<string, HTMLElement>) =>
      this.#evaluation?.playback(graph, targets),
    definition: () => this.definition,
    values: () => this.values,
    invalidateBinding: () => this.#invalidateBinding(),
    clearBindings: () => this.#clearBindings(),
    acceptPresentation: (resolution: LayerResolution) => {
      if (this.#pendingInputResolution === resolution) {
        this.#acceptCalls()
        this.#pendingInputResolution = undefined
        this.#stateEvaluationRevision++
      }

      this.#resolution = resolution
    },
    reconcileTransitions: () => this.#reconcileTransitions(),
    reconcile: () => this.#reconcilePresentation(),
    refreshOwnership: () => this.#refreshOwnership(),
  }

  #invalidateBinding() {
    this.#transitions.clear()
    this.#bindingRevision++
    this.#queue.length = 0
  }

  #resolveLayers(...args: Parameters<typeof resolveLayers>) {
    const [definition, values, previous, advance, event] = args

    return resolveLayers(definition, values, previous, advance, event, this.#derive)
  }

  #resolvePresentation(resolution: LayerResolution, time: number) {
    return this.#resolveFeaturePresentation({
      definition: this.definition,
      resolution,
      values: this.values,
      time,
    })
  }

  #evaluateValues(
    variables: VariableValues,
    afterEvaluate: (values: VariableValues) => void,
    notification?: ReactiveNotification,
    owner?: EvaluationOwner,
  ): VariableValues {
    const validate = (values: VariableValues) => {
      afterEvaluate(values)

      return values
    }

    return this.#evaluation
      ? this.#evaluation.evaluate(variables, validate, notification, owner)
      : this.graph.evaluate(variables, undefined, validate)
  }

  #acceptCalls() {
    const pending = this.#pendingCalls
    this.#pendingCalls = undefined
    pending?.commit()
  }

  #clearBindings() {
    // A condition listener may replace or dispose the binding before presentation.
    // Complete the in-flight input before the detached graph is sampled again.
    this.#acceptCalls()
    const stateRevision = this.#stateEvaluationRevision

    // Input spreads omit non-enumerable locals. Include only scopes that
    // still own bindings, excluding the exit and event snapshots kept for tracks.
    const snapshot = () => {
      const inputs = { ...this.values }

      // resolveLayers retains its selected scopes on the live resolution.
      for (const { layer, state } of this.#resolution.selection!) {
        for (const { name } of [...(layer.letBindings ?? []), ...(state?.letBindings ?? [])]) {
          inputs[name] = this.values[name]
        }
      }

      return inputs
    }

    const previousInputs = structuredClone(snapshot())

    this.#evaluation?.unbind()

    try {
      this.values = this.#evaluateValues(this.values, (values) => {
        this.#resolveLayers(this.definition, values, this.#resolution.states, false)
      })
    } catch (error) {
      this.report({ code: 'runtime.expression', message: String(error), error })
    }

    const changed = !sameSnapshot(previousInputs, snapshot())

    // Presence can refresh the cascade while rebinding is pending. Only an
    // accepted state evaluation consumes the pending transition.
    return () => this.#rebound(changed && this.#stateEvaluationRevision === stateRevision)
  }

  #rebound(advance: boolean) {
    if (advance) {
      this.#resampleLayers(true)
      this.#stateEvaluationRevision++
    } else {
      this.#resolution = this.#resolveLayers(
        this.definition,
        this.values,
        this.#resolution.states,
        false,
      )
    }

    this.#execution.initialize(this.#resolution)

    if (!this.#execution.bindingFacts.suspended) {
      this.#connectBindings()
    }
  }

  // Scope entry and exit must be part of the same transaction as the
  // motion-level calls, even when receiver changes trigger the evaluation.
  #resampleLayers(advance: boolean) {
    let resolution: LayerResolution | undefined
    this.values = this.#evaluateValues(this.values, (values) => {
      resolution = this.#resolveLayers(this.definition, values, this.#resolution.states, advance)
    })
    this.#resolution = resolution!
  }

  #connectBindings() {
    if (!this.#evaluation) {
      this.#resolution = this.#resolvePresentation(this.#resolution, performance.now())
      this.#execution.initialize(this.#resolution)

      return
    }

    this.#evaluation.bind((notification) => this.#applyValues(this.values, notification))
    this.#resampleLayers(false)
    this.#evaluateEvents(false)
    this.#resolution = this.#resolvePresentation(this.#resolution, performance.now())
    this.#execution.initialize(this.#resolution)
  }

  updateParameters(inputs: Readonly<Record<string, unknown>>) {
    if (this.disposed) {
      return
    }

    try {
      this.#applyValues(parameterValues(this.definition.parameters ?? [], this.values, inputs))
    } catch (error) {
      this.report({ code: 'runtime.parameter', message: String(error), error })
    }
  }

  #evaluateEvents(emit = true) {
    const pending: string[] = []

    for (const event of this.definition.events ?? []) {
      const next = evaluate(event.when, this.values) === true

      if (emit && next && this.#events.get(event.name) === false) {
        pending.push(event.name)
      }

      this.#events.set(event.name, next)
    }

    for (const name of pending) {
      this.onEvent?.(name)
    }
  }

  #applyValues(values: VariableValues, notification?: ReactiveNotification) {
    if (this.disposed) {
      return
    }

    if (this.#applying || this.#scheduled) {
      this.#queue.push({ values, notification, chain: this.#applying })

      return
    }

    this.#runUpdate(values, notification)
  }

  #runUpdate(
    values: VariableValues,
    notification?: ReactiveNotification,
    chain: EventChain = { count: 0 },
  ) {
    this.#applying = chain
    const release = this.#evaluation?.deferDisposal()

    try {
      if (notification?.isCurrent && !notification.isCurrent()) {
        return
      }

      if (notification?.event !== undefined && ++chain.count > maxImmediateEvents) {
        if (chain.count === maxImmediateEvents + 1) {
          this.report({
            code: 'runtime.event-limit',
            message: `Stopped a chain of more than ${maxImmediateEvents} immediate events`,
          })
        }

        return
      }

      this.#applyTransaction(values, notification)
    } finally {
      this.#applying = undefined

      if (this.#queue.length > 0 && !this.#scheduled) {
        this.#scheduled = true

        queueMicrotask(() => {
          this.#scheduled = false
          const next = this.#queue.shift()

          if (next) {
            this.#runUpdate(
              next.notification ? this.values : next.values,
              next.notification,
              next.chain,
            )
          }
        })
      }

      release?.()
    }
  }

  #reconcileTransitions() {
    if (!this.#transitions.size) {
      return
    }

    const { active } = this.#execution.presentationFacts()

    for (const [layer, scope] of this.#transitions) {
      if (active.some(({ track }) => track.directionalOwner === layer)) {
        continue
      }

      this.#transitions.delete(layer)

      // Only declarations with evaluated local bindings are retained.
      this.#evaluation?.release(
        localProgram(this.values, scope.declaration.transition.letBindings!).calls,
      )
    }
  }

  #applyTransaction(values: VariableValues, notification?: ReactiveNotification) {
    const previous = this.values
    const bindingRevision = this.#bindingRevision
    let outgoing: readonly string[] | undefined

    try {
      this.#execution.endTransientPresentation()

      let resolution: LayerResolution | undefined
      const transitions = new Map(this.#transitions)
      values = this.#evaluateValues(
        values,
        (snapshot) => {
          resolution = resolveLayers(
            this.definition,
            snapshot,
            this.#resolution.states,
            true,
            notification?.event,
            this.#derive,
            transitions,
            this.#controllerFallbacks,
          )

          this.#execution.validateUpdate(this.#resolution, resolution, snapshot, this.definition)

          for (const event of this.definition.events ?? []) {
            evaluate(event.when, snapshot)
          }
        },
        notification,
        this.#inputOwner,
      )
      this.values = values
      this.#evaluateEvents()

      if (this.disposed || bindingRevision !== this.#bindingRevision) {
        return
      }

      const time = notification?.time ?? performance.now()
      this.#execution.preparePresentation(time)
      // Validation resolves presentation synchronously before accepting reactive calls.
      const next = this.#resolvePresentation(resolution!, time)
      this.#applyPresentation(this.#resolution, next)
      this.#transitions = transitions
      this.#reconcileTransitions()
      outgoing = next.outgoing
    } catch (error) {
      this.values = previous
      const calls = this.#pendingCalls
      this.#pendingCalls = undefined
      try {
        if (calls) {
          calls.discard()

          // Terminal writes are observed before planning a handoff. Restore the
          // accepted owners and their input when preparation rejects that plan.
          const time = performance.now()
          this.#resolvePresentation(this.#resolution, time)
          this.#execution.preparePresentation(time)
        }
      } finally {
        this.report({ code: 'runtime.expression', message: String(error), error })
      }

      return
    }

    // Listener failures cannot roll back a completed presentation. Rebinding or
    // disposal from a listener invalidates all remaining messages in this batch.
    for (const name of outgoing ?? []) {
      if (this.disposed || bindingRevision !== this.#bindingRevision) {
        return
      }

      this.onEvent?.(name)
    }

    this.onUpdate?.()
  }

  #applyPresentation(previous: LayerResolution, next: LayerResolution) {
    // The executor can fail before accepting this plan. Only its acceptance
    // callback records that the input's state evaluation took effect.
    this.#pendingInputResolution = next

    try {
      this.#execution.present(previous, next, this.values)
    } finally {
      this.#pendingInputResolution = undefined
    }
  }

  /** Presence ownership changes can reacquire a controller without waiting for another input. */
  #refreshOwnership() {
    const time = performance.now()

    this.#execution.preparePresentation(time)

    const resolution = this.#resolveLayers(
      this.definition,
      this.values,
      this.#resolution.states,
      false,
    )
    this.#resolution = this.#resolvePresentation(resolution, time)
    // Reacquisition uses accepted call capabilities and their committed input baseline.
    // Sampling the graph here could consume a pending source notification before its
    // candidate validation and event callbacks in applyTransaction.
    this.#execution.initialize(this.#resolution)
  }

  #reconcilePresentation() {
    const facts = this.#execution.presentationFacts()
    this.#execution.applyPlan(planReconciliation(this.#resolution, facts.receivers))
  }

  /**
   * Freezes accepted data for retained leave, disconnects calls and releases live
   * browser resources in order. Teardown attempts every independent owner, clears
   * callbacks/history even on failure, and throws cleanup errors to the caller.
   * Further disposal/parameter updates are inert.
   */
  dispose() {
    if (this.disposed) {
      return
    }

    this.disposed = true
    this.#transitions.clear()
    this.#queue.length = 0

    try {
      // Keep normal phase order while allowing independent teardown to finish
      // after a disposer fails. Freeze detached leave before disconnecting inputs.
      releaseResources([
        () => this.#execution.freezeEnvironment(),
        () => this.#execution.releaseBindings(),
        () => this.#clearBindings(),
        () => this.#evaluation?.dispose(),
        () => this.#execution.dispose(),
      ])
    } finally {
      this.#events.clear()
      this.onEvent = undefined
      this.onUpdate = undefined
    }
  }
}

/** Dynamic integrations may supply independent features with their own dependencies. */
export class MotionRuntime extends ResolvedMotionRuntime {
  constructor(
    execution: ExecutionPort,
    definition: Definition,
    inputs: Readonly<Record<string, unknown>>,
    report: (diagnostic: RuntimeDiagnostic) => void,
    features: MotionFeatures = [],
    hooks: readonly MotionFeature[] = [],
  ) {
    super(
      execution,
      definition,
      inputs,
      report,
      resolveFeatures(features),
      hooks,
      standaloneEvaluation,
    )
  }
}
