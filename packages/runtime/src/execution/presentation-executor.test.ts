import { expect, it, vi } from 'vite-plus/test'
import { PresentationExecutor } from './presentation-executor.ts'
import type { ReactiveSubscription } from '../evaluation/reactive-value.ts'

it.each([false, true])(
  'releases standalone setup failures, including cleanup failures=%s',
  (cleanupFails) => {
    const original = new Error('Feature setup failed')
    const cleanupFailure = new Error('Cleanup failed')
    const cleanup = vi.fn<() => void>(() => {
      if (cleanupFails) throw cleanupFailure
    })
    const setup = () =>
      new PresentationExecutor(
        () => {},
        ({ browser }) => {
          vi.spyOn(browser, 'dispose').mockImplementation(cleanup)

          throw original
        },
      )

    expect(setup).toThrow(cleanupFails ? 'Could not set up browser execution' : original)
    expect(cleanup).toHaveBeenCalledTimes(1)
  },
)

it('releases source adapter resources once across executor and binding cleanup', () => {
  const executor = new PresentationExecutor(() => {})
  const cleanup = vi.fn<() => void>()
  const source: ReactiveSubscription = { value: 1, bind: () => cleanup }
  const disconnect = executor.connectSource(source, () => {})

  executor.disconnectBindings()
  disconnect()
  disconnect()

  expect(cleanup).toHaveBeenCalledTimes(1)
})

it('retains connections registered while an older binding is disconnecting', () => {
  const executor = new PresentationExecutor(() => {})
  const cleanup = vi.fn<() => void>()
  const next: ReactiveSubscription = { value: 2, bind: () => cleanup }
  const previous: ReactiveSubscription = {
    value: 1,
    bind: () => () => {
      executor.connectSource(next, () => {})
    },
  }
  executor.connectSource(previous, () => {})

  executor.disconnectBindings()

  expect(cleanup).not.toHaveBeenCalled()

  executor.disconnectBindings()

  expect(cleanup).toHaveBeenCalledTimes(1)
})
