import { featureScope } from './motion-features.ts'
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
import { dragFeature } from '../features/drag.ts'
import { interactionFeature } from '../features/interaction.ts'
import { linkFeature } from '../features/link.ts'
import { measureFeature } from '../features/measure.ts'
import { timeoutFeature } from '../features/timeout.ts'
import { springFeature } from '../features/spring.ts'
import { controllerFeature } from '../features/controller.ts'
import { layoutFeature } from '../features/layout.ts'
import { presenceFeature } from '../features/presence.ts'

/** Canonical catalog for full playback and build-time built-in discovery. */
export const standardFeatures = [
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
