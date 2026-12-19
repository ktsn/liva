import { PresenceExecution } from './presence-execution.ts'
import { PresenceBindings } from './presence-bindings.ts'
import { releaseResources } from '../../evaluation/resource-cleanup.ts'
import type { FeatureAppContext, FeatureRoot, MotionContext } from '../../execution/feature.ts'
import { orderedResolution } from '../../execution/presentation-planner.ts'
import type { Feature } from '../../execution/feature.ts'

function setupPresenceMotion({ browser }: MotionContext) {
  const execution = new PresenceExecution(browser)
  const capture: PresenceExecution['capturePresence'] = (phase, names, options) =>
    execution.capturePresence(phase, names, options)

  return {
    capture,
    allowsIncompleteBindings: (definition) => execution.supports(definition),
    retainedBindings: () =>
      [...execution.members()].flatMap(({ work }) =>
        work.map(({ receiver, track }) => ({ receiver, target: track.target })),
      ),
    hasRetainedPresentation: () => execution.hasOperations,
    ownsStyle: (element, property) => execution.lifecycleOwns(element, property),
    controllerFallbacks: (next) => execution.controllerFallbacks(next),
    validateUpdate: ({ previous, next, values }) =>
      execution.validatePresence(previous, orderedResolution(next, browser.definition), values),
    planPresentation: (input) => execution.plan(input),
    effectOwner: (receiver, property) => execution.effectOwnerFor(receiver, property),
    cancelTransientEffects: (reason) => execution.cancelEnterSessions(reason),
  } satisfies import('../../execution/feature.ts').MotionFeature & {
    capture: PresenceExecution['capturePresence']
  }
}

export const presenceFeature = {
  id: 'presence',
  bindTargets: true,
  setupApp(context: FeatureAppContext) {
    const bindings = new PresenceBindings(context.roots, context.reconcile)

    return {
      bindTarget: (target) => bindings.registerTarget(target),
      resolveRoot: (element) => bindings.resolveRoot(element),
      beforeUnbindTarget: (element) => bindings.snapshotTarget(element),
      setupMotion(motion: MotionContext) {
        const hooks = setupPresenceMotion(motion)

        return {
          ...hooks,
          bindRoot(root: FeatureRoot) {
            if (root.routeKey === undefined) {
              return undefined
            }

            return bindings.registerRoot(root, hooks.capture)
          },
          beforeUnbindRoot(root: FeatureRoot) {
            releaseResources(bindings.departingTargets(root))
          },
        }
      },
    }
  },
} satisfies Feature
