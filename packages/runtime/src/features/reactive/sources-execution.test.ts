import { expect, it, vi } from 'vite-plus/test'
import { SourcesExecution } from './sources-execution.ts'
import type { ReactiveSubscription } from '../../evaluation/reactive-value.ts'
import { BrowserExecutor } from '../../execution/browser-executor.ts'

it('releases source adapter resources once across owner and subscription cleanup', () => {
  const sources = new SourcesExecution(new BrowserExecutor(console.warn))
  const cleanup = vi.fn<() => void>()
  const source: ReactiveSubscription = { value: 1, bind: () => cleanup }
  const disconnect = sources.connectSource(source, () => {})

  sources.disconnectBindings()
  disconnect()
  disconnect()

  expect(cleanup).toHaveBeenCalledTimes(1)
})

it('retains connections registered while an older binding is disconnecting', () => {
  const sources = new SourcesExecution(new BrowserExecutor(console.warn))
  const cleanup = vi.fn<() => void>()
  const next: ReactiveSubscription = { value: 2, bind: () => cleanup }
  const previous: ReactiveSubscription = {
    value: 1,
    bind: () => () => {
      sources.connectSource(next, () => {})
    },
  }
  sources.connectSource(previous, () => {})

  sources.disconnectBindings()

  expect(cleanup).not.toHaveBeenCalled()

  sources.disconnectBindings()

  expect(cleanup).toHaveBeenCalledTimes(1)
})
