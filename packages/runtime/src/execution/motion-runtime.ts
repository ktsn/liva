import { releaseResources } from '../evaluation/resource-cleanup.ts'
import { resolveLayers, type LayerResolution } from '../composition/layers.ts'
import { parameterValues, LetBindingGraph, targetValues } from '../evaluation/let-bindings.ts'
import { evaluate, type VariableValues } from '../evaluation/expression.ts'
import type { ReactiveCallStore } from '../features/reactive/reactive-call-store.ts'
import {
  deriveLayers,
  featureScope,
  resolveFeatures,
  presentationResolver,
  type MotionFeatures,
} from './motion-features.ts'
import type { FeatureScope, LivePresentationInput, MotionFeature } from './feature.ts'
import type { ReactiveNotification } from '../evaluation/events.ts'
import type { Definition } from '../model/definition.ts'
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
 * Owns accepted inputs, evaluation/call lifetime, event and state-machine history,
 * and update ordering. Browser work is delegated through logical execution requests.
 * Candidate evaluation commits calls before events; event callbacks still observe
 * the previous composition, and may invalidate the binding before presentation.
 */
export class MotionRuntime {
  private currentDefinition: Definition
  onUpdate?: () => void
  onEvent?: (name: string) => void
  private values: VariableValues
  private graph: LetBindingGraph
  private calls?: ReactiveCallStore
  private bindingCleanups: (() => void)[] = []
  private resolution: LayerResolution
  private readonly events = new Map<string, boolean>()
  private revision = 0
  private applying = false
  private scheduled = false
  private disposed = false
  private readonly queue: { values: VariableValues; notification?: ReactiveNotification }[] = []

  private readonly execution: ExecutionPort
  private readonly report: (diagnostic: RuntimeDiagnostic) => void

  private readonly features: MotionFeatures
  private readonly scope: FeatureScope
  private readonly derive: ReturnType<typeof deriveLayers>
  private readonly resolveFeaturePresentation: (input: LivePresentationInput) => LayerResolution
  private readonly bindEvaluation?: MotionFeature['bindEvaluation']

