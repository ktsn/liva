import { expect, it, vi } from 'vite-plus/test'
import { createApp } from 'vue'
import liva from '@liva-ui/vue'

it('exports a usable package plugin for compiled directives', () => {
  const app = createApp({})
  const register = vi.spyOn(app, 'directive')

  app.use(liva)

  expect(app.directive('liva')).toBeDefined()
  expect(app.directive('liva-target')).toBeDefined()
  expect(
    register.mock.calls
      .filter((call) => call.length === 2)
      .map(([name]) => name)
      .toSorted(),
  ).toEqual(['liva', 'liva-target'])
})
