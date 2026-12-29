import { createApp, nextTick, type App } from 'vue'
import Workspace from '../components/Workspace.vue'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { userEvent } from 'vite-plus/test/browser'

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
  } finally {
    host.remove()
    history.replaceState(history.state, '', original)
  }
})

it.each([
  { kind: 'cross-origin', url: 'https://example.org/' },
  { kind: 'editor', url: location.pathname },
  { kind: 'malformed', url: 'http://[' },
  { kind: 'same-origin blob', url: 'blob:' + location.origin + '/id' },
])('rejects a $kind URL without navigating the application', async ({ url }) => {
  const original = location.href
  const originalState = history.state
  const application = new URL('/tests/browser/?initial', original)
  const editor = new URL(original)
  editor.searchParams.set('url', application.pathname + application.search)

  const host = document.createElement('div')
  document.body.append(host)
  const app = createApp(Workspace, { editor })
  app.mount(host)

  try {
    const frame = host.querySelector('iframe')!
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Application URL"]')!

    await expect.poll(() => frame.contentDocument?.URL).toBe(application.href)
    await expect.poll(() => frame.contentDocument?.readyState).toBe('complete')
    const initialDocument = frame.contentDocument
    expect(host.querySelector('[role=alert]')).toBeNull()

    input.value = url
    input.dispatchEvent(new Event('input'))
    input.focus()
    await userEvent.keyboard('{Enter}')

    await expect
      .poll(() => host.querySelector('[role=alert]')?.textContent)
      .toBe('Enter a same-origin application URL.')

    // The source attribute changes when navigation starts, before the new document commits.
    expect(frame.src).toBe(application.href)
    expect(frame.contentDocument).toBe(initialDocument)
    expect(frame.contentDocument?.URL).toBe(application.href)
  } finally {
    app.unmount()
    host.remove()
    history.replaceState(originalState, '', original)
  }
})

it('defaults to the application root when the editor URL has no target', () => {
  const host = document.createElement('div')
  const app = createApp(Workspace, { editor: new URL('/__liva/', location.href) })
  app.mount(host)

  expect(host.querySelector('iframe')?.src).toBe(location.origin + '/')

  app.unmount()
})

function press(field: HTMLElement, key: string) {
  field.dispatchEvent(new KeyboardEvent('keydown', { key }))
}

