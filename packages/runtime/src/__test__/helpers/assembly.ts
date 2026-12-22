import { MotionRuntime } from '../../execution/motion-runtime.ts'
import { BrowserExecutor } from '../../execution/browser-executor.ts'
import { installMotionFeatures } from '../../execution/motion-features.ts'
import { layoutFeature } from '../../features/layout/index.ts'
import { presenceFeature } from '../../features/presence/index.ts'
import * as builtins from './builtins.ts'
import { createPreviewFeature, type PlaybackObserver } from '../../features/preview/index.ts'
import type { Definition } from '../../model/definition.ts'
import type { RuntimeDiagnostic } from '../../execution/execution-contracts.ts'
import type { AppFeature, FeatureAppContext } from '../../execution/feature.ts'

/** Direct executor tests bind receivers and drive DOM updates themselves. */
export function testAppContext(
  report: FeatureAppContext['report'] = console.warn,
): FeatureAppContext {
  return {
    roots: new Map(),
    reconcile: () => {},
    report,
  }
}

/** Assembles the production hooks for direct browser tests. */
export function assembleRuntime(
  definition: Definition,
  inputs: Readonly<Record<string, unknown>> = {},
  report: (diagnostic: RuntimeDiagnostic) => void = console.warn,
  observe?: PlaybackObserver,
) {
  const app = testAppContext(report)
  const features = builtins.testMotionFeatures(
    (...args) => builtins.callBuiltin(...args),
    ['resource', 'testSource'],
  )
  const preview = createPreviewFeature(features, observe)
  const executor = new BrowserExecutor(report)
  const motion = { browser: executor }
  const layout = layoutFeature.setupApp(app).setupMotion(motion)
  const presence = presenceFeature.setupApp(app).setupMotion(motion)
  const prepared = new Map<string, AppFeature>([
    [layoutFeature.id, { setupMotion: () => layout }],
    [presenceFeature.id, { setupMotion: () => presence }],
  ])
  let runtime: MotionRuntime | undefined

  try {
    const installed = [...features, preview]
    const hooks = installMotionFeatures(
      executor,
      installed,
      (feature) => prepared.get(feature.id) ?? feature.setupApp?.(app),
    )
    runtime = new MotionRuntime(executor, definition, inputs, report, installed, hooks)
    executor.attach(runtime.environment)

    const inspection = hooks.find((hook) => typeof hook.inspect === 'function')?.inspect?.(runtime)

    if (!inspection) {
      throw new Error('Expected the preview feature to provide inspection')
    }

    return {
      runtime,
      executor,
      inspection,
      layout: layout.layout,
      capturePresence: presence.capture,
    }
  } catch (error) {
    try {
      if (runtime) {
        runtime.dispose()
      } else {
        executor.dispose()
      }
    } catch (cleanupError) {
      report({
        code: 'test.initialization-cleanup',
        message: String(cleanupError),
        error: cleanupError,
      })
    }

    throw error
  }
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

  if (!Array.isArray(active)) {
    throw new Error('Expected executor effect registry')
  }

  return active
    .filter((entry: { preview: boolean }) => mode !== 'preview' || entry.preview)
    .map((entry: { animation: Animation }) => entry.animation)
}
