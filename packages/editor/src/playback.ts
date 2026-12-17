import { ref, type ComputedRef } from 'vue'
import type { EditorController } from './controller.ts'

function prefersReducedMotion() {
  // WebKit can defer updating an existing MediaQueryList until after the frame.
  return matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Drives one inspected timeline in milliseconds. The form prepares the preview
 * and stops playback when it invalidates the preview or disposes the form.
 */
export function usePlayback(
  controller: EditorController,
  duration: ComputedRef<number>,
  prepare: () => Promise<boolean>,
) {
  const time = ref(0)
  const playing = ref(false)
  const speed = ref(controller.playbackSpeed)
  const loop = ref(controller.playbackLoop)
  let anchorMs = 0
  let positionMs = 0
  let frameId = 0

  function stop() {
    playing.value = false
    cancelAnimationFrame(frameId)
  }

  async function seek(value: number) {
    stop()
    time.value = Math.max(0, Math.min(duration.value, value))

    if (!controller.previewActive) {
      await prepare()
    }

    controller.seek(time.value)
  }

  async function play() {
    if (playing.value) {
      stop()
      return
    }

    if (time.value >= duration.value) {
      time.value = 0
    }

    if (!controller.previewActive && !(await prepare())) {
      return
    }

    if (duration.value === 0 || prefersReducedMotion()) {
      await seek(duration.value)
      return
    }

    playing.value = true
    anchor(performance.now())
    frameId = requestAnimationFrame(tick)
  }

  function anchor(nowMs: number) {
    anchorMs = nowMs
    positionMs = time.value
  }

  function advance(nowMs: number) {
    // A RAF timestamp can precede a preference change in the same frame.
    const elapsedMs = Math.max(0, nowMs - anchorMs)
    const position = positionMs + elapsedMs * speed.value
    const end = duration.value
    const repeat = loop.value && end > 0
    const reduced = prefersReducedMotion()

    time.value = reduced ? end : repeat ? position % end : Math.min(end, position)
    controller.seek(time.value)

    return !reduced && (repeat || time.value < end)
  }

  function tick(nowMs: number) {
    /* v8 ignore if -- @preserve: stop and controller notifications cancel scheduled frames synchronously; this only guards an already queued browser callback. */
    if (!playing.value || !controller.previewActive) {
      stop()
      return
    }

    if (advance(nowMs)) {
      frameId = requestAnimationFrame(tick)
    } else {
      stop()
    }
  }

  function setPreferences(nextSpeed: number, nextLoop: boolean) {
    if (playing.value) {
      // Settle the interval under the old preferences before starting the next one.
      const nowMs = performance.now()
      advance(nowMs)
      anchor(nowMs)
    }

    speed.value = nextSpeed
    loop.value = nextLoop
    controller.setPlaybackPreferences(nextSpeed, nextLoop)
  }

  return { time, playing, speed, loop, stop, seek, play, setPreferences }
}
