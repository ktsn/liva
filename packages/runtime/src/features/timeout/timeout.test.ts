import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { ReactiveNotification } from '../../evaluation/events.ts'
import { EvaluationFixture } from '../reactive/__test__/evaluation.ts'
import { timeout } from './timeout.ts'

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }))
afterEach(() => vi.useRealTimers())

function setup(duration: number) {
  const graph = new EvaluationFixture(
    [
      {
        name: 'timer',
        initializer: {
          kind: 'call',
          function: 'timeout',
          arguments: [{ name: 'duration', value: { kind: 'reference', path: ['duration'] } }],
        },
      },
      {
        name: 'event',
        initializer: { kind: 'reference', path: ['timer', 'elapsed'] },
      },
    ],
    { duration },
  )
  const publish = vi.fn<(notification?: ReactiveNotification) => void>()
  const update = (next: number) => graph.evaluate({ duration: next }).event
  const bind = () => graph.bind(new Map(), publish)[0]

  return { graph, publish, update, bind }
}

describe('timeout', () => {
  it('starts at activation and preserves the deadline and expiry across unchanged updates', () => {
    const { graph, publish, update, bind } = setup(100)
    const event = update(100)

    vi.advanceTimersByTime(200)
    bind()
    vi.advanceTimersByTime(99)
    update(100)

    expect(publish).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    update(100)
    vi.advanceTimersByTime(100)

    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish.mock.calls[0][0]?.event).toBe(event)

    graph.dispose()
  })

  it('invalidates pending delivery on target replacement and never rearms an expired call', () => {
    const { graph, publish, bind } = setup(100)
    const disconnect = bind()

    vi.advanceTimersByTime(80)
    disconnect()
    const release = bind()
    vi.advanceTimersByTime(20)

    expect(publish).not.toHaveBeenCalled()

    vi.advanceTimersByTime(80)

    expect(publish).toHaveBeenCalledTimes(1)

    release()
    bind()
    vi.advanceTimersByTime(100)

    expect(publish).toHaveBeenCalledTimes(1)

    graph.dispose()
  })

  it('restarts on duration changes before and after expiry', () => {
    const { graph, publish, update, bind } = setup(100)
    bind()

    vi.advanceTimersByTime(80)
    const first = update(200)
    vi.advanceTimersByTime(199)

    expect(publish).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)

    expect(publish.mock.calls[0][0]?.event).toBe(first)

    const second = update(50)
    vi.advanceTimersByTime(49)

    expect(publish).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(1)

    expect(publish.mock.calls[1][0]?.event).toBe(second)

    graph.dispose()
  })

  it('schedules zero asynchronously and cancels obsolete work on unbind and disposal', () => {
    const { graph, publish, bind, update } = setup(0)
    const unbind = bind()

    expect(publish).not.toHaveBeenCalled()

    unbind()
    vi.runAllTimers()

    expect(publish).not.toHaveBeenCalled()

    bind()
    vi.runAllTimers()

    expect(publish).toHaveBeenCalledTimes(1)

    update(1)
    graph.dispose()
    vi.runAllTimers()

    expect(publish).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([-1, Infinity, NaN])(
    'rejects duration %s without changing the active timer',
    (duration) => {
      const { graph, publish, update, bind } = setup(100)
      bind()

      vi.advanceTimersByTime(80)

      expect(() => update(duration)).toThrow('finite')

      vi.advanceTimersByTime(20)

      expect(publish).toHaveBeenCalledTimes(1)

      graph.dispose()
    },
  )

  it('rejects non-numeric durations', () => {
    expect(() => timeout({ duration: '100' })).toThrow('finite')
  })

  it('suppresses a callback already queued by the host after replacement', () => {
    const scheduled = vi.spyOn(globalThis, 'setTimeout')
    const { graph, publish, update, bind } = setup(100)
    bind()
    const callback = scheduled.mock.calls[0][0]

    if (typeof callback !== 'function') {
      throw new Error('Expected scheduled callback')
    }

    update(200)
    vi.advanceTimersByTime(100)
    callback()

    expect(publish).not.toHaveBeenCalled()

    graph.dispose()
    scheduled.mockRestore()
  })

  it('waits across the native signed 32-bit timer limit', () => {
    const { graph, publish, bind } = setup(2_147_483_648)
    bind()

    vi.advanceTimersByTime(2_147_483_647)

    expect(publish).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)

    expect(publish).toHaveBeenCalledTimes(1)

    graph.dispose()
  })
})
