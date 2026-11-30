import { featureScope, type MotionFeatures } from './motion-features.ts'
import { cubicBezierFeature } from '../features/cubic-bezier.ts'
import { stepsFeature } from '../features/steps.ts'
import { tweenFeature } from '../features/tween.ts'
import { easeFeature } from '../features/ease.ts'
import { easeInFeature } from '../features/ease-in.ts'
import { easeInOutFeature } from '../features/ease-in-out.ts'
import { easeOutFeature } from '../features/ease-out.ts'
import { instantFeature } from '../features/instant.ts'
import { linearFeature } from '../features/linear.ts'
import { stepEndFeature } from '../features/step-end.ts'
import { stepStartFeature } from '../features/step-start.ts'
import { dragFeature } from '../features/drag/index.ts'
import { interactionFeature } from '../features/interaction/index.ts'
import { linkFeature } from '../features/link/index.ts'
import { measureFeature } from '../features/measure/index.ts'
import { timeoutFeature } from '../features/timeout/index.ts'
import { springFeature } from '../features/spring/index.ts'
import { controllerFeature } from '../features/controller/index.ts'
import { layoutFeature } from '../features/layout/index.ts'
import { presenceFeature } from '../features/presence/index.ts'

/** Catalog for compiler feature discovery and edited definitions in the preview. */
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
  linkFeature,
  measureFeature,
  timeoutFeature,
  springFeature,
  controllerFeature,
  layoutFeature,
  presenceFeature,
]

export const standardFeatureScope = /* @__PURE__ */ featureScope(standardFeatures)
