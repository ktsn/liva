import { assert, expect, it } from 'vite-plus/test'
import { createApp } from 'vue'
import { createPreviewFeature } from '@liva-ui/runtime/features/preview'
import { createPresenceCapture } from '../../runtime/src/features/presence/presence-operation.ts'
import { previewUpdates } from '../../runtime/src/features/preview/updates.ts'
import { installPreview, presenceOperation } from './preview.ts'

it('resumes the original reservation for each deferred operation and restores the outer update', async () => {
  const app = createApp({})
  const roots = new Map()
  const decorate = installPreview(app, roots, [createPreviewFeature([])])
  const Operation = app.runWithContext(presenceOperation)
  const current = previewUpdates(roots)
  assert(decorate && Operation && current)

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
  decorate(() => {
    first = current()
  })(undefined)
  expect(first).toBeDefined()
  await Promise.resolve()

  const later = new Operation([capture], 'enter')
  later.initialize(cancelled)
  decorate(() => {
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
