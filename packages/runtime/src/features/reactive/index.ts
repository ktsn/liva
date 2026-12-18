import type { CallExpression } from '../../model/definition.ts'
import { activeEvaluation, type EvaluationOwner } from '../../evaluation/let-bindings.ts'
import { ReactiveCallStore } from './reactive-call-store.ts'
import { SourcesExecution, type SourceHost } from './sources-execution.ts'
import { releaseResources } from '../../evaluation/resource-cleanup.ts'
import type { VariableValues } from '../../evaluation/expression.ts'
import type { ReactiveNotification } from '../../evaluation/events.ts'
import type {
  Cleanup,
  EvaluationProgram,
  Feature,
  FeatureAppContext,
  MotionContext,
  MotionEvaluation,
  ReactiveListener,
} from '../../execution/feature.ts'
import type { ReactiveBuiltins } from '../../evaluation/reactive-value.ts'

/** Owns accepted call results and receiver-local subscriptions for a Motion. */
export class ReactiveEvaluation implements MotionEvaluation {
  readonly program: EvaluationProgram
  readonly calls: ReactiveCallStore
  readonly #sources: SourcesExecution
  #binding: Cleanup[] = []

  constructor(browser: SourceHost, program: EvaluationProgram) {
    this.program = program
    this.calls = new ReactiveCallStore(program.scope.reactive)
    this.#sources = new SourcesExecution(browser)
  }

  evaluate<T>(
    inputs: VariableValues,
    validate: (values: VariableValues) => T,
    notification?: ReactiveNotification,
    owner?: EvaluationOwner,
  ): T {
    return this.calls.evaluate(
      (invoke) => this.program.graph.evaluate(inputs, invoke, validate),
      notification,
      owner ?? activeEvaluation(inputs),
    )
  }

  playback(graph: EvaluationProgram['graph'], targets: ReadonlyMap<string, HTMLElement>) {
    return new ReactiveEvaluation(
      {
        *representativeTargets() {
          yield* targets
        },
      },
      { graph, scope: this.program.scope },
    )
  }

  release(calls: Iterable<CallExpression>) {
    this.calls.release(calls)
  }

  deferDisposal() {
    return this.calls.deferDisposal()
  }

  bind(notify: ReactiveListener) {
    this.#binding = this.calls.bind(this.#sources.connectSource, notify)
  }

  unbind() {
    const cleanups = this.#binding
    this.#binding = []

    releaseResources(cleanups)
  }

  dispose() {
    this.#binding = []
    releaseResources([() => this.calls.dispose(), () => this.#sources.disconnectBindings()])
  }
}

/** Shared transactional call evaluation and receiver-local subscriptions. */
export const reactiveFeature = {
  id: 'reactive',
  setupApp(_context: FeatureAppContext) {
    return {
      setupMotion({ browser }: MotionContext) {
        return {
          createEvaluation: (program: EvaluationProgram) =>
            new ReactiveEvaluation(browser, program),
        }
      },
    }
  },
} satisfies Feature

export function reactiveBuiltinFeature(
  name: string,
  builtin: ReactiveBuiltins[string],
  id = name,
): Feature {
  return {
    id,
    requires: [reactiveFeature],
    scope: () => ({ reactive: { [name]: builtin } }),
  }
}
