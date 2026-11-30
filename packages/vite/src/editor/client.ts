import { createPreviewFeature } from '@liva/runtime/features/preview'
import { fullMotionFeatures } from '@liva/runtime/internal'
import { inspectionFeatures } from './inspection-features.ts'
import type { InstanceBinding } from '@liva/vue/runtime'
import { createCompiledLivaPlugin, registerPresence } from '@liva/vue/compiled'
import type { RuntimeInspection } from '@liva/runtime'
import type { Edit } from './communication/protocol.ts'
import { createEditorTransport, subscribeToEditorEvents } from './communication/client.ts'
import { EditorController } from './controller.ts'
import { mountEditor } from './ui.ts'

function hasInspection(
  binding: InstanceBinding,
): binding is InstanceBinding & { readonly inspection: RuntimeInspection } {
  return binding.inspection !== undefined
}

/** The consuming dev server provides the session token and the virtual module's HMR context. */
export function createDevPlugin(token: string, hot: ImportMeta['hot']) {
  const controller = new EditorController(createEditorTransport(token))
  const unmount = mountEditor(controller)
  const unsubscribe = subscribeToEditorEvents(hot, {
    sourceChanged: (sourceId) => controller.sourceChanged(sourceId),
    diagnostics: (sourceId, message) => controller.reportSourceDiagnostics(sourceId, message),
  })
  hot?.dispose(() => {
    unsubscribe()
    unmount()
  })

  Object.assign(window, { __LIVA_EDITOR__: controller })

  return createCompiledLivaPlugin({
    defaults: fullMotionFeatures,
    features: [createPreviewFeature(inspectionFeatures)],
    registerAssets: registerPresence,
    source: (component) => component.livaSource,
    observe: (event, binding) => {
      /* v8 ignore else -- @preserve: This adapter supplies both the observer and its inspection. */
      if (hasInspection(binding)) controller.observe(event, binding)
    },
    onDiagnostic: (diagnostic) => controller.report(diagnostic.message),
  })
}

export type { Edit }
