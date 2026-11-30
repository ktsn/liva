import type { PresenceOperation, PresenceCapture } from './presence-operation.ts'

export interface PresenceTarget {
  capture(phase: 'enter' | 'leave', interrupted: boolean): PresenceCapture | undefined
}

export class PresenceEntry {
  element?: HTMLElement
  beforeMutation?: () => void
  readonly targets = new Set<PresenceTarget>()
  readonly snapshots = new Map<PresenceTarget, PresenceCapture>()
  session?: PresenceOperation
  leaving = false

  capture(phase: 'enter' | 'leave') {
    const work = [...this.targets].flatMap((target) => {
      const capture = target.capture(phase, this.session !== undefined)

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
