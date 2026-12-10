import { deriveLayout } from './layout-resolution.ts'
import { LayoutExecution } from './layout-execution.ts'
import { LayoutCoordinator } from './layout-coordinator.ts'
import type {
  Feature,
  FeatureAppContext,
  MotionContext,
  MotionFeature,
} from '../../execution/feature.ts'

function setupLayoutMotion({ browser }: MotionContext) {
  const execution = new LayoutExecution(browser)

  return {
    layout: execution,
    onPresentationContextChanged: () => execution.onLayoutChange?.(),
    onInitialize: () => execution.acceptedPresentation(),
    onResolutionAccepted: () => execution.advanceRevision(),
    beforeStyleCommit: () => execution.presentationChanged(),
    afterEffectsStarted: (effects) => execution.refreshPaintSources(effects),
    aroundStyleWrite: (element, property, write) =>
      execution.writeOrdinary(element, property, write),
    beforeStyleWrite(element, property) {
      if (property === 'transform') execution.layoutTransform(element, undefined)
    },
    beforeStyleRestore: (elements) => execution.suspendLayout(elements),
    releaseGeometry: () => execution.releaseLayout(),
  } satisfies MotionFeature & { layout: LayoutExecution }
}

export const layoutFeature = {
  id: 'layout',
  derive: deriveLayout,
  setupApp(context: FeatureAppContext) {
    const report = (error: unknown) =>
      context.report({ code: 'vue.layout', message: String(error), error })
    const coordinator = new LayoutCoordinator(report)

    let pending = false
    const finish = () => {
      pending = false

      try {
        coordinator.finish()
      } catch (error) {
        report(error)
      }
    }

    return {
      dispose: () => coordinator.dispose(),
      updateTargetStyle: (element, patch) => coordinator.updateTemplateStyle(element, patch),
      setupMotion(motion: MotionContext) {
        const hooks = setupLayoutMotion(motion)

        return {
          ...hooks,
          beforeUpdateRoot(_root, afterPatch) {
            try {
              if (coordinator.begin(hooks.layout) && !pending) {
                pending = true
                afterPatch(finish)
              }
            } catch (error) {
              report(error)
              throw error
            }
          },
          bindRoot() {
            const unregister = coordinator.register(hooks.layout)

            return () => {
              try {
                unregister()
              } catch (error) {
                context.report({ code: 'vue.layout-disposal', message: String(error), error })
              }
            }
          },
        }
      },
    }
  },
} satisfies Feature
