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
import type { MotionRuntime } from '../../execution/motion-runtime.ts'

/** Prepares a fixed set of candidate capabilities shared by every inspected Motion. */
export function createPreviewFeature(features: MotionFeatures) {
  const resolved = resolveFeatures(features)
  const capabilities = {
    features: resolved,
    derive: deriveLayers(resolved),
    resolvePresentation: presentationResolver<CandidatePresentationInput>(
      resolved.flatMap((feature) => feature.resolveCandidatePresentation ?? []),
    ),
    playback: resolved.find((feature) => feature.playback)?.playback,
  }

  return {
    id: 'preview',
    setupApp(_context: FeatureAppContext) {
      return {
        setupMotion({ browser }: MotionContext) {
          const preview = new PreviewExecution(browser)

          return {
            inspect: (runtime: MotionRuntime) =>
              new PreviewInspection(runtime, browser, browser.report, capabilities, preview),
            endTransientPresentation: () => preview.endCompositionPreview(),
          }
        },
      }
    },
  } satisfies Feature
}
