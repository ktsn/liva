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
  private readonly owners = new Map<
    HTMLElement,
    Owner & {
      readonly capture: PresenceExecution['capturePresence']
    }
  >()
  private readonly targets = new Map<HTMLElement, Target>()

  private readonly roots: FeatureAppContext['roots']
  private readonly reconcile: () => void
  private readonly beforeRemoval: () => void

  constructor(roots: FeatureAppContext['roots'], reconcile: () => void, beforeRemoval: () => void) {
    this.roots = roots
    this.reconcile = reconcile
    this.beforeRemoval = beforeRemoval
  }

  private findRoot(target: Owner) {
    return [...this.owners].find(
      ([element, root]) =>
        this.roots.has(element) && root.owner === target.owner && sameKey(root.key, target.key),
    )
  }

  hasTarget(element: HTMLElement) {
    return this.targets.has(element)
  }

  rootFor(element: HTMLElement) {
    const target = this.targets.get(element)

    const match = target && this.findRoot(target)

    return match && this.roots.get(match[0])
  }

  registerRoot(
    root: FeatureRoot,
    key: readonly unknown[],
    capture: PresenceExecution['capturePresence'],
  ) {
    const registration = { owner: root.owner, key, capture }
    this.owners.set(root.root, registration)

    return () => {
      this.owners.delete(root.root)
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
          this.reconcile()

          return this.findRoot(target)?.[1].capture(phase, [...new Set(target.names.values())], {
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
        entry.beforeMutation = this.beforeRemoval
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
      .filter(([element]) => this.rootFor(element) === root)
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
          entry.beforeMutation = this.beforeRemoval
          entry.targets.delete(target.registration)
          queueMicrotask(() => entry.snapshots.delete(target.registration))
        }
      },
    ])
  }
}