  constructor(
    execution: ExecutionPort,
    definition: Definition,
    inputs: Readonly<Record<string, unknown>>,
    report: (diagnostic: RuntimeDiagnostic) => void,
    features: MotionFeatures = [],
    hooks: readonly MotionFeature[] = [],
  ) {
    this.features = resolveFeatures(features)
    this.scope = featureScope(this.features)
    this.derive = deriveLayers(this.features)
    this.resolveFeaturePresentation = presentationResolver(
      hooks.flatMap((hook) => hook.resolvePresentation ?? []),
    )
    this.bindEvaluation = hooks.find((hook) => hook.bindEvaluation)?.bindEvaluation

    this.execution = execution
    this.report = report

    const variables = parameterValues(definition.parameters ?? [], targetValues(definition), inputs)
    this.graph = this.createGraph(definition)
    this.calls = this.createStore(this.features, this.scope)

    try {
      this.values = this.evaluateValues(variables, (values) => {
        this.resolveLayers(definition, values)

        for (const event of definition.events ?? []) evaluate(event.when, values)
      })
      this.currentDefinition = definition
      execution.configureFeatures(definition, this.values)
      this.evaluateEvents(false)
      this.resolution = this.resolveLayers(definition, this.values)
      execution.initialize(this.resolution)
    } catch (error) {
      try {
        this.calls?.dispose()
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

  get definition(): Definition {
    return this.currentDefinition
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get composition() {
    return compositionSnapshot(this.resolution.composition)
  }

  /**
   * Persistent settings for a fresh geometry transaction, without advancing state/events.
   * Excludes past directional overrides; an input/state update's transient selection is
   * supplied separately through ExecutionPort.present's next.layout configuration.
   */
  get layout() {
    const snapshot = {
      definition: this.definition,
      values: this.values,
      composition: this.resolution.composition,
      presentation: this.resolution.presentation,
    }

    return this.features.flatMap((feature) => feature.derivePersistent?.(snapshot).layout ?? [])
  }

  readonly environment = {
    definition: () => this.definition,
    values: () => this.values,
    invalidateBinding: () => this.invalidateBinding(),
    clearBindings: () => this.clearBindings(),
    rebound: (advance: boolean) => this.rebound(advance),
    acceptPresentation: (resolution: LayerResolution) => {
      this.resolution = resolution
    },
    reconcile: () => this.reconcilePresentation(),
    motionChanged: () => this.applyObservedPlan(planMotionChange),
    refreshOwnership: () => this.refreshOwnership(),
  }

  private invalidateBinding() {
    this.revision++
    this.queue.length = 0
  }

  private createGraph(definition: Definition, features = this.features, scope = this.scope) {
    const resolver = features.find((feature) => feature.bindingAddresses)?.bindingAddresses

    return new LetBindingGraph(
      definition.letBindings ?? [],
      resolver && ((nodes) => resolver(definition, nodes)),
      scope,
    )
  }

  private createStore(
    features: MotionFeatures,
    scope: FeatureScope,
    previous?: ReactiveCallStore,
    retained?: readonly string[],
  ) {
    return features
      .find((feature) => feature.createEvaluation)
      ?.createEvaluation?.(scope, previous, retained)
  }

  private resolveLayers(...args: Parameters<typeof resolveLayers>) {
    const [definition, values, previous, advance, event] = args

    return resolveLayers(definition, values, previous, advance, event, this.derive)
  }

  private resolvePresentation(resolution: LayerResolution, time: number) {
    return this.resolveFeaturePresentation({
      definition: this.definition,
      resolution,
      values: this.values,
      time,
    })
  }

  private evaluateValues(
    variables: VariableValues,
    afterEvaluate: (values: VariableValues) => void = () => {},
    notification?: ReactiveNotification,
  ): VariableValues {
    const validate = (values: VariableValues) => {
      afterEvaluate(values)

      return values
    }

    return this.calls
      ? this.calls.evaluate(
          (operations) => this.graph.evaluate(variables, operations, validate),
          notification,
        )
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
    const selected = features ? resolveFeatures(features) : this.features
    const scope = features ? featureScope(selected) : this.scope
    const graph = this.createGraph(definition, selected, scope)
    const calls = this.createStore(
      selected,
      scope,
      this.calls,
      graph.compatibleBindings(this.graph),
    )

    if (!calls) return graph.evaluate(this.values, undefined, transform)

    try {
      return calls.evaluate((operations) => graph.evaluate(this.values, operations, transform))
    } finally {
      // A rejected evaluation already discards its newly created calls. Any cache
      // left here is either accepted candidate ownership or a borrowed live call.
      calls.dispose(this.calls)
    }
  }

  private disconnectBindings() {
    const cleanups = this.bindingCleanups
    this.bindingCleanups = []

    releaseResources(cleanups)
  }

  private clearBindings() {
    this.disconnectBindings()

    try {
      this.values = this.evaluateValues(this.values)
    } catch (error) {
      this.report({ code: 'runtime.expression', message: String(error), error })
    }
  }

  private rebound(advance: boolean) {
    this.resolution = this.resolveLayers(
      this.definition,
      this.values,
      this.resolution.states,
      advance,
    )
    this.execution.initialize(this.resolution)

    if (!this.execution.bindingFacts.suspended) this.connectBindings()
  }

  private connectBindings() {
    if (!this.calls) {
      this.resolution = this.resolvePresentation(this.resolution, performance.now())
      this.execution.initialize(this.resolution)

      return
    }

    const bind = this.bindEvaluation
    if (!bind) throw new Error('Missing reactive evaluation binding')

    this.bindingCleanups = bind(this.calls, (notification) =>
      this.applyValues(this.values, notification),
    )
    this.values = this.evaluateValues(this.values)
    this.evaluateEvents(false)
    this.resolution = this.resolveLayers(
      this.definition,
      this.values,
      this.resolution.states,
      false,
    )
    this.resolution = this.resolvePresentation(this.resolution, performance.now())
    this.execution.initialize(this.resolution)
  }

  replaceDefinition(definition: Definition) {
    if (this.disposed) return

    this.execution.endTransientPresentation()
    this.invalidateBinding()
    this.execution.freezeEnvironment()

    const inputs = Object.fromEntries(
      (definition.parameters ?? [])
        .filter((parameter) =>
          this.definition.parameters?.some((previous) => previous.name === parameter.name),
        )
        .map((parameter) => [parameter.name, this.values[parameter.name]]),
    )
    const variables = parameterValues(
      definition.parameters ?? [],
      targetValues(definition, this.values),
      inputs,
    )
    const graph = this.createGraph(definition)

    const calls = this.createStore(
      this.features,
      this.scope,
      this.calls,
      graph.compatibleBindings(this.graph),
    )

    const validate = (values: VariableValues) => {
      this.resolveLayers(definition, values)

      for (const event of definition.events ?? []) evaluate(event.when, values)

      return values
    }

    try {
      if (calls) calls.evaluate((operations) => graph.evaluate(variables, operations, validate))
      else graph.evaluate(variables, undefined, validate)
    } catch (error) {
      calls?.dispose(this.calls)

      throw error
    }

    this.execution.releaseBindings()
    // The candidate can borrow live calls. Resampling the retiring store after
    // disconnection could retire a call that the candidate still holds.
    this.disconnectBindings()
    this.execution.resetPresentation()
    this.calls?.dispose(calls)
    this.graph = graph
    this.calls = calls
    this.values = this.evaluateValues(variables)
    this.currentDefinition = definition
    this.execution.configureFeatures(definition, this.values)
    this.events.clear()
    this.evaluateEvents(false)
    this.resolution = this.resolveLayers(definition, this.values)
    this.execution.initialize(this.resolution)
    this.execution.refreshSuspension(definition)

    if (!this.execution.bindingFacts.suspended) this.connectBindings()

    this.reconcilePresentation()
  }

  updateParameters(inputs: Readonly<Record<string, unknown>>) {
    if (this.disposed) return

    try {
      this.applyValues(parameterValues(this.definition.parameters ?? [], this.values, inputs))
    } catch (error) {
      this.report({ code: 'runtime.parameter', message: String(error), error })
    }
  }

  private evaluateEvents(emit = true) {
    const pending: string[] = []

    for (const event of this.definition.events ?? []) {
      const next = evaluate(event.when, this.values) === true

      if (emit && next && this.events.get(event.name) === false) pending.push(event.name)

      this.events.set(event.name, next)
    }

    for (const name of pending) this.onEvent?.(name)
  }

  private applyValues(values: VariableValues, notification?: ReactiveNotification) {
    /* v8 ignore if -- @preserve: Public updates guard disposal; graph subscriptions and queued updates are cleared before disposal completes. */
    if (this.disposed) return

    if (this.applying || this.scheduled) {
      this.queue.push({ values, notification })

      return
    }

    this.runUpdate(values, notification)
  }

  private runUpdate(values: VariableValues, notification?: ReactiveNotification) {
    this.applying = true

    try {
      this.applyTransaction(values, notification)
    } finally {
      this.applying = false

      if (this.queue.length > 0 && !this.scheduled) {
        this.scheduled = true

        queueMicrotask(() => {
          this.scheduled = false
          const next = this.queue.shift()

          if (next) this.runUpdate(next.notification ? this.values : next.values, next.notification)
        })
      }
    }
  }

  private applyTransaction(values: VariableValues, notification?: ReactiveNotification) {
    const previous = this.values
    const revision = this.revision

    try {
      this.execution.endTransientPresentation()

      let resolution: LayerResolution | undefined
      values = this.evaluateValues(
        values,
        (snapshot) => {
          resolution = this.resolveLayers(
            this.definition,
            snapshot,
            this.resolution.states,
            true,
            notification?.event,
          )

          this.execution.validateUpdate(this.resolution, resolution, snapshot, this.definition)

          for (const event of this.definition.events ?? []) evaluate(event.when, snapshot)
        },
        notification,
      )
      this.values = values
      this.evaluateEvents()

      if (this.disposed || revision !== this.revision) return

      const time = notification?.time ?? performance.now()
      this.execution.preparePresentation(time)
      // Validation resolves presentation synchronously before accepting reactive calls.
      const next = this.resolvePresentation(resolution!, time)
      this.applyPresentation(this.resolution, next)
      this.onUpdate?.()
    } catch (error) {
      this.values = previous
      this.report({ code: 'runtime.expression', message: String(error), error })
    }
  }

  private applyPresentation(previous: LayerResolution, next: LayerResolution) {
    this.execution.present(previous, next, this.values)
  }

  /** Presence ownership changes can reacquire a controller without waiting for another input. */
  private refreshOwnership() {
    const time = performance.now()

    this.execution.preparePresentation(time)

    const resolution = this.resolveLayers(
      this.definition,
      this.values,
      this.resolution.states,
      false,
    )
    this.resolution = this.resolvePresentation(resolution, time)
    // Reacquisition uses accepted call capabilities and their committed input baseline.
    // Sampling the graph here could consume a pending source notification before its
    // candidate validation and event callbacks in applyTransaction.
    this.execution.initialize(this.resolution)
  }

  private reconcilePresentation() {
    if (this.execution.bindingFacts.suspended) return

    const facts = this.execution.presentationFacts()
    this.execution.applyPlan(planReconciliation(this.resolution, facts.receivers))
  }

  /** Browser notifications do not advance expressions, guards, or application events. */
  private applyObservedPlan(
    planner: (
      resolution: LayerResolution,
      facts: PresentationFacts,
    ) => PresentationPlan | undefined,
  ) {
    const facts = this.execution.presentationFacts()
    const plan = planner(this.resolution, facts)

    if (plan) this.execution.applyPlan(plan)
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
    this.queue.length = 0

    try {
      // Keep normal phase order while allowing independent teardown to finish
      // after a disposer fails. Freeze detached leave before disconnecting inputs.
      releaseResources([
        () => this.execution.freezeEnvironment(true),
        () => this.execution.releaseBindings(),
        () => this.clearBindings(),
        () => this.calls?.dispose(),
        () => this.execution.dispose(),
      ])
    } finally {
      this.events.clear()
      this.onEvent = undefined
      this.onUpdate = undefined
    }
  }
}
