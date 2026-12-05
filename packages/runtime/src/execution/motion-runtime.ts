import { editorRuntime } from './editor-runtime.ts'
import { releaseResources } from '../evaluation/resource-cleanup.ts'
import { resolveLayers, type LayerResolution } from '../composition/layers.ts'
import { parameterValues, LetBindingGraph, targetValues } from '../evaluation/let-bindings.ts'
import { evaluate, type VariableValues } from '../evaluation/expression.ts'
import {
  deriveLayers,
  featureScope,
  resolveFeatures,
  presentationResolver,
  type MotionFeatures,
} from './motion-features.ts'
import type {
  FeatureScope,
  LivePresentationInput,
  MotionEvaluation,
  MotionFeature,
} from './feature.ts'
import type { ReactiveNotification } from '../evaluation/events.ts'
import { prepareExternalDefinition, type Definition } from '../model/definition.ts'
import {
  compositionSnapshot,
  type ExecutionPort,
  type RuntimeDiagnostic,
} from './execution-contracts.ts'

import {
  planReconciliation,
  planMotionChange,
  type PresentationFacts,
  type PresentationPlan,
} from './presentation-planner.ts'

/**
 * Owns accepted inputs, event and state-machine history,
 * and update ordering. Browser work is delegated through logical execution requests.
 * Candidate evaluation commits calls before events; event callbacks still observe
 * the previous composition, and may invalidate the binding before presentation.
 */
export class ResolvedMotionRuntime {
  readonly definition: Definition
  onUpdate?: () => void
  onEvent?: (name: string) => void
  private values: VariableValues
  private readonly graph: LetBindingGraph
  readonly #evaluation?: MotionEvaluation
  #resolution: LayerResolution
  readonly #events = new Map<string, boolean>()
  #revision = 0
  #applying = false
  #scheduled = false
  private disposed = false
  readonly #queue: { values: VariableValues; notification?: ReactiveNotification }[] = []

  readonly #execution: ExecutionPort
  private readonly report: (diagnostic: RuntimeDiagnostic) => void

  readonly #features: MotionFeatures
  readonly #scope: FeatureScope
  readonly #derive: ReturnType<typeof deriveLayers>
  readonly #resolveFeaturePresentation: (input: LivePresentationInput) => LayerResolution

  constructor(
    execution: ExecutionPort,
    definition: Definition,
    inputs: Readonly<Record<string, unknown>>,
    report: (diagnostic: RuntimeDiagnostic) => void,
    features: MotionFeatures = [],
    hooks: readonly MotionFeature[] = [],
  ) {
    this.#features = features
    this.#scope = featureScope(this.#features)
    this.#derive = deriveLayers(this.#features)
    this.#resolveFeaturePresentation = presentationResolver(
      hooks.flatMap((hook) => hook.resolvePresentation ?? []),
    )
    this.#execution = execution
    this.report = report

    const variables = parameterValues(definition.parameters ?? [], targetValues(definition), inputs)
    this.graph = this.#createGraph(definition)
    const evaluation = hooks.find((hook) => typeof hook.createEvaluation === 'function')
    this.#evaluation = evaluation?.createEvaluation?.({ graph: this.graph, scope: this.#scope })

