import { expect, it } from 'vite-plus/test'
import { createPresenceCapture } from '../presence/presence-operation.ts'
import { previewUpdates } from './updates.ts'

it('resumes the original reservation for each deferred operation and restores the outer update', async () => {
  const { wrap, Operation, current } = previewUpdates()
  const starts: (object | undefined)[] = []
  const capture = createPresenceCapture(
    {
      release() {},
      initialize() {},
      play() {
        starts.push(current())
      },
      end() {},
    },
    'enter',
  )

  const delayed = new Operation([capture], 'enter')
  const cancelled = new Operation([capture], 'enter')
  let first: object | undefined
  wrap(() => {
    first = current()
  })(undefined)
  expect(first).toBeDefined()
  await Promise.resolve()

  const later = new Operation([capture], 'enter')
  later.initialize(cancelled)
  wrap(() => {
    const next = current()
    expect(next).toBeDefined()
    expect(next).not.toBe(first)
    later.play()
    cancelled.play()
    delayed.play()
    expect(starts).toHaveLength(2)
    expect(starts[0]).toBe(next)
    expect(starts[1]).toBe(first)
    expect(current()).toBe(next)
  })(undefined)

  expect(current()).toBeUndefined()
  expect(await cancelled.finished).toBe('superseded')
})
