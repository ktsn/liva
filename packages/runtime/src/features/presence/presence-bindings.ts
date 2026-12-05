import { releaseResources } from '../../evaluation/resource-cleanup.ts'
import type { FeatureAppContext, FeatureRoot, FeatureTarget } from '../../execution/feature.ts'
import type { PresenceBindingEntry, PresenceTarget } from '../../execution/presence-contracts.ts'
import type { PresenceExecution } from './presence-execution.ts'

interface Owner {
  readonly owner: object
  readonly key: readonly unknown[]
}

interface Target extends Owner {
  readonly names: Map<symbol, string>
  readonly entries: readonly PresenceBindingEntry[]
  readonly registration: PresenceTarget
}

function sameKey(a: readonly unknown[], b: readonly unknown[]) {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/** Associates compiled routes with their physical root and retains departing target snapshots. */
export class PresenceBindings {
  readonly #captures = new WeakMap<FeatureRoot, PresenceExecution['capturePresence']>()
  private readonly targets = new Map<HTMLElement, Target>()

  private readonly roots: FeatureAppContext['roots']
  readonly #reconcile: () => void
  readonly #beforeRemoval: () => void

  constructor(roots: FeatureAppContext['roots'], reconcile: () => void, beforeRemoval: () => void) {
    this.roots = roots
    this.#reconcile = reconcile
    this.#beforeRemoval = beforeRemoval
  }

  #findRoot(target: Owner) {
    return [...this.roots.values()].find(
      (root) =>
        this.#captures.has(root) &&
        root.owner === target.owner &&
        root.routeKey !== undefined &&
        sameKey(root.routeKey, target.key),
    )
  }

  resolveRoot(element: HTMLElement) {
    const target = this.targets.get(element)
    return target && { root: this.#findRoot(target) }
  }

  registerRoot(root: FeatureRoot, capture: PresenceExecution['capturePresence']) {
    this.#captures.set(root, capture)
    return () => {
      this.#captures.delete(root)
    }
  }

  registerTarget({ element, owner, name, routeKey, entries }: FeatureTarget) {
    if (routeKey === undefined || !entries) return undefined

    const existing = this.targets.get(element)

    const target: Target = existing ?? {
      owner,
      names: new Map(),
      key: routeKey,
      entries,
      registration: {
        capture: (phase, interrupted) => {
          this.#reconcile()

          const root = this.#findRoot(target)
          const capture = root && this.#captures.get(root)
          return capture?.(phase, [...new Set(target.names.values())], {
            element,
            interrupted,
          })
        },
      },
    }
    // Each directive owns its alias independently, including a failed rebind.
    const alias = Symbol()
    target.names.set(alias, name)

    if (!existing) {
      this.targets.set(element, target)

      for (const entry of target.entries) {
        entry.beforeMutation = this.#beforeRemoval
        entry.targets.add(target.registration)
      }
    }

    return () => {
      target.names.delete(alias)
      if (target.names.size > 0) return

      this.targets.delete(element)

      for (const entry of target.entries) entry.targets.delete(target.registration)
    }
  }

  departingTargets(root: FeatureRoot) {
    return [...this.targets]
      .filter(([element]) => this.resolveRoot(element)?.root === root)
      .map(
        ([element]) =>
          () =>
            this.snapshotTarget(element),
      )
  }

  snapshotTarget(element: HTMLElement) {
    const target = this.targets.get(element)

    if (!target) return

    // A failed observation cannot leave the target registered with retained entries.
    releaseResources([
      () => {
        const work = target.registration.capture(
          'leave',
          target.entries.some((entry) => entry.hasSession),
        )

        for (const entry of target.entries) {
          if (work && !entry.snapshots.has(target.registration))
            entry.snapshots.set(target.registration, work)
        }
      },
      () => {
        for (const entry of target.entries) {
          entry.beforeMutation = this.#beforeRemoval
          entry.targets.delete(target.registration)
          queueMicrotask(() => entry.snapshots.delete(target.registration))
        }
      },
    ])
  }
}
