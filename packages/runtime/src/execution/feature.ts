import type { PresenceOperation } from '../features/presence/presence-operation.ts'
import type {
  DeriveLayerResolution,
  EvaluatedLayer,
  LayerResolution,
} from '../composition/layers.ts'
import type { CallExpression, Definition } from '../model/definition.ts'
import type { VariableValues } from '../evaluation/expression.ts'
import type { BrowserExecutor, ActiveTrack, Receiver } from './browser-executor.ts'
import type { EvaluationOwner, LetBindingGraph } from '../evaluation/let-bindings.ts'
import type { EvaluationBuiltins, ReactiveBuiltins } from '../evaluation/reactive-value.ts'
import type { RuntimeDiagnostic } from './execution-contracts.ts'
import type { ResolvedMotionRuntime } from './motion-runtime.ts'
import type { RuntimeInspection } from './inspection-contracts.ts'
import type { PresenceBindingEntry } from './presence-contracts.ts'
import type { ReactiveNotification } from '../evaluation/events.ts'
import type { SpringPlayback } from '../motion/spring-playback.ts'
import type { EffectId } from './presentation-planner.ts'

export interface FeatureScope {
  readonly constants: NonNullable<EvaluationBuiltins['constants']>
  readonly functions: NonNullable<EvaluationBuiltins['functions']>
  readonly reactive: ReactiveBuiltins
}

export type Cleanup = () => void
export type MotionInputs = Record<string, unknown> | undefined

export interface FeatureRoot {
  readonly root: HTMLElement
  readonly owner: object
  readonly runtime: ResolvedMotionRuntime
  readonly routeKey?: readonly unknown[]
}

export interface FeatureTarget {
  readonly element: HTMLElement
  readonly owner: object
  readonly name: string
  readonly routeKey?: readonly unknown[]
  readonly entries?: readonly PresenceBindingEntry[]
}

export interface FeatureAppContext {
  readonly roots: ReadonlyMap<HTMLElement, FeatureRoot>
  readonly reconcile: () => void
  readonly report: (diagnostic: RuntimeDiagnostic) => void
}

export interface AppFeature {
  /** The first app provider wraps synchronous inputs and constructs deferred presence operations. */
  readonly updates?: {
    readonly Operation: typeof PresenceOperation
    wrap<T>(apply: (inputs: T) => void): (inputs: T) => void
  }
  bindTarget?(target: FeatureTarget): Cleanup | void
  beforeUnbindTarget?(element: HTMLElement): void
  /** Undefined defers to DOM ancestry. An empty result waits for a root on the same route. */
  resolveRoot?(element: HTMLElement): { readonly root?: FeatureRoot } | undefined
  setupMotion?(context: MotionContext): MotionFeature
  dispose?(): void
}

export interface MotionContext {
  readonly browser: BrowserExecutor
}

export interface LivePresentationInput {
  readonly definition: Definition
  readonly resolution: LayerResolution
  readonly values: VariableValues
  readonly time: number
}

export interface CandidatePresentationInput extends LivePresentationInput {
  readonly observeReceivers: (
    resolution: LayerResolution,
    targets: ReadonlySet<string>,
  ) => readonly import('./presentation-planner.ts').ReceiverAddresses[]
}

export type ReactiveListener = (notification?: ReactiveNotification) => void

/** The dependency graph and feature scope for one compiled or edited definition. */
export interface EvaluationProgram {
  readonly graph: LetBindingGraph
  readonly scope: FeatureScope
}

/** Owns evaluation resources for one mounted Motion. */
export interface MotionEvaluation {
  /** Validate synchronously. An owner can defer acceptance through effect preparation. */
  evaluate<T>(
    inputs: VariableValues,
    validate: (values: VariableValues) => T,
    notification?: ReactiveNotification,
    owner?: EvaluationOwner,
  ): T
  /** Creates an independent evaluation bound to the captured playback targets. */
  playback(graph: LetBindingGraph, targets: ReadonlyMap<string, HTMLElement>): MotionEvaluation
  /** Release completed transition calls without resampling other scopes. */
  release(calls: Iterable<CallExpression>): void
  /** Delay disposal of outgoing calls until their terminal writes have completed. */
  deferDisposal(): Cleanup
  /** Connects to the current receivers after the previous binding has been released. */
  bind(notify: ReactiveListener): void
  /** Releases the current receiver binding while retaining accepted evaluation data. */
  unbind(): void
  /** Releases the binding and accepted evaluation resources. */
  dispose(): void
}