    try {
      this.values = this.#evaluateValues(variables, (values) => {
        this.#resolveLayers(definition, values)

        for (const event of definition.events ?? []) evaluate(event.when, values)
      })
      this.definition = definition
      execution.configureFeatures(definition, this.values)
      this.#evaluateEvents(false)
      this.#resolution = this.#resolveLayers(definition, this.values)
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

  /**
   * Persistent settings for a fresh geometry transaction, without advancing state/events.
   * Excludes past directional overrides; an input/state update's transient selection is
   * supplied separately through ExecutionPort.present's next.layout configuration.
   */
  get layout() {
    if (!editorRuntime) return []

    const snapshot = {
      definition: this.definition,
      values: this.values,
      composition: this.#resolution.composition,
      presentation: this.#resolution.presentation,
    }

    return this.#features.flatMap((feature) => feature.derivePersistent?.(snapshot).layout ?? [])
  }

  readonly environment = {
    definition: () => this.definition,
    values: () => this.values,
    invalidateBinding: () => this.#invalidateBinding(),
    clearBindings: () => this.#clearBindings(),
    rebound: (advance: boolean) => this.#rebound(advance),
    acceptPresentation: (resolution: LayerResolution) => {
      this.#resolution = resolution
    },
    reconcile: () => this.#reconcilePresentation(),
    motionChanged: () => this.#applyObservedPlan(planMotionChange),
    refreshOwnership: () => this.#refreshOwnership(),
  }

  #invalidateBinding() {
    this.#revision++
    this.#queue.length = 0
  }

  #createGraph(definition: Definition, features = this.#features, scope = this.#scope) {
    const resolver = editorRuntime
      ? features.find((feature) => feature.bindingAddresses)?.bindingAddresses
      : undefined

    return new LetBindingGraph(
      definition.letBindings ?? [],
      resolver && ((nodes) => resolver(definition, nodes)),
      scope,
    )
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
    afterEvaluate: (values: VariableValues) => void = () => {},
    notification?: ReactiveNotification,
  ): VariableValues {
    const validate = (values: VariableValues) => {
      afterEvaluate(values)

      return values
    }

    return this.#evaluation
      ? this.#evaluation.evaluate(variables, validate, notification)
      : this.graph.evaluate(variables, undefined, validate)
  }

  /**
   * Evaluates a candidate with compatible borrowed calls and accepted parameters.
   * The synchronous transform runs before candidate subscription/call acceptance;
   * it must not publish events or presentation. All candidate-only calls are disposed,
   * including when evaluation/validation throws; borrowed live calls remain owned.
   */
  evaluateCandidate<T>(
    definition: Definition,
    transform: (values: VariableValues) => T,
    features?: MotionFeatures,
  ): T {
    if (!editorRuntime) return transform(this.values)

    const selected = features ? resolveFeatures(features) : this.#features
    const scope = features ? featureScope(selected) : this.#scope
    const graph = this.#createGraph(definition, selected, scope)
    const candidateHook = selected.find((feature) => feature.evaluateCandidate)?.evaluateCandidate
    if (!candidateHook) return graph.evaluate(this.values, undefined, transform)

    // The installed evaluator can share compatible resources with the candidate.
    // A candidate introducing the capability uses the feature's unbound evaluator.
    const evaluateCandidate = this.#evaluation?.evaluateCandidate ?? candidateHook

    return evaluateCandidate({ graph, scope }, this.values, transform)
  }

  #clearBindings() {
    this.#evaluation?.unbind()

    try {
      this.values = this.#evaluateValues(this.values)
    } catch (error) {
      this.report({ code: 'runtime.expression', message: String(error), error })
    }
  }

  #rebound(advance: boolean) {
    this.#resolution = this.#resolveLayers(
      this.definition,
      this.values,
      this.#resolution.states,
      advance,
    )
    this.#execution.initialize(this.#resolution)

    if (!this.#execution.bindingFacts.suspended) this.#connectBindings()
  }

  #connectBindings() {
    if (!this.#evaluation) {
      this.#resolution = this.#resolvePresentation(this.#resolution, performance.now())
      this.#execution.initialize(this.#resolution)

      return
    }

    this.#evaluation.bind((notification) => this.#applyValues(this.values, notification))
    this.values = this.#evaluateValues(this.values)
    this.#evaluateEvents(false)
    this.#resolution = this.#resolveLayers(
      this.definition,
      this.values,
      this.#resolution.states,
      false,
    )
    this.#resolution = this.#resolvePresentation(this.#resolution, performance.now())
    this.#execution.initialize(this.#resolution)
  }

  updateParameters(inputs: Readonly<Record<string, unknown>>) {
    if (this.disposed) return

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

      if (emit && next && this.#events.get(event.name) === false) pending.push(event.name)

      this.#events.set(event.name, next)
    }

    for (const name of pending) this.onEvent?.(name)
  }

  #applyValues(values: VariableValues, notification?: ReactiveNotification) {
    /* v8 ignore if -- @preserve: Public updates guard disposal; graph subscriptions and queued updates are cleared before disposal completes. */
    if (this.disposed) return

    if (this.#applying || this.#scheduled) {
      this.#queue.push({ values, notification })

      return
    }

    this.#runUpdate(values, notification)
  }

  #runUpdate(values: VariableValues, notification?: ReactiveNotification) {
    this.#applying = true

    try {
      this.#applyTransaction(values, notification)
    } finally {
      this.#applying = false

      if (this.#queue.length > 0 && !this.#scheduled) {
        this.#scheduled = true

        queueMicrotask(() => {
          this.#scheduled = false
          const next = this.#queue.shift()

          if (next)
            this.#runUpdate(next.notification ? this.values : next.values, next.notification)
        })
      }
    }
  }

  #applyTransaction(values: VariableValues, notification?: ReactiveNotification) {
    const previous = this.values
    const revision = this.#revision

    try {
      if (editorRuntime) this.#execution.endTransientPresentation()

      let resolution: LayerResolution | undefined
      values = this.#evaluateValues(
        values,
        (snapshot) => {
          resolution = this.#resolveLayers(
            this.definition,
            snapshot,
            this.#resolution.states,
            true,
            notification?.event,
          )

          this.#execution.validateUpdate(this.#resolution, resolution, snapshot, this.definition)

          for (const event of this.definition.events ?? []) evaluate(event.when, snapshot)
        },
        notification,
      )
      this.values = values
      this.#evaluateEvents()

      if (this.disposed || revision !== this.#revision) return

      const time = notification?.time ?? performance.now()
      this.#execution.preparePresentation(time)
      // Validation resolves presentation synchronously before accepting reactive calls.
      const next = this.#resolvePresentation(resolution!, time)
      this.#applyPresentation(this.#resolution, next)
      this.onUpdate?.()
    } catch (error) {
      this.values = previous
      this.report({ code: 'runtime.expression', message: String(error), error })
    }
  }

  #applyPresentation(previous: LayerResolution, next: LayerResolution) {
    this.#execution.present(previous, next, this.values)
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

  /** Browser notifications do not advance expressions, guards, or application events. */
  #applyObservedPlan(
    planner: (
      resolution: LayerResolution,
      facts: PresentationFacts,
    ) => PresentationPlan | undefined,
  ) {
    const facts = this.#execution.presentationFacts()
    const plan = planner(this.#resolution, facts)

    if (plan) this.#execution.applyPlan(plan)
  }

  /**
   * Freezes accepted data for retained leave, disconnects calls and releases live
   * browser resources in order. Teardown attempts every independent owner, clears
   * callbacks/history even on failure, and throws cleanup errors to the caller.
   * Further disposal/parameter updates are inert.
   */
  dispose() {
    if (this.disposed) return

    this.disposed = true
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
      prepareExternalDefinition(definition),
      inputs,
      report,
      resolveFeatures(features),
      hooks,
    )
  }
}
