import { featureScope, type MotionFeatures } from './execution/motion-features.ts'
import { cubicBezierFeature } from './features/cubic-bezier.ts'
import { stepsFeature } from './features/steps.ts'
import { tweenFeature } from './features/tween.ts'
import { easeFeature } from './features/ease.ts'
import { easeInFeature } from './features/ease-in.ts'
import { easeInOutFeature } from './features/ease-in-out.ts'
import { easeOutFeature } from './features/ease-out.ts'
import { instantFeature } from './features/instant.ts'
import { linearFeature } from './features/linear.ts'
import { stepEndFeature } from './features/step-end.ts'
import { stepStartFeature } from './features/step-start.ts'
import { dragFeature } from './features/drag/index.ts'
import { interactionFeature } from './features/interaction/index.ts'
import { holdFeature, linkFeature } from './features/link/index.ts'
import * as mathFeatures from './features/math.ts'
import { randomFeature } from './features/random.ts'
import { timeoutFeature } from './features/timeout/index.ts'
import { springFeature } from './features/spring/index.ts'
import { controllerFeature } from './features/controller/index.ts'
import { layoutFeature } from './features/layout/index.ts'
import { presenceFeature } from './features/presence/index.ts'

/** Standard features for compiler discovery, definition resolution and editor previews. */
export const standardFeatures: MotionFeatures = [
  cubicBezierFeature,
  stepsFeature,
  tweenFeature,
  easeFeature,
  easeInFeature,
  easeInOutFeature,
  easeOutFeature,
  instantFeature,
  linearFeature,
  stepEndFeature,
  stepStartFeature,
  dragFeature,
  interactionFeature,
  holdFeature,
  linkFeature,
  ...Object.values(mathFeatures),
  randomFeature,
  timeoutFeature,
  springFeature,
  controllerFeature,
  layoutFeature,
  presenceFeature,
]

export const standardFeatureScope = /* @__PURE__ */ featureScope(standardFeatures)
