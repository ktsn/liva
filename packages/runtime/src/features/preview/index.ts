import { PreviewExecution } from './preview-execution.ts'
import { PreviewInspection } from './inspection.ts'
import type { Definition } from '../../model/definition.ts'
import type { MotionFeatures } from '../../execution/motion-features.ts'
import type { Feature, FeatureAppContext, MotionContext } from '../../execution/feature.ts'
import type { MotionRuntime } from '../../execution/motion-runtime.ts'

/** Attaches a preview to one Motion and supplies the same operations directly to inspection. */
export function createPreviewFeature(selectFeatures: (definition: Definition) => MotionFeatures) {
  return {
    id: 'preview',
    setupApp(_context: FeatureAppContext) {
      return {
        setupMotion({ browser }: MotionContext) {
          const preview = new PreviewExecution(browser)

          return {
            inspect: (runtime: MotionRuntime) =>
              new PreviewInspection(runtime, browser, browser.report, selectFeatures, preview),
            endTransientPresentation: () => preview.endCompositionPreview(),
          }
        },
      }
    },
  } satisfies Feature
}
