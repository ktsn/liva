import type { EvaluatedLayer, LayerResolution, LayerSelectionInput } from '../composition/layers.ts'
import type { Definition } from '../model/definition.ts'
import type { VariableValues } from '../evaluation/expression.ts'
import type { BrowserExecutor, ActiveTrack, Receiver } from './browser-executor.ts'
import type { LetBindingGraph, LetBindingNode } from '../evaluation/let-bindings.ts'
import type { EvaluationBuiltins, ReactiveBuiltins } from '../evaluation/reactive-value.ts'
import type { RuntimeDiagnostic } from './execution-contracts.ts'
import type { MotionRuntime } from './motion-runtime.ts'
import type { RuntimeInspection } from '../features/preview/inspection.ts'
import type { PresenceEntry } from '../features/presence/presence-entry.ts'
import type { ReactiveNotification } from '../evaluation/events.ts'
import type { SpringPlayback } from './presentation-planner.ts'

export interface FeatureScope {
  readonly constants: NonNullable<EvaluationBuiltins['constants']>
  readonly functions: NonNullable<EvaluationBuiltins['functions']>
  readonly reactive: ReactiveBuiltins
}

export type Cleanup = () => void
export type DomMutation = 'host-update' | 'retained-node-removal'
export type MotionInputs = Record<string, unknown> | undefined

export interface FeatureRoot {
  readonly root: HTMLElement
  readonly owner: object
  readonly runtime: MotionRuntime
  readonly routeKey?: readonly unknown[]
}

export interface FeatureTarget {
  readonly element: HTMLElement
  readonly owner: object
  readonly name: string
  readonly routeKey?: readonly unknown[]
  readonly entries?: readonly PresenceEntry[]
}

export interface FeatureAppContext {
  readonly roots: ReadonlyMap<HTMLElement, FeatureRoot>
  readonly reconcile: () => void
  readonly beforeDomMutation: (reason: DomMutation) => void
  readonly report: (diagnostic: RuntimeDiagnostic) => void
}

export interface AppFeature {
  beforeDomMutation?(reason: DomMutation): void
  /** Runs after the host finishes assigning DOM nodes for the current update. */
  afterDomMutation?(): void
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

/** Reads an edited program synchronously without committing its inputs or subscriptions. */
export type EvaluateCandidate = <T>(
  program: EvaluationProgram,
  inputs: VariableValues,
  read: (values: VariableValues) => T,
) => T

/** Owns evaluation resources for one mounted Motion. */
export interface MotionEvaluation {
  /** Accepts a complete evaluation after validate returns. A thrown validation rejects it. */
  evaluate<T>(
    inputs: VariableValues,
    validate: (values: VariableValues) => T,
    notification?: ReactiveNotification,
  ): T
  /** Connects to the current receivers after the previous binding has been released. */
  bind(notify: ReactiveListener): void
  /** Releases the current receiver binding while retaining accepted evaluation data. */
  unbind(): void
  /** Releases the binding and accepted evaluation resources. */
  dispose(): void
  readonly evaluateCandidate: EvaluateCandidate
}

export interface MotionFeature extends MotionHooks {
  bindRoot?(root: FeatureRoot): Cleanup | void
  beforeUnbindRoot?(root: FeatureRoot): void
  inspect?(runtime: MotionRuntime): RuntimeInspection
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
  replaceEffects(removed: readonly number[], added: readonly number[]): void
  finish(effect: number): void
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
  endTransientPresentation?(): void
  onPreviewChanged?(enabled: boolean): void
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
  /** Resolved before this feature. Dependencies with the same id share one installation. */
  readonly requires?: readonly Feature[]
  /** Install app hooks on the first target as well as on Motion mount. */
  readonly bindTargets?: true

  /** Supplies scalar and numeric timing for non-tween tracks, including geometry projections. */
  readonly playback?: SpringPlayback & {
    readonly trajectory: typeof import('../features/spring/spring-motion.ts').springMotion
  }

  /** Contributes lexical constants and callable names to this Motion's evaluation scope. */
  scope?(): Partial<FeatureScope>

  /** Evaluates a candidate when this capability is first introduced by an edit. */
  readonly evaluateCandidate?: EvaluateCandidate

  /** Identifies receiving addresses after dependency sorting, before any call instance is reused. */
  readonly bindingAddresses?: (
    definition: Definition,
    nodes: readonly LetBindingNode[],
  ) => ReadonlyMap<string, string>

  /** Resolves an edited definition without acquiring live ownership. */
  readonly resolveCandidatePresentation?: (input: CandidatePresentationInput) => LayerResolution
  readonly derive?: (input: LayerSelectionInput) => Partial<Pick<LayerResolution, 'layout'>>
  derivePersistent?(
    snapshot: AcceptedSnapshot & Pick<LayerResolution, 'composition'>,
  ): Partial<Pick<LayerResolution, 'layout'>>

  /** Creates state for one app using the host's root registry and DOM-update hooks. */
  setupApp?(context: FeatureAppContext): AppFeature
}
