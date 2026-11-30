export type PresencePhase = 'enter' | 'leave'
export type PresenceResult = 'completed' | 'superseded' | 'owner-teardown' | 'failed'

export const presenceCaptureIdentity: unique symbol = /* @__PURE__ */ Symbol('presence-capture')

/** Identifies captured work while its receivers, tracks and inputs stay with the executor. */
export interface PresenceCapture {
  readonly [presenceCaptureIdentity]: true
}

export interface PresenceTarget {
  /** Captures the current presentation for this phase, including a running session if interrupted. */
  capture(phase: PresencePhase, interrupted: boolean): PresenceCapture | undefined
}

/** Host entry passed with a compiled target so Presence can register and retain its captures. */
export interface PresenceBindingEntry {
  beforeMutation?: () => void
  readonly targets: Set<PresenceTarget>
  readonly snapshots: Map<PresenceTarget, PresenceCapture>
  /** Whether the host entry still owns a session, including interruption during removal. */
  readonly hasSession: boolean
}
