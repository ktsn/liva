import { PreviewExecution } from '../execution/preview-execution.ts'
import { RuntimeInspection, standalonePreview } from '../execution/inspection.ts'
import type { Definition } from '../model/definition.ts'
import type { MotionFeatures } from '../execution/motion-features.ts'
import type { Feature, MotionContext } from '../execution/feature.ts'
import type { MotionRuntime } from '../execution/motion-runtime.ts'

/** Attaches a preview to one Motion and supplies the same operations directly to inspection. */
export function createPreviewFeature(selectFeatures?: (definition: Definition) => MotionFeatures) {
  return {
    id: 'preview',
    setupApp() {
      return {
        setupMotion({ browser }: MotionContext) {
          const standalone = standalonePreview(browser)
          const preview = standalone ?? new PreviewExecution(browser)

          return {
            inspect: (runtime: MotionRuntime) =>
              new RuntimeInspection(runtime, browser, browser.report, selectFeatures, preview),
            ...(standalone
              ? {}
              : { endTransientPresentation: () => preview.endCompositionPreview() }),
          }
        },
      }
    },
  } satisfies Feature
}
