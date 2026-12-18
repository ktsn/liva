import type { LetBindingGraph } from '../evaluation/let-bindings.ts'
import type { MotionEvaluation } from './feature.ts'
import type { Composition, LayerResolution } from '../composition/layers.ts'
import type { ResolvedTrack } from '../composition/resolve.ts'
import type { ReactiveNotification } from '../evaluation/events.ts'
import type { VariableValues } from '../evaluation/expression.ts'
import type { Definition } from '../model/definition.ts'
import type { BrowserExecutor } from './browser-executor.ts'
import type {
  PresentationFacts,
  PresentationPlan,
  ReceiverAddresses,
  TrackCandidate,
  TrackObservationRequest,
  TrackSnapshot,
} from './presentation-planner.ts'

export { layerPropertyKey } from '../model/presentation.ts'

/** Explicit displayed-value requests; all receivers must belong to the current binding. */
export interface DisplayedRequest {
  readonly receiver: number
  readonly property: string
}

export interface DisplayedValue extends DisplayedRequest {
  readonly value: string
}

export interface RuntimeDiagnostic {
  /** Operation category, such as runtime.expression or runtime.animation. */
  readonly code: string

  /** Human-readable description of the failure. */
  readonly message: string

  /** Resolved animation instruction associated with the failure, when available. */
  readonly track?: ResolvedTrack

  /** Original failure, or a wrapper retaining the original failure through cause. */
  readonly error?: unknown
}

/** Logical facts about bindings; receiving elements remain owned by the executor. */
export interface BindingFacts {
  /**
   * Whether invalid duplicate bindings or missing required targets suspend live
   * presentation and reactive-call connection. Lifecycle targets may be absent.
   */
  readonly suspended: boolean
}

/** Evaluation callbacks carry accepted environments, never browser observations. */
export interface ExecutionEnvironment {
  /** Enqueue a playback occurrence, deferring delivery until the current update has committed. */
  readonly notify: (notification: ReactiveNotification) => void
  /** Creates a separate call owner when this Motion includes the reactive feature. */
  readonly playbackEvaluation: (
    graph: LetBindingGraph,
    targets: ReadonlyMap<string, HTMLElement>,
  ) => MotionEvaluation | undefined

  /** Returns the compiled definition. */
  readonly definition: () => Definition

  /** Returns accepted inputs and evaluated let values; does not reevaluate or sample the DOM. */
  readonly values: () => VariableValues

  /**
   * Advances the binding revision and discards queued updates before rebinding.
   * An in-flight update checks the revision after event callbacks and stops if stale.
   * Does not disconnect subscriptions or reevaluate values.
   */
  readonly invalidateBinding: () => void

  /**
   * Disconnects the store through executor-owned cleanups, then reevaluates detached
   * values. Call after releasing controllers that still need their receiving elements.
   * Evaluation failures are reported while retaining the previous accepted values.
   * The returned operation reconnects after receivers are replaced and can be
   * retried. It advances the state machine for values changed by disconnection
   * only while no newer input evaluation or reconnect has resolved them.
   */
  readonly clearBindings: () => () => void

  /**
   * Stores the executor's accepted resolution as Runtime's current composition/state
   * history. Called after replacement effects are prepared, before new styles are
   * written. Does not reevaluate expressions or emit update/event callbacks.
   */
  readonly acceptPresentation: (resolution: LayerResolution) => void

  /** Retire transition scopes after the last associated live track leaves playback. */
  readonly reconcileTransitions: () => void

  /** Requests planned application of the accepted cascade after browser-owned restoration. */
  readonly reconcile: () => void

  /** Reports media-query changes; Runtime/planner decide preservation, cancellation, and restoration. */
  readonly motionChanged: () => void

  /** Recomputes controller ownership from accepted inputs, without sampling calls or advancing events/states. */
  readonly refreshOwnership: () => void
}

