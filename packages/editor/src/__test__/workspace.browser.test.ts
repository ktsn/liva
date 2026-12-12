import { createApp, nextTick } from 'vue'
import Workspace from '../components/Workspace.vue'
import { expect, it } from 'vite-plus/test'

it('opens the requested application and tracks same-document changes', async () => {
  const original = location.href
  const editor = new URL(original)
  editor.searchParams.set('url', '/tests/browser/?initial')
  history.replaceState(history.state, '', editor)

  const host = document.createElement('div')
  host.id = 'liva'
  document.body.append(host)

  try {
    await import('../workspace.ts')
    const frame = host.querySelector('iframe')!
    const input = host.querySelector('input')!

    await expect.poll(() => frame.contentWindow?.location.search).toBe('?initial')
    await expect.poll(() => frame.contentDocument?.readyState).toBe('complete')
    frame.contentWindow!.history.pushState(null, '', '/changed?value=1#section')

    await expect.poll(() => input.value).toBe('/changed?value=1#section')
    expect(new URL(location.href).searchParams.get('url')).toBe(input.value)

    input.value = '/typing'
    input.dispatchEvent(new Event('input'))
    const length = history.length
    frame.contentWindow!.history.replaceState({ position: 1 }, '', '/changed?value=1#section')

    await nextTick()

    expect(history.length).toBe(length)
    expect(input.value).toBe('/typing')

    frame.dispatchEvent(new Event('liva-connect'))
    frame.dispatchEvent(new Event('load'))
    await nextTick()

    expect(input.value).toBe('/typing')

    frame.contentWindow!.history.replaceState(null, '', '/changed?#')
    await nextTick()

    expect(input.value).toBe('/changed?#')
    expect(new URL(location.href).searchParams.get('url')).toBe(input.value)

    const absolute = location.origin + '//route?x#y'
    frame.contentWindow!.history.replaceState(null, '', absolute)

    await expect.poll(() => input.value).toBe(absolute)
    expect(new URL(location.href).searchParams.get('url')).toBe(absolute)

    for (const url of [
      'https://example.org/',
      location.pathname,
      'http://[',
      'blob:' + location.origin + '/id',
    ]) {
      input.value = url
      input.dispatchEvent(new Event('input'))
      host.querySelector('button')!.click()

      await expect.poll(() => host.querySelector('[role=alert]')).not.toBeNull()
      expect(frame.contentWindow!.location.pathname).toBe('//route')
    }
  } finally {
    host.remove()
    history.replaceState(history.state, '', original)
  }
})

it('defaults to the application root when the editor URL has no target', () => {
  const host = document.createElement('div')
  const app = createApp(Workspace, { editor: new URL('/__liva/', location.href) })
  app.mount(host)

  expect(host.querySelector('iframe')?.src).toBe(location.origin + '/')

  app.unmount()
})
