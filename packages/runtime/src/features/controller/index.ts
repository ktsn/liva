import { editorRuntime } from '../../execution/editor-runtime.ts'
import { controllerAddresses } from './controller-addresses.ts'
import { layerTargets } from '../../composition/layers.ts'
import { ControllersExecution } from './controllers-execution.ts'
import {
  renderControllerBindings,
  resolveControllerPresentation,
} from './controller-presentation.ts'
import { observeReceiverDeclarations } from '../../execution/receiver-declarations.ts'
import type {
  Feature,
  FeatureAppContext,
  LivePresentationInput,
  MotionContext,
} from '../../execution/feature.ts'

export const controllerFeature = {
  id: 'controller',
  ...(editorRuntime
    ? {
        bindingAddresses: ((definition, nodes) =>
          controllerAddresses(nodes, layerTargets(definition))) satisfies NonNullable<
          Feature['bindingAddresses']
        >,
        resolveCandidatePresentation({
          observeReceivers,
          definition,
          resolution,
          values,
          time,
        }: Parameters<NonNullable<Feature['resolveCandidatePresentation']>>[0]) {
          return resolveControllerPresentation(
            { observeReceivers, applyControllers: renderControllerBindings },
            definition,
            resolution,
            values,
            time,
          )
        },
      }
    : {}),
  setupApp(_context: FeatureAppContext) {
    return {
      setupMotion({ browser }: MotionContext) {
        const execution = new ControllersExecution(browser)

        return {
          configure: (definition, values) => execution.configureControllers(definition, values),
          optionalTargets: (definition) => execution.optionalControllerTargets(definition),
          preparePresentation: () => execution.terminalControls(),
          releaseBindings: (time) => execution.releaseControllers(time),
          ...(editorRuntime
            ? { onPreviewChanged: (enabled: boolean) => execution.setPreview(enabled) }
            : {}),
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
