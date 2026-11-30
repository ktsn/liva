import type { PresenceOperation } from './presence-operation.ts'
import type {
  PresenceBindingEntry,
  PresenceCapture,
  PresencePhase,
  PresenceTarget,
} from '../../execution/presence-contracts.ts'

export class PresenceEntry implements PresenceBindingEntry {
  element?: HTMLElement
  beforeMutation?: () => void
  readonly targets = new Set<PresenceTarget>()
  readonly snapshots = new Map<PresenceTarget, PresenceCapture>()
  session?: PresenceOperation
  leaving = false

  get hasSession() {
    return this.session !== undefined
  }

  capture(phase: PresencePhase) {
    const work = [...this.targets].flatMap((target) => {
      const capture = target.capture(phase, this.hasSession)

      return capture ? [capture] : []
    })

    if (phase === 'leave') work.push(...this.snapshots.values())
    this.snapshots.clear()
    return work
  }

  cancel(reason: 'superseded' | 'owner-teardown') {
    this.session?.cancel(reason)
    this.session = undefined
  }

  dispose() {
    this.cancel('owner-teardown')
    this.targets.clear()
    this.snapshots.clear()
    this.element = undefined
    this.beforeMutation = undefined
  }
}
