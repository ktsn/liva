import { editorRuntime } from '../../execution/editor-runtime.ts'
import { resolveLayoutConfigurations, deriveLayout } from './layout-resolution.ts'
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
    beforeStyleRestore: (elements) => execution.suspendForRestore(elements),
    releaseGeometry: () => execution.releaseLayout(),
  } satisfies MotionFeature & { layout: LayoutExecution }
}

export const layoutFeature = {
  id: 'layout',
  derive: deriveLayout,
  ...(editorRuntime
    ? {
        derivePersistent: (({ definition, values, composition }) => ({
          layout: resolveLayoutConfigurations(definition, values, composition),
        })) satisfies NonNullable<Feature['derivePersistent']>,
      }
    : {}),
  setupApp(context: FeatureAppContext) {
    const report = (error: unknown) =>
      context.report({ code: 'vue.layout', message: String(error), error })
    const coordinator = new LayoutCoordinator(report)

    return {
      beforeDomMutation(reason) {
        try {
          coordinator.begin()
        } catch (error) {
          report(error)

          if (reason === 'host-update') throw error
        }
      },
      afterDomMutation() {
        try {
          context.reconcile()
          coordinator.finish()
        } catch (error) {
          report(error)
        }
      },
      dispose: () => coordinator.dispose(),
      setupMotion(motion: MotionContext) {
        const hooks = setupLayoutMotion(motion)

        return {
          ...hooks,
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