export interface MotionFeature extends MotionHooks {
  /** Receiver configuration by lexical name for sources created after initialization. */
  readonly localSources?: LetBindingGraph['localSources']
  bindRoot?(root: FeatureRoot): Cleanup | void
  /**
   * Runs before Vue patches an existing Motion root. afterPatch queues work
   * after that flush's directive updates and binding reconciliation.
   */
  beforeUpdateRoot?(root: FeatureRoot, afterPatch: (callback: () => void) => void): void
  beforeUnbindRoot?(root: FeatureRoot): void
  inspect?(runtime: ResolvedMotionRuntime): RuntimeInspection
  /** Target/property keys forced to ordinary CSS by scoped owners, before evaluating directional locals. */
  readonly controllerFallbacks?: (resolution: LayerResolution) => readonly string[]
  readonly resolvePresentation?: (input: LivePresentationInput) => LayerResolution
  createEvaluation?(program: EvaluationProgram): MotionEvaluation
}

export interface PresentationInput {
  readonly previous: LayerResolution
  readonly next: LayerResolution
  readonly values: VariableValues
}

export interface PresentationContribution {
  readonly layers: readonly EvaluatedLayer[]
  /** Commits private state after all replacement effects have been prepared. */
  accept?(): void
}

/** Owns completion for a group of browser effects, including effects outliving the Motion. */
export interface EffectOwner {
  readonly retainOnDispose: boolean
  readonly isFinished: boolean
  replaceEffects(removed: readonly EffectId[], added: readonly EffectId[]): void
  finish(effect: EffectId): void
  fail(error: unknown): void
}

export interface RetainedBinding {
  readonly receiver: Receiver
  readonly target: string
}

export interface AcceptedSnapshot {
  readonly definition: Definition
  readonly values: VariableValues
  readonly presentation: LayerResolution['presentation']
}

export interface MotionHooks {
  /** Configures an accepted definition and its evaluated values before acquiring receivers. */
  configure?(definition: Definition, values: VariableValues): void

  /** Publishes final writes before displayed values and motion are sampled at time in performance-clock ms. */
  preparePresentation?(time: number): void

  /** Releases live ownership while the current receivers and source samples are still available. */
  releaseBindings?(time?: number): void
  optionalTargets?(definition: Definition): ReadonlySet<string>
  /** Rechecks presentation ownership after receiver, playback-policy or lifetime changes. */
  onPresentationContextChanged?(): void
  dispose?(): void
  validateUpdate?(input: PresentationInput): void
  allowsIncompleteBindings?(definition: Definition): boolean
  retainedBindings?(): readonly RetainedBinding[]
  hasRetainedPresentation?(): boolean
  ownsStyle?(element: HTMLElement, property: string): boolean
  planPresentation?(input: PresentationInput): PresentationContribution
  effectOwner?(receiver: number, property: string): EffectOwner | undefined
  cancelTransientEffects?(reason: 'superseded' | 'owner-teardown'): void
  onInitialize?(): void
  onResolutionAccepted?(): void
  beforeStyleCommit?(): void
  afterEffectsStarted?(effects: readonly ActiveTrack[]): void
  aroundStyleWrite?(this: void, element: HTMLElement, property: string, write: () => void): void
  beforeStyleWrite?(element: HTMLElement, property: string): void
  beforeStyleRestore?(elements?: ReadonlySet<HTMLElement>): () => void
  releaseGeometry?(): void
}

/** One statically selected capability. Hooks have per-Motion state and run in host phase order. */
export interface Feature {
  readonly id: string
  /** Shared feature entry point. Defaults to the kebab-case feature id. */
  readonly module?: string
  /** Resolved before this feature. Dependencies with the same id share one installation. */
  readonly requires?: readonly Feature[]
  /** Install app hooks on the first target as well as on Motion mount. */
  readonly bindTargets?: true

  /** Supplies scalar and numeric timing for non-tween tracks, including geometry projections. */
  readonly playback?: SpringPlayback

  /** Contributes lexical constants and callable names to this Motion's evaluation scope. */
  scope?(): Partial<FeatureScope>

  readonly derive?: DeriveLayerResolution
  /** Creates state for one app using the host's root registry and DOM-update hooks. */
  setupApp?(context: FeatureAppContext): AppFeature
}