/**
 * Browser services used by Runtime. Source adapters bind inside the executor;
 * elements and controller control results never return here.
 * Times use the performance clock in milliseconds. Controller resolution runs after
 * terminal writes, independently of notification-time evaluation snapshots.
 */
export interface ExecutionPort {
  /** Observe, plan and publish a common evaluated-layer change for current receivers. */
  present(
    previous: LayerResolution,
    next: LayerResolution,
    values: VariableValues,
    retargets?: ReadonlySet<string>,
  ): void

  /** Validate contributions and return target/property keys where scoped ownership forces controller fallback. */
  validateUpdate(
    previous: LayerResolution,
    next: LayerResolution,
    values: VariableValues,
    directional: boolean,
  ): readonly string[] | undefined

  /** Retain accepted inputs before subscription cleanup can change detached observations. */
  freezeEnvironment(): void

  /** Current binding validity; Runtime connects reactive calls only when not suspended. */
  readonly bindingFacts: BindingFacts

  /** Retains the current resolved presentation for later writes/restoration; does not write styles. */
  initialize(resolution: LayerResolution): void

  /**
   * Configures installed features for the definition and accepted values.
   * Live receivers are acquired separately. Invalid bindings throw.
   */
  configureFeatures(definition: Definition, values: VariableValues): void

  /**
   * Releases feature-owned bindings, including handing final control velocity to
   * motion history. Release before disconnecting subscriptions or replacing receivers.
   * Time defaults to performance.now().
   */
  releaseBindings(time?: number): void

  /**
   * Flushes feature-owned writes and records dirty properties at time before
   * displayed transition endpoints are observed. time uses performance-clock ms.
   */
  preparePresentation(time: number): void

  /** Current receiver/effect metadata and playback policy; performs no CSSOM reads. */
  presentationFacts(): PresentationFacts

  /**
   * Materializes every start before cancelling old effects. On successful preparation,
   * notifies acceptPresentation before applying writes/playback. A preparation failure
   * cancels only newly prepared effects and leaves the accepted presentation unchanged.
   * Preview plans never publish ordinary composition and start paused at time zero.
   */
  applyPlan(plan: PresentationPlan): void

  /** Ends an active preview and restores the accepted presentation; otherwise does nothing. */
  endTransientPresentation(): void

  /**
   * Releases subscriptions, controllers, effects, motion history, target references,
   * and media-query observation, restoring owned styles. Cancels enter sessions;
   * independent leave sessions continue. Runtime guards repeated disposal.
   */
  dispose(): void
}

type InspectionPresentationPort = Pick<
  ExecutionPort,
  'bindingFacts' | 'presentationFacts' | 'applyPlan'
>
type InspectionReceiverPort = Pick<
  BrowserExecutor,
  'receiver' | 'project' | 'representativeTargets'
>

/** Browser capabilities used only by isolated inspection/preview coordination. */
export interface InspectionExecutionPort
  extends InspectionPresentationPort, InspectionReceiverPort {
  /**
   * Browser CSS normalization only; ownership and interruption are decided by the planner.
   * Omitted declarations give each source its own scope, as required by lifecycle previews.
   */
  expandTracks(
    tracks: readonly {
      readonly receiver: number
      readonly source: ResolvedTrack
      readonly declarations?: ReceiverAddresses['addresses']
    }[],
  ): readonly TrackCandidate[]

  /** Reads exactly the requested displayed values, without advancing runtime state. */
  observeDisplayed(requests: readonly DisplayedRequest[]): readonly DisplayedValue[]

  /**
   * Captures requested start/motion/reference facts after terminal writes and controller
   * release. Results retain request order, source/track object identity, declaration
   * addresses, and interruption decisions; only observations and fresh effect IDs are added.
   */
  observeTracks(requests: readonly TrackObservationRequest[]): readonly TrackSnapshot[]
}

/** Copies layer activation and state selections without reevaluation or exposing mutable internal records. */
export function compositionSnapshot(composition: Composition): Composition {
  return { layers: { ...composition.layers }, states: { ...composition.states } }
}
