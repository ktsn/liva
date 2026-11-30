import { BrowserExecutor } from './browser-executor.ts'
import { layoutFeature } from '../features/layout/index.ts'
import { presenceFeature } from '../features/presence/index.ts'
import { reactiveFeature } from '../features/reactive/index.ts'
import { fullMotionFeatures } from './full.ts'
import { installMotionFeatures } from './motion-features.ts'
import type { MotionContext, MotionFeature } from './feature.ts'
import type { RuntimeDiagnostic } from './execution-contracts.ts'
import type { PreviewExecution } from '../features/preview/preview-execution.ts'
import type { SourceConnection } from '../evaluation/reactive-value.ts'

/** Standalone browser assembly for hand-authored definitions. */
export class PresentationExecutor extends BrowserExecutor {
  readonly layout
  readonly capturePresence
  readonly sources
  private readonly installedHooks: MotionFeature[]
  private inspectionPreview?: PreviewExecution

  get motionHooks(): readonly MotionFeature[] {
    return this.installedHooks
  }

  constructor(
    report: (diagnostic: RuntimeDiagnostic) => void,
    setupMotion?: (context: MotionContext) => MotionFeature,
  ) {
    super(report)
    const context = { browser: this }
    const layout = layoutFeature.setupApp().setupMotion(context)
    const presence = presenceFeature.setupApp().setupMotion(context)
    const reactive = reactiveFeature.setupApp().setupMotion(context)

    this.layout = layout.layout
    this.capturePresence = presence.capture
    this.sources = reactive.sources

    // The standalone façade exposes a few typed handles. Keep their state shared
    // with the hooks installed by the same catalog and ordering as the Vue host.
    const provided = new Map<string, MotionFeature>([
      [layoutFeature.id, layout],
      [presenceFeature.id, presence],
      [reactiveFeature.id, reactive],
    ])

    try {
      this.installedHooks = installMotionFeatures(this, fullMotionFeatures, (feature) => {
        const hooks = provided.get(feature.id)

        return hooks ? { setupMotion: () => hooks } : feature.setupApp?.()
      })

      const additional = setupMotion?.(context)
      if (additional) this.installedHooks.push(additional)
    } catch (error) {
      try {
        this.dispose()
      } catch (cleanupError) {
        // eslint-disable-next-line preserve-caught-error -- errors retains both failures and cause preserves setup.
        throw new AggregateError([error, cleanupError], 'Could not set up browser execution', {
          cause: error,
        })
      }

      throw error
    }
  }

  /** Forwards standalone source subscriptions to this executor's receiver owner. */
  readonly connectSource: SourceConnection = (source, publish) =>
    this.sources.connectSource(source, publish)

  /** Releases the receiver-local source subscriptions owned by this standalone executor. */
  disconnectBindings() {
    this.sources.disconnectBindings()
  }

  /** Standalone layout participants use the same revision and writes as the Layout Feature. */
  get layoutRevision() {
    return this.layout.layoutRevision
  }

  get onLayoutChange() {
    return this.layout.onLayoutChange
  }

  set onLayoutChange(listener) {
    this.layout.onLayoutChange = listener
  }

  layoutCandidates(...args: Parameters<PresentationExecutor['layout']['layoutCandidates']>) {
    return this.layout.layoutCandidates(...args)
  }

  layoutTransform(...args: Parameters<PresentationExecutor['layout']['layoutTransform']>) {
    this.layout.layoutTransform(...args)
  }

  layoutStyleObservation(
    ...args: Parameters<PresentationExecutor['layout']['layoutStyleObservation']>
  ) {
    return this.layout.layoutStyleObservation(...args)
  }

  layoutMeasure(...args: Parameters<PresentationExecutor['layout']['layoutMeasure']>) {
    return this.layout.layoutMeasure(...args)
  }

  layoutCleanup() {
    this.layout.layoutCleanup()
  }

  endCompositionPreview() {
    this.endTransientPresentation()
  }

  /** An explicitly constructed inspector can attach a shared standalone preview. */
  enableInspectionPreview(create: (executor: PresentationExecutor) => PreviewExecution) {
    if (!this.inspectionPreview) {
      const preview = create(this)
      this.inspectionPreview = preview
      this.installedHooks.push({ endTransientPresentation: () => preview.endCompositionPreview() })
    }

    return this.inspectionPreview
  }
}
