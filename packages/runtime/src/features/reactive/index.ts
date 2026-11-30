import { ReactiveCallStore } from './reactive-call-store.ts'
import { SourcesExecution } from './sources-execution.ts'
import type {
  Feature,
  FeatureAppContext,
  MotionContext,
  ReactiveListener,
} from '../../execution/feature.ts'
import type { ReactiveBuiltins } from '../../evaluation/reactive-value.ts'

/** Shared transactional call evaluation and receiver-local subscriptions. */
export const reactiveFeature = {
  id: 'reactive',
  createEvaluation: (scope, previous, retained) =>
    new ReactiveCallStore(scope.reactive, previous, retained),
  setupApp(_context: FeatureAppContext) {
    return {
      setupMotion({ browser }: MotionContext) {
        const sources = new SourcesExecution(browser)

        return {
          bindEvaluation: (store: ReactiveCallStore, notify: ReactiveListener) =>
            store.bind(sources.connectSource, notify),
          disconnectSources: () => sources.disconnectBindings(),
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
