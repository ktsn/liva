import { createPreviewFeature } from '@liva-ui/runtime/features/preview'
import { standardFeatures } from '@liva-ui/runtime/internal'
import { createCompiledLivaPlugin, type InstanceBinding } from '@liva-ui/vue/compiled'
import type { RuntimeInspection } from '@liva-ui/runtime'
import type { Edit } from './communication/protocol.ts'
import { createEditorTransport, subscribeToEditorEvents } from './communication/client.ts'
import { EditorController } from './controller.ts'

declare global {
  interface Window {
    __LIVA_EDITOR__?: EditorController
  }
}

function hasInspection(
  binding: InstanceBinding,
): binding is InstanceBinding & { readonly inspection: RuntimeInspection } {
  return binding.inspection !== undefined
}

/** The consuming dev server provides the session token and the virtual module's HMR context. */
export function createDevPlugin(token: string, hot: ImportMeta['hot']) {
  const controller = new EditorController(createEditorTransport(token))
  const unsubscribe = subscribeToEditorEvents(hot, {
    sourceChanged: (sourceId) => controller.sourceChanged(sourceId),
    diagnostics: (sourceId, message) => controller.reportSourceDiagnostics(sourceId, message),
  })
  hot?.dispose(() => {
    unsubscribe()
    controller.endPreview()
    delete window.__LIVA_EDITOR__
    window.frameElement?.dispatchEvent(new Event('liva-connect'))
  })

  window.__LIVA_EDITOR__ = controller
  window.frameElement?.dispatchEvent(new Event('liva-connect'))

  return createCompiledLivaPlugin({
    features: [createPreviewFeature(standardFeatures, controller.record)],
    source: (component) => component.livaSource,
    observe: (event, binding) => {
      /* v8 ignore else -- @preserve: This adapter supplies both the observer and its inspection. */
      if (hasInspection(binding)) {
        controller.observe(event, binding)
      }
    },
    onDiagnostic: (diagnostic) => controller.report(diagnostic.message),
  })
}

export type { Edit }
