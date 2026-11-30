import { callBuiltin } from '../builtins/index.ts'
import { ReactiveCallStore } from '../features/reactive/reactive-call-store.ts'
import type { MotionFeatures } from './motion-features.ts'
import { standardFeatures } from './standard-features.ts'
import { reactiveFeature } from '../features/reactive/index.ts'

/** All playback capabilities for hand-authored definitions. */
export const fullMotionFeatures: MotionFeatures = [
  {
    ...reactiveFeature,
    createEvaluation: (_scope, previous, retained) =>
      new ReactiveCallStore((name, args) => callBuiltin(name, args), previous, retained),
  },
  ...standardFeatures,
]
