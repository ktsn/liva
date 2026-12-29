import { previewUpdates } from './updates.ts'
import { getOrAdd } from '../../evaluation/map.ts'
import { isPresenceDeclaration } from '../presence/presence-calculation.ts'
import { resolveCandidateControllers } from './controller-preview.ts'
import { PreviewExecution } from './preview-execution.ts'
import { PreviewInspection } from './inspection.ts'
import {
  deriveLayers,
  presentationResolver,
  resolveFeatures,
  type MotionFeatures,
} from '../../execution/motion-features.ts'
import type {
  CandidatePresentationInput,
  Feature,
  FeatureAppContext,
  MotionContext,
} from '../../execution/feature.ts'
import type { ResolvedMotionRuntime } from '../../execution/motion-runtime.ts'

import type { ActiveTrack, BrowserExecutor } from '../../execution/browser-executor.ts'
import type { LayerResolution } from '../../composition/layers.ts'

/** Called synchronously before live playback. Receiver and track references are borrowed only for this call. */
export type PlaybackObserver = (
  inspection: PreviewInspection,
  browser: BrowserExecutor,
  previous: LayerResolution,
  effects: readonly ActiveTrack[],
  phase?: 'enter' | 'leave',
  update?: object,
) => void

/** Prepares a fixed set of candidate capabilities shared by every inspected Motion. */
export function createPreviewFeature(features: MotionFeatures, observe?: PlaybackObserver) {
  const resolved = resolveFeatures(features)
  const capabilities = {
    features: resolved,
    derive: deriveLayers(resolved),
    resolvePresentation: presentationResolver<CandidatePresentationInput>(
      resolved.some((feature) => feature.id === 'controller') ? [resolveCandidateControllers] : [],
    ),
    playback: resolved.find((feature) => feature.playback)?.playback,
  }

  return {
    id: 'preview',
    setupApp(_context: FeatureAppContext) {
      const updates = observe && previewUpdates()

      return {
        updates,
        setupMotion({ browser }: MotionContext) {
          const preview = new PreviewExecution(browser)
          browser.installPresentationSession(preview)
          const watch = updates && playbackObserver(browser)

          return {
            inspect: (runtime: ResolvedMotionRuntime) => {
              const inspection = new PreviewInspection(
                runtime,
                browser,
                browser.report,
                capabilities,
                preview,
              )
              if (watch) {
                watch((previous, effects) => {
                  try {
                    const runs = new Map<ActiveTrack['effectOwner'], ActiveTrack[]>()
                    for (const effect of effects) {
                      const owner = isPresenceDeclaration(effect.track)
                        ? effect.effectOwner
                        : undefined
                      getOrAdd(runs, owner, () => []).push(effect)
                    }

                    for (const [owner, run] of runs) {
                      const phase = owner ? (owner.retainOnDispose ? 'leave' : 'enter') : undefined
                      observe(inspection, browser, previous, run, phase, updates.current())
                    }
                  } catch (error) {
                    browser.report({ code: 'runtime.history', message: String(error), error })
                  }
                })
              }
              return inspection
            },
          }
        },
      }
    },
  } satisfies Feature
}

export { evaluateCandidate } from './candidate-evaluation.ts'

// Only live presentations select moving tracks after writes. Capture that
// selection before publication replaces the interrupted presentation.
function playbackObserver(browser: BrowserExecutor) {
  const present = browser.present.bind(browser)
  const applyPlan = browser.applyPlan.bind(browser)

  // Reinspection replaces the listener without wrapping an earlier listener.
  return (record: (previous: LayerResolution, moving: ActiveTrack[]) => void) => {
    let source: LayerResolution | undefined

    browser.present = (previous, next, values, retargets) => {
      const outer = source
      source = retargets?.size ? undefined : previous
      try {
        present(previous, next, values, retargets)
      } finally {
        source = outer
      }
    }

    browser.applyPlan = (plan, accept, effects) => {
      const previous = source
      const select = effects?.afterWrites
      if (!previous || !select) {
        applyPlan(plan, accept, effects)
        return
      }

      applyPlan(plan, accept, {
        ...effects,
        afterWrites(prepared) {
          const moving = select(prepared)
          if (moving.length) {
            record(previous, moving)
          }
          return moving
        },
      })
    }
  }
}
