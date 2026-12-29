import { expect, it } from 'vite-plus/test'
import { historyUpdates } from './history-update.ts'

it('keeps deferred starts with their app and original synchronous reservation', async () => {
  const app = historyUpdates()
  const another = historyUpdates()
  const delayed = app.reserve()
  let first: object | undefined
  app.reserve()(() => {
    first = app.current()
  })
  expect(first).toBeDefined()
  another.reserve()(() => expect(another.current()).not.toBe(first))
  await Promise.resolve()

  app.reserve()(() => {
    const next = app.current()
    expect(next).not.toBe(first)
    delayed(() => expect(app.current()).toBe(first))
    expect(app.current()).toBe(next)
  })
  expect(app.current()).toBeUndefined()
})
