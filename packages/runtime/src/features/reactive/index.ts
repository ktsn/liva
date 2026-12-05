import { editorRuntime } from '../../execution/editor-runtime.ts'
import { ReactiveCallStore } from './reactive-call-store.ts'
import { SourcesExecution } from './sources-execution.ts'
import { releaseResources } from '../../evaluation/resource-cleanup.ts'
import type { VariableValues } from '../../evaluation/expression.ts'
import type {
  Cleanup,
  EvaluationProgram,
  Feature,
  FeatureAppContext,
  MotionContext,
  MotionEvaluation,
} from '../../execution/feature.ts'
import type { ReactiveBuiltins } from '../../evaluation/reactive-value.ts'

/** Reads a candidate without binding receivers, borrowing from the live program when compatible. */
function evaluateCandidate<T>(
  { graph, scope }: EvaluationProgram,
  inputs: VariableValues,
  read: (values: VariableValues) => T,
  live?: { readonly graph: EvaluationProgram['graph']; readonly calls: ReactiveCallStore },
): T {
  const compatible = live ? graph.compatibleBindings(live.graph) : []
  const calls = new ReactiveCallStore(scope.reactive, live?.calls, compatible)

  try {
    return calls.evaluate((invoke) => graph.evaluate(inputs, invoke, read))
  } finally {
    // Rejection discards tentative calls. Any remaining candidate-owned calls
    // are released here while the borrowed live calls keep their subscriptions.
    calls.dispose(live?.calls)
  }
}

/** Shared transactional call evaluation and receiver-local subscriptions. */
export const reactiveFeature = {
  id: 'reactive',
  ...(editorRuntime
    ? {
        evaluateCandidate: ((program, inputs, read) =>
          evaluateCandidate(program, inputs, read)) satisfies NonNullable<
          Feature['evaluateCandidate']
        >,
      }
    : {}),
  setupApp(_context: FeatureAppContext) {
    return {
      setupMotion({ browser }: MotionContext) {
        return {
          createEvaluation({ graph, scope }: EvaluationProgram): MotionEvaluation {
            const calls = new ReactiveCallStore(scope.reactive)
            const sources = new SourcesExecution(browser)
            let binding: Cleanup[] = []

            return {
              evaluate: (inputs, validate, notification) =>
                calls.evaluate((invoke) => graph.evaluate(inputs, invoke, validate), notification),
              bind(notify) {
                binding = calls.bind(sources.connectSource, notify)
              },
              unbind() {
                const cleanups = binding
                binding = []

                releaseResources(cleanups)
              },
              dispose() {
                binding = []

                releaseResources([() => calls.dispose(), () => sources.disconnectBindings()])
              },
              ...(editorRuntime
                ? {
                    evaluateCandidate: ((program, inputs, read) =>
                      evaluateCandidate(program, inputs, read, {
                        graph,
                        calls,
                      })) satisfies NonNullable<Feature['evaluateCandidate']>,
                  }
                : {}),
            }
          },
        }
      },
    }
  },
} satisfies Feature

export function reactiveBuiltinFeature(name: string, builtin: ReactiveBuiltins[string]): Feature {
  return {
    id: name,
    requires: [reactiveFeature],
    scope: () => ({ reactive: { [name]: builtin } }),
  }
}
