import { ControllersExecution } from './controllers-execution.ts'
import { resolveControllerPresentation } from './controller-presentation.ts'
import { observeReceiverDeclarations } from '../../execution/receiver-declarations.ts'
import type {
  Feature,
  FeatureAppContext,
  LivePresentationInput,
  MotionContext,
} from '../../execution/feature.ts'

export const controllerFeature = {
  id: 'controller',
  setupApp(_context: FeatureAppContext) {
    return {
      setupMotion({ browser }: MotionContext) {
        const execution = new ControllersExecution(browser)

        return {
          localSources: execution.localSources,
          configure: (definition, values) => execution.configureControllers(definition, values),
          optionalTargets: (definition) => execution.optionalControllerTargets(definition),
          preparePresentation: () => execution.terminalControls(),
          releaseBindings: (time) => execution.releaseControllers(time),
          dispose: () => execution.clear(),
          resolvePresentation({ definition, resolution, values, time }: LivePresentationInput) {
            return resolveControllerPresentation(
              {
                releaseControllers: (at) => execution.releaseControllers(at),
                observeReceivers: (next, targets) =>
                  observeReceiverDeclarations(
                    browser,
                    next,
                    targets,
                    browser.presentationLayers(browser.layerResolution, next, values),
                  ),
                applyControllers: (bindings, inputs, at) =>
                  execution.applyControllers(bindings, inputs, at),
              },
              definition,
              resolution,
              values,
              time,
            )
          },
        } satisfies import('../../execution/feature.ts').MotionFeature
      },
    }
  },
} satisfies Feature