describe('workspace sizing', () => {
  let host: HTMLElement
  let app: App

  function mount() {
    host = document.createElement('div')
    document.body.append(host)
    app = createApp(Workspace, { editor: new URL('/__liva/?url=/__liva/', location.origin) })
    app.mount(host)
  }

  afterEach(() => {
    app.unmount()
    host.remove()
    vi.restoreAllMocks()
    localStorage.removeItem('liva.workspace')
  })

  function control(label: string) {
    const field = host.querySelector<HTMLInputElement | HTMLSelectElement>(
      `[aria-label="${label}"]`,
    )

    if (!field) {
      throw new Error('Missing ' + label)
    }

    return field
  }

  async function change(label: string, value: string) {
    const field = control(label)
    field.value = value
    field.dispatchEvent(new Event('change'))
    await nextTick()
  }

  it('switches modes, rejects invalid dimensions and restores the fixed size and zoom', async () => {
    mount()
    await expect.poll(() => Number(control('Viewport width').value)).toBeGreaterThan(1)
    const initial = control('Viewport width').value

    await change('Viewport mode', 'fixed')
    expect(control('Viewport width').value).toBe(initial)

    await change('Viewport mode', '1')
    await change('Viewport width', '0')
    expect(control('Viewport width').value).toBe('390')

    await change('Viewport height', '600')
    await change('Viewport zoom', '75')
    app.unmount()
    host.remove()
    mount()

    expect(control('Viewport height').value).toBe('600')
    expect(control('Viewport zoom').value).toBe('75')
    expect(host.querySelector('iframe')?.style.transform).toBe('scale(0.75)')

    await change('Viewport mode', 'responsive')
    await expect.poll(() => control('Viewport width').value).toBe(initial)
  })

  it('adjusts panels and viewport with the keyboard and pointer capture', async () => {
    mount()
    host.style.inlineSize = '1200px'
    await change('Viewport mode', '1')
    await change('Viewport zoom', '100')
    const width = control('Resize viewport width')
    const height = control('Resize viewport height')
    const corner = control('Resize viewport')
    const motions = control('Resize motions')
    const initialWidth = motions.getBoundingClientRect().left
    press(motions, 'ArrowRight')
    await nextTick()
    expect(motions.getBoundingClientRect().left).toBeGreaterThan(initialWidth)

    const inspector = control('Resize inspector')
    const minimum = inspector.nextElementSibling!.getBoundingClientRect().width
    const timeline = control('Resize timeline')

    press(width, 'ArrowRight')
    await nextTick()
    press(height, 'ArrowUp')
    press(height, 'ArrowLeft')
    press(inspector, 'ArrowLeft')
    press(timeline, 'ArrowUp')
    await nextTick()

    expect(control('Viewport width').value).toBe('392')
    expect(control('Viewport height').value).toBe('842')
    const shell = host.querySelector('main')!
    expect(inspector.nextElementSibling!.getBoundingClientRect().width).toBe(minimum + 2)
    expect(shell.style.getPropertyValue('--timeline')).toBe('247px')

    for (const handle of [width, height, corner]) {
      const capture = vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {})
      vi.spyOn(handle, 'hasPointerCapture').mockImplementation(() => capture.mock.calls.length > 0)
      handle.dispatchEvent(new PointerEvent('pointermove', { clientX: 100 }))
      handle.dispatchEvent(new PointerEvent('pointerdown', { button: 2 }))
      handle.dispatchEvent(new PointerEvent('pointerdown', { isPrimary: true }))
      handle.dispatchEvent(new PointerEvent('pointermove', { clientX: 4, clientY: 5 }))
      await nextTick()
    }

    expect(control('Viewport width').value).toBe('400')
    expect(control('Viewport height').value).toBe('852')

    for (const handle of [inspector, timeline]) {
      vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {})
      vi.spyOn(handle, 'hasPointerCapture').mockReturnValue(true)
      handle.dispatchEvent(new PointerEvent('pointerdown', { isPrimary: true }))
      handle.dispatchEvent(new PointerEvent('pointermove', { clientX: 10.5, clientY: 10.5 }))
      await nextTick()
    }

    app.unmount()
    host.remove()
    mount()
    host.style.inlineSize = '1200px'
    const restored = host.querySelector('main')!
    expect(control('Resize inspector').nextElementSibling!.getBoundingClientRect().width).toBe(
      minimum,
    )
    expect(restored.style.getPropertyValue('--timeline')).toBe('237px')
    expect(control('Viewport width').value).toBe('400')
  })

  it('clamps an undersized saved inspector and allows immediate expansion', async () => {
    localStorage.setItem(
      'liva.workspace',
      JSON.stringify({ fixed: null, zoom: 75, inspector: 260, timeline: 180 }),
    )
    mount()

    const handle = control('Resize inspector')
    host.style.inlineSize = '1200px'
    const width = () => handle.nextElementSibling!.getBoundingClientRect().width
    const restored = width()
    expect(restored).toBeGreaterThan(260)
    expect(control('Viewport zoom').value).toBe('75')

    press(handle, 'ArrowRight')
    await nextTick()
    expect(width()).toBe(restored)

    press(handle, 'ArrowLeft')
    await nextTick()
    expect(width()).toBe(restored + 2)

    host.style.inlineSize = '760px'
    expect(width()).toBe(restored)
    expect(host.scrollWidth).toBe(host.clientWidth)
  })

  it.each([
    { invalid: 'an unsupported zoom', fixed: { width: 800, height: 600 }, zoom: 80 },
    { invalid: 'a zero fixed width', fixed: { width: 0, height: 600 }, zoom: 75 },
  ])(
    'falls back to responsive sizing and Fit when saved preferences contain $invalid',
    ({ fixed, zoom }) => {
      localStorage.setItem(
        'liva.workspace',
        JSON.stringify({ fixed, zoom, inspector: 280, timeline: 180 }),
      )

      mount()

      expect(control('Viewport mode').value).toBe('responsive')
      expect(control('Viewport zoom').querySelector('option:checked')?.textContent).toMatch(
        /^Fit\b/,
      )
    },
  )

  it('remains usable when storage is corrupted or unavailable', async () => {
    localStorage.setItem('liva.workspace', '{')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mount()
    expect(control('Viewport mode').value).toBe('responsive')

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Storage disabled')
    })
    await change('Viewport width', '800')

    expect(control('Viewport width').value).toBe('800')
    expect(warn).toHaveBeenCalledTimes(2)
  })
})
