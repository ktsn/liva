import { releaseResources } from '../evaluation/resource-cleanup.ts'
import { registerLayoutAnimation } from '../layout/geometry-animations.ts'
import type { MotionHistory } from '../motion/motion-history.ts'
import type { ActiveTrack } from './browser-executor.ts'
import type { RuntimeDiagnostic } from './execution-contracts.ts'

/** Tracks published effects, including previews whose playback belongs to the preview session. */
export class NativeEffects {
  active: ActiveTrack[] = []
  readonly #disposalAnimations = new Set<Animation>()
  readonly #motion: MotionHistory

  constructor(motion: MotionHistory) {
    this.#motion = motion
  }

  publish(prepared: readonly ActiveTrack[]) {
    this.active.push(...prepared)
  }

  /** Detaches native handles from active ownership before any callback may observe them. */
  take(select: (entry: ActiveTrack) => boolean): ActiveTrack[] {
    const removed: ActiveTrack[] = []
    const retained = this.active.filter((entry) => {
      if (!select(entry)) {
        return true
      }

      removed.push(entry)
      return false
    })

    this.active = retained

    return removed
  }

  /** Transfer completion obligations before cancelling the detached handles. */
  replace(replaced: readonly ActiveTrack[], prepared: readonly ActiveTrack[]) {
    const groups = new Set(
      [...replaced, ...prepared].flatMap((entry) => (entry.effectOwner ? [entry.effectOwner] : [])),
    )

    for (const owner of groups) {
      owner.replaceEffects(
        replaced.filter((entry) => entry.effectOwner === owner).map(({ id }) => id),
        prepared.filter((entry) => entry.effectOwner === owner).map(({ id }) => id),
      )
    }

    for (const entry of replaced) {
      entry.animation.cancel()
    }
  }

  /** Only live entries observe native completion. A preview may reuse a native handle,
   * so the published entry itself identifies the lifetime of each callback. */
  start(
    prepared: readonly ActiveTrack[],
    finish: (entry: ActiveTrack) => void,
    report: (diagnostic: RuntimeDiagnostic) => void,
    interrupted: () => void,
  ) {
    for (const entry of prepared) {
      const { animation, element, track, trajectory } = entry
      animation.play()
      const untrack = registerLayoutAnimation(element, track.property, animation)
      this.#motion.register(element, track.property, animation, trajectory)

      const settle = (failure?: { error: unknown }) => {
        untrack?.()

        if (!this.active.includes(entry)) {
          return
        }

        if (!failure) {
          finish(entry)
          return
        }

        const { error } = failure

        if (entry.effectOwner) {
          entry.effectOwner.fail(error)
          return
        }

        this.active = this.active.filter((item) => item !== entry)
        interrupted()
        report({ code: 'runtime.animation', message: String(error), error })
      }

      void animation.finished
        .then(
          () => settle(),
          (error) => settle({ error }),
        )
        // Reconciliation can detach the entry before a write fails. Never suppress
        // that failure as an expected rejection of a retired animation.
        .catch((error) => {
          if (entry.effectOwner && !entry.effectOwner.isFinished) {
            entry.effectOwner.fail(error)
          } else {
            report({ code: 'runtime.animation', message: String(error), error })
          }
        })
    }
  }

  /** A normal reset keeps the original registry if native cancellation throws. */
  cancel(cancelEnter: boolean) {
    const retained = this.active.filter(
      (entry) => entry.effectOwner && (!cancelEnter || entry.effectOwner.retainOnDispose),
    )

    for (const entry of this.active) {
      if (!retained.includes(entry)) {
        entry.animation.cancel()
      }
    }

    this.active = retained

    return retained
  }

  dispose(retainMotion: (entry: ActiveTrack) => void) {
    // Native cancellation may notify synchronously. Retire live entries before
    // attempting it, while retaining failed handles for a later Executor retry.
    const ending = this.take((entry) => !entry.effectOwner?.retainOnDispose)
    const pending = [...this.#disposalAnimations]

    for (const entry of ending) {
      this.#disposalAnimations.add(entry.animation)
    }

    const cancel = (animation: Animation) => () => {
      animation.cancel()
      this.#disposalAnimations.delete(animation)
    }

    releaseResources([
      ...ending.flatMap((entry) => [() => retainMotion(entry), cancel(entry.animation)]),
      ...pending.map(cancel),
    ])
  }
}
