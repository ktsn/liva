import type { Timing } from '../model/definition.ts'
import type { RenderedFrame } from '../model/presentation.ts'
import type { MotionSample, SpringObservation } from './motion-history.ts'

export type SpringTiming = Exclude<Timing, { kind: 'tween' }>

export interface SpringTrajectory {
  readonly durationMs: number
  /** Keyframes with normalized offsets in [0, 1], including the exact end value. */
  readonly samples: readonly { readonly time: number; readonly value: readonly number[] }[]
  /** Samples the analytic trajectory in elapsed milliseconds, with velocity in units/ms. */
  readonly sample: (milliseconds: number) => MotionSample
}

export interface SpringPropertyMotion extends SpringTrajectory {
  readonly frames: readonly RenderedFrame[]
}

/** Supplies spring timing, property frames and numeric trajectories to playback planners. */
export interface SpringPlayback {
  readonly timing: (timing: SpringTiming) => {
    durationMs: number
    easing: string
    /** The piecewise-linear CSS easing, in normalized time and progress. */
    samples: readonly { time: number; value: number }[]
  }
  /** Returns undefined when the caller should use scalar timing for the track. */
  readonly frames: (
    property: string,
    timing: SpringTiming,
    endpointOnly: boolean,
    observation: SpringObservation,
  ) => SpringPropertyMotion | undefined
  /** Takes equally sized vectors and velocities in canonical units per millisecond. */
  readonly trajectory: (
    timing: SpringTiming,
    start: readonly number[],
    end: readonly number[],
    velocity: readonly number[],
  ) => SpringTrajectory
}
