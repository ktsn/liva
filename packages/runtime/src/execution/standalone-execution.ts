import type { LayerResolution } from '../composition/layers.ts'
import type { SourceConnection } from '../evaluation/reactive-value.ts'
import type { VariableValues } from '../evaluation/expression.ts'
import type { Definition } from '../model/definition.ts'
import type { ControllerBinding } from '../features/controller/controller-planning.ts'
import { resolveControllerPresentation } from '../features/controller/controller-presentation.ts'
import type { ExecutionPort, InspectionExecutionPort } from './execution-contracts.ts'
import type { LivePresentationInput, MotionFeature } from './feature.ts'
import { orderedResolution, type ReceiverAddresses } from './presentation-planner.ts'

/** Compatibility for standalone hosts that implemented Runtime's original execution port. */
export interface StandaloneExecutionPort
  extends
    Omit<
      ExecutionPort,
      | 'validateUpdate'
      | 'configureFeatures'
      | 'releaseBindings'
      | 'preparePresentation'
      | 'endTransientPresentation'
    >,
    Pick<InspectionExecutionPort, 'expandTracks' | 'observeDisplayed' | 'observeTracks'> {
  validatePresence(previous: LayerResolution, next: LayerResolution, values: VariableValues): void
  configureControllers(definition: Definition, values: VariableValues): void
  readonly connectSource: SourceConnection
  releaseControllers(time?: number): void
  terminalControls(time: number): void
  endCompositionPreview(): void
  observeReceivers(
    resolution: LayerResolution,
    targets: ReadonlySet<string>,
    live: boolean,
  ): readonly ReceiverAddresses[]
  applyControllers(
    bindings: readonly ControllerBinding[],
    values: VariableValues,
    time: number,
    live: boolean,
  ): ReadonlyMap<string, string | undefined>
}

type StandaloneControllerPort = Pick<
  StandaloneExecutionPort,
  'observeReceivers' | 'applyControllers' | 'releaseControllers'
>

export function standalonePresentation(execution: StandaloneControllerPort, live: boolean) {
  return ({ definition, resolution, values, time }: LivePresentationInput) =>
    resolveControllerPresentation(
      {
        observeReceivers: (selected, targets) =>
          execution.observeReceivers(selected, targets, live),
        applyControllers: (bindings, snapshot, at) =>
          execution.applyControllers(bindings, snapshot, at, live),
        ...(live && { releaseControllers: (at: number) => execution.releaseControllers(at) }),
      },
      definition,
      resolution,
      values,
      time,
    )
}

export function standaloneMotionHooks(
  execution: StandaloneExecutionPort,
): readonly MotionFeature[] {
  return [
    {
      bindEvaluation: (store, notify) =>
        store.bind((source, publish) => execution.connectSource(source, publish), notify),
      resolvePresentation: standalonePresentation(execution, true),
    },
  ]
}

/** Maps standalone lifecycle operations onto Runtime's feature-neutral execution phases. */
export function adaptStandaloneExecution(execution: StandaloneExecutionPort): ExecutionPort {
  return {
    get bindingFacts() {
      return execution.bindingFacts
    },
    validateUpdate(previous, next, values, definition) {
      execution.validatePresence(previous, orderedResolution(next, definition), values)
    },
    configureFeatures(next, values) {
      execution.configureControllers(next, values)
    },
    present: (...args) => execution.present(...args),
    freezeEnvironment: (...args) => execution.freezeEnvironment(...args),
    initialize: (...args) => execution.initialize(...args),
    releaseBindings: (...args) => execution.releaseControllers(...args),
    resetPresentation: () => execution.resetPresentation(),
    preparePresentation: (time) => execution.terminalControls(time),
    refreshSuspension: (next) => execution.refreshSuspension(next),
    presentationFacts: () => execution.presentationFacts(),
    applyPlan: (plan) => execution.applyPlan(plan),
    endTransientPresentation: () => execution.endCompositionPreview(),
    dispose: () => execution.dispose(),
  }
}
