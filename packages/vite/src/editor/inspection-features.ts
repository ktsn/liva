import type { Definition, MotionFeatures } from '@liva/runtime/core'
import { fullMotionFeatures } from '@liva/runtime/internal'
import { motionFeatures, selectedFeatures } from '../features.ts'

/** Resolve the edited IR before the runtime evaluates any let or timing expression. */
export function inspectionFeatures(definition: Definition): MotionFeatures {
  const selected = new Set(selectedFeatures(motionFeatures(definition)).map(({ id }) => id))

  return fullMotionFeatures.filter((feature) => selected.has(feature.id))
}
