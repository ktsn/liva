import { Runtime } from '../../execution/runtime.ts'
import type { BrowserExecutor } from '../../execution/browser-executor.ts'
import { PresentationExecutor } from '../../execution/presentation-executor.ts'
import { createPreviewFeature } from '../../features/preview/index.ts'
import type { Definition } from '../../model/definition.ts'
import type { RuntimeDiagnostic } from '../../execution/execution-contracts.ts'

/** Test setup exposes actual role participants; tests call replacement APIs directly. */
export function assembleRuntime(
  definition: Definition,
  inputs: Readonly<Record<string, unknown>> = {},
  report: (diagnostic: RuntimeDiagnostic) => void = console.warn,
) {
  const preview = createPreviewFeature().setupApp()
  const executor = new PresentationExecutor(report, (context) => preview.setupMotion(context))
  let runtime: Runtime | undefined

  try {
    runtime = new Runtime(executor, definition, inputs, report)
    executor.attach(runtime.environment)
  } catch (error) {
    try {
      if (runtime) runtime.dispose()
      else executor.dispose()
    } catch (cleanupError) {
      report({
        code: 'test.initialization-cleanup',
        message: String(cleanupError),
        error: cleanupError,
      })
    }

    throw error
  }

  const inspection = executor.motionHooks
    .find((hook) => typeof hook.inspect === 'function')
    ?.inspect?.(runtime)
  if (!inspection) throw new Error('Expected the preview feature to provide inspection')

  return { runtime, executor, inspection }
}

export type RuntimeAssembly = ReturnType<typeof assembleRuntime>

/**
 * Internal native-effect observation for browser behavior assertions. Product APIs
 * deliberately expose only scoped preview operations. Preserve the executor's
 * native ordering and preview selection without adding a public Animation view.
 */
export function nativeEffects(executor: BrowserExecutor): readonly Animation[] {
  const active: unknown = Reflect.get(executor, 'active')
  const mode: unknown = Reflect.get(executor, 'presentationMode')

  if (!Array.isArray(active)) throw new Error('Expected executor effect registry')

  return active
    .filter((entry: { preview: boolean }) => mode !== 'preview' || entry.preview)
    .map((entry: { animation: Animation }) => entry.animation)
}
