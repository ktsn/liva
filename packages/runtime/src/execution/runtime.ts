import { MotionRuntime } from './motion-runtime.ts'
import { fullMotionFeatures } from './full.ts'
import type { MotionFeature } from './feature.ts'
import {
  adaptStandaloneExecution,
  standaloneMotionHooks,
  type StandaloneExecutionPort,
} from './standalone-execution.ts'

type Arguments = ConstructorParameters<typeof MotionRuntime>

// Structural standalone ports can evaluate detached calls without browser subscriptions.
const detachedHooks: readonly MotionFeature[] = [{ bindEvaluation: () => [] }]

/** Runtime for hand-authored definitions with access to every built-in. */
export class Runtime extends MotionRuntime {
  constructor(
    execution: (Arguments[0] | StandaloneExecutionPort) & {
      readonly motionHooks?: readonly MotionFeature[]
    },
    definition: Arguments[1],
    inputs: Arguments[2],
    report: Arguments[3],
    features = fullMotionFeatures,
    hooks = execution.motionHooks,
  ) {
    const selectedHooks =
      hooks ?? ('connectSource' in execution ? standaloneMotionHooks(execution) : detachedHooks)
    const port = 'configureFeatures' in execution ? execution : adaptStandaloneExecution(execution)

    super(port, definition, inputs, report, features, selectedHooks)
  }
}
