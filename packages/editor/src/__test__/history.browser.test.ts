import toggle from '../../../../fixtures/toggle.json'
import { expect, it, afterEach, vi } from 'vite-plus/test'
import { createApp, nextTick, type App } from 'vue'
import {
  decodeBundle,
  ROOT_TARGET,
  type Definition,
  type RuntimeDiagnostic,
} from '@liva-ui/runtime'
import { PresenceOperation } from '../../../runtime/src/features/presence/presence-operation.ts'
import { assembleRuntime } from '../../../runtime/src/__test__/helpers/assembly.ts'
import EditorPanel from '../components/EditorPanel.vue'
import { EditorController } from '../controller.ts'
import { checkCandidate, restore, recordedStarts } from '../history.ts'

const timing = { kind: 'tween', durationMs: 500, easing: 'linear' } as const
const target = (value: string, name = 'opacity') => ({
  name: ROOT_TARGET,
  properties: [{ name, value: { kind: 'literal' as const, value } }],
})
const motion: Definition = {
  name: 'fade',
  parameters: [{ name: 'active', type: 'boolean' }],
  layers: [
    { name: 'base', timing, targets: [target('0.2')] },
    {
      name: 'active',
      timing,
      when: { kind: 'reference', path: ['active'] },
      targets: [target('1')],
    },
  ],
}

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const release of cleanup.splice(0).toReversed()) {
    release()
  }
})

async function mount(
  definition = motion,
  inputs: Record<string, unknown> = {},
  root: HTMLElement = document.createElement('div'),
) {
  const panel = document.createElement('div')
  document.body.append(root, panel)
  const diagnostics: RuntimeDiagnostic[] = []
  const controller = new EditorController(async (request) => ({
    hash: 'original',
    definition,
    fields: [],
    sequence: request.sequence,
  }))
  const assembly = assembleRuntime(
    definition,
    { ...inputs, active: false },
    (d) => diagnostics.push(d),
    controller.record,
  )
  const { runtime, executor, inspection } = assembly
  const binding = {
    runtime,
    inspection,
    definition,
    source: 'fixture',
    label: 'target',
    component: 'Screen',
    bounds: () => root.getBoundingClientRect(),
  }
  executor.bind([[ROOT_TARGET, root]])
  controller.observe('mount', binding)
  let app: App | undefined

  function mountPanel() {
    app = createApp(EditorPanel, { controller })
    app.mount(panel)
  }

  function unmountPanel() {
    app?.unmount()
    app = undefined
  }

  cleanup.push(() => {
    unmountPanel()
    runtime.dispose()
    root.remove()
    panel.remove()
  })

  mountPanel()
  await nextTick()

  const change = async (active = true) => {
    runtime.updateParameters({ ...inputs, active })
    await nextTick()
    await nextTick()
  }
  return {
    controller,
    root,
    panel,
    binding,
    assembly,
    change,
    diagnostics,
    mountPanel,
    unmountPanel,
  }
}

it('replays a live run, switches to a snapshot on resize and releases on dismissal', async () => {
  const { controller, change, panel, root, binding } = await mount()
  await change()
  const [record] = controller.history
  expect(record.label).toBe('Screen')
  const row = panel.querySelector<HTMLButtonElement>('section[aria-label="History"] button')!
  row.click()
  await nextTick()
  await nextTick()
  expect(panel.textContent).toContain('Screen')
  await controller.previewComposition(record.from, record.to)
  controller.seek(250)
  expect(Number(getComputedStyle(root).opacity)).toBeCloseTo(0.6)
  root.hidden = true
  controller.refreshPreview(200)
  expect(document.querySelector('body > [inert]')).toBeTruthy()
  controller.refreshPreview(300)
  window.dispatchEvent(new Event('pointerdown'))
  expect(document.querySelector('body > [inert]')).toBeNull()
  root.hidden = false
  await controller.previewComposition(record.from, record.to)
  controller.observe('unmount', binding)
  expect(controller.previewActive).toBe(false)
  await controller.previewComposition(record.from, record.to)
  expect(controller.selected?.binding.bounds()).toBeUndefined()
  controller.sourceChanged('fixture')
  await nextTick()
  expect(controller.historical).toBe(record)
  await controller.cancel()
  row.click()
  expect(controller.historical).toBeUndefined()
  await controller.select(record.id)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(controller.historical).toBeUndefined()
})

it('drops obsolete inspections and evicts old runs while protecting edits', async () => {
  const { controller, change, root } = await mount()
  await change()
  const first = controller.history[0]
  await Promise.all([controller.select(first.id), controller.select('')])
  expect(controller.inspection).toBeUndefined()
  await controller.select(first.id)
  controller.setDraft([{ op: 'set', path: 'fade', value: '1' }])
  for (let i = 0; i < 51; i++) {
    await change(i % 2 !== 0)
  }
  expect(controller.history.at(-1)).toBe(first)
  controller.setDraft([])
  await change()
  expect(controller.historical).toBeUndefined()
  root.textContent = 'a'.repeat(9 * 1024 * 1024)
  const last = controller.history[0]
  await change(false)
  expect(controller.history[0]).toBe(last)
})

it('filters unsafe subtrees, inputs, CSS and incompatible edits', async () => {
  const { controller, root, change } = await mount(
    {
      ...motion,
      parameters: [
        ...motion.parameters!,
        { name: 'token', type: 'number' },
        { name: 'note', type: 'string' },
        { name: 'size', type: 'number' },
        { name: 'side', type: { kind: 'stringUnion', values: ['left', 'right'] } },
      ],
    },
    { token: 123, note: 'private note', size: 2, side: 'left' },
  )
  root.innerHTML =
    '<span>caption</span><textarea>secret</textarea><svg viewBox="0 0 3 3"><path d="M0 0"/><use href="#x"/></svg>'
  await change()
  const [record] = controller.history
  expect(record.inputs).toEqual({ active: true, size: 2, side: 'left' })
  expect(JSON.stringify(record)).not.toMatch(/private note|secret|href/)
  await expect(controller.select(record.id)).rejects.toThrow('unsupported input')
  expect(() =>
    checkCandidate(record, {
      ...motion,
      layers: [{ name: 'base', targets: [target('none', 'background')] }],
    }),
  ).toThrow('resource')
  expect(() => checkCandidate({ ...record, phase: 'leave' }, motion)).toThrow('lifecycle')
  expect(() => restore(record, motion, console.warn)).toThrow('Unknown motion parameter')
  const compatible = { ...record, inputs: { active: true } }
  const overlay = restore(compatible, motion, console.warn)
  overlay.show()
  expect(document.querySelector('body > [inert]')).toBeTruthy()
  overlay.dispose()
  expect(() =>
    restore({ ...compatible, tree: { ...record.tree, targets: [] } }, motion, console.warn),
  ).toThrow('receiver')
  root.setAttribute('data-private', '')
  await change(false)
  expect(controller.history).toHaveLength(1)
})

it.each(['enter', 'leave'] as const)(
  'records %s with authored starts and rejects stale replay',
  async (phase) => {
    const lifecycle = {
      timing,
      targets: [
        {
          name: ROOT_TARGET,
          properties: [
            {
              name: 'opacity',
              keyframes: [
                { offset: 0, value: { kind: 'literal' as const, value: '0.4' } },
                { offset: 1, value: { kind: 'literal' as const, value: '0.8' } },
              ],
            },
          ],
        },
      ],
    }
    const definition = { ...motion, [phase]: lifecycle }
    const { assembly, controller } = await mount(definition)
    const operation = new PresenceOperation([assembly.capturePresence(phase, [ROOT_TARGET])], phase)
    operation.initialize()
    operation.play()
    await nextTick()
    const [record] = controller.history
    expect(record.phase).toBe(phase)
    expect(recordedStarts(record, motion)[0].value).toBeUndefined()
    await controller.select(record.id)
    await controller.previewComposition(record.from, record.to, [], phase)
    controller.seek(250)
    expect(controller.previewActive).toBe(true)
    operation.cancel('owner-teardown')
  },
)

it('keeps the directly used CSS variable and omits unused fallback values', async () => {
  const { controller, change, root } = await mount({
    ...motion,
    layers: motion.layers.map((layer, index) => ({
      ...layer,
      targets: [target(index ? 'var(--offset幅, var(--alias))' : '0px', 'translate')],
    })),
  })
  root.style.setProperty('--offset幅', '3px')
  root.style.setProperty('--alias', 'private')
  await change()
  expect(controller.history[0].tree.styles).toContainEqual(['--offset幅', '3px'])
  expect(controller.history[0].tree.styles).not.toContainEqual(['--alias', 'private'])
})

it('reports snapshot failures without breaking the animation', async () => {
  const { controller, change, root, diagnostics } = await mount()
  const failure = new Error('layout unavailable')
  vi.spyOn(root, 'getBoundingClientRect').mockImplementationOnce(() => {
    throw failure
  })
  await change()
  expect(diagnostics).toContainEqual(expect.objectContaining({ error: failure }))
  expect(controller.history).toHaveLength(0)
  expect(root.getAnimations()).toHaveLength(1)
})

it('ignores custom elements', async () => {
  const { controller, change } = await mount(motion, {}, document.createElement('custom-box'))
  await change()
  expect(controller.history).toHaveLength(0)
})

it('records transitions only while the editor panel is mounted', async () => {
  const { controller, change, root, mountPanel, unmountPanel } = await mount()

  async function transition(active: boolean) {
    await change(active)
    const animations = root.getAnimations()
    expect(animations).toHaveLength(1)

    // Finish at the destination so reversing cannot collapse into a no-op.
    animations[0].finish()
    await animations[0].finished
  }

  await transition(true)
  expect(controller.history.map((record) => record.inputs)).toEqual([{ active: true }])

  unmountPanel()
  expect(controller.history).toHaveLength(0)

  await transition(false)
  expect(controller.history).toHaveLength(0)

  mountPanel()
  await transition(true)
  expect(controller.history.map((record) => record.inputs)).toEqual([{ active: true }])
})

it('captures guarded state changes, allows edited keyframes and rejects removed tracks', async () => {
  const definition = decodeBundle(JSON.stringify(toggle)).definitions[0]
  const controller = new EditorController(async (request) => ({
    hash: 'source',
    definition,
    sequence: request.sequence,
    fields: [],
  }))
  const { runtime, executor, inspection } = assembleRuntime(
    definition,
    { mode: 'off' },
    console.warn,
    controller.record,
  )
  const track = document.createElement('div')
  const thumb = document.createElement('div')
  track.append(thumb)
  document.body.append(track)
  cleanup.push(() => {
    runtime.dispose()
    track.remove()
  }, controller.connectHistory())
  controller.observe('mount', {
    runtime,
    inspection,
    definition,
    source: 'toggle',
    label: 'toggle',
    bounds: () => track.getBoundingClientRect(),
  })
  executor.bind([
    ['track', track],
    ['thumb', thumb],
  ])
  runtime.updateParameters({ mode: 'on' })
  await nextTick()
  const [record] = controller.history
  expect(record.inputs).toEqual({ mode: 'on' })
  expect(record.transitions).toEqual([{ layer: 'toggle', index: 0 }])
  checkCandidate(record, definition)
  await controller.select(record.id)
  const edited = record.initial.map((item) => ({ ...item, value: undefined }))
  const operation = inspection.previewComposition(
    record.from,
    record.to,
    record.transitions,
    definition,
    undefined,
    edited,
  )
  operation.seek(100)
  expect(thumb.getAnimations().length).toBeGreaterThan(0)
  operation.end()
  expect(() =>
    inspection.previewComposition(
      record.from,
      record.to,
      record.transitions,
      definition,
      undefined,
      [...edited, { ...edited[0], property: 'removed' }],
    ),
  ).toThrow('Could not prepare')
})

it.each([false, true])('discards a queued capture on unmount (remount: %s)', async (remount) => {
  const { controller, assembly, mountPanel, unmountPanel } = await mount()

  assembly.runtime.updateParameters({ active: true })
  unmountPanel()

  if (remount) {
    mountPanel()
  }

  await nextTick()
  expect(controller.history).toHaveLength(0)
})

it('retains edits when escape cancels the picker or a seek is dismissed', async () => {
  const { controller, panel, change } = await mount()
  await change()
  await controller.select(controller.history[0].id)
  await nextTick()
  controller.setDraft([{ op: 'set', path: 'fade', value: '0.7' }])
  panel.querySelector<HTMLButtonElement>('[aria-label="Pick motion"]')!.click()
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(controller.draft).toHaveLength(1)
  const slider = panel.querySelector<HTMLInputElement>('[aria-label="Playhead"]')!
  slider.value = '170'
  slider.dispatchEvent(new Event('input', { bubbles: true }))
  controller.endPreview()
  await nextTick()
  expect(controller.previewActive).toBe(false)
  expect(controller.draft).toHaveLength(1)
})

it('reports a missing property during replay and a failed HMR inspection', async () => {
  const { controller, change, binding } = await mount()
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  await change()
  const [record] = controller.history
  controller.observe('unmount', binding)
  await controller.select(record.id)
  record.initial[0].property = 'removed'
  await expect(controller.previewComposition(record.from, record.to)).rejects.toThrow(
    'Could not prepare',
  )
  expect(controller.errorMessage).toContain('Could not prepare')
  expect(document.querySelector('body > [inert]')).toBeNull()

  delete record.inputs.active
  controller.sourceChanged('fixture')
  await nextTick()
  await nextTick()
  expect(controller.errorMessage).toContain('unsupported input')
  expect(errors).toHaveBeenCalled()
  errors.mockRestore()
})

it('omits ambiguous custom values and external styles', async () => {
  const { controller, change, root } = await mount({
    ...motion,
    layers: motion.layers.map((layer, index) => ({
      ...layer,
      targets: [
        target(index ? '"quoted"' : 'plain', '--caption'),
        target(index ? 'var(--name!, 1)' : '0', '--invalid'),
      ],
    })),
  })
  root.style.backgroundImage = 'url("data:,")'
  await change()
  expect(JSON.stringify(controller.history[0].tree)).not.toContain('data:,')
})

it('captures parameterless presence without synthesizing inputs', async () => {
  const definition: Definition = {
    name: 'exit',
    layers: [motion.layers[0]],
    leave: {
      timing,
      targets: [
        {
          name: ROOT_TARGET,
          properties: [
            { name: 'opacity', keyframes: [{ offset: 1, value: { kind: 'literal', value: '0' } }] },
          ],
        },
      ],
    },
  }
  const controller = new EditorController(async () => ({ definition, hash: 'initial', fields: [] }))
  const { runtime, executor, inspection, capturePresence } = assembleRuntime(
    definition,
    {},
    console.warn,
    controller.record,
  )
  const element = document.createElement('div')
  document.body.append(element)
  cleanup.push(() => {
    runtime.dispose()
    element.remove()
  }, controller.connectHistory())
  controller.observe('mount', {
    runtime,
    inspection,
    definition,
    source: 'fixture',
    label: 'exit',
    bounds: () => element.getBoundingClientRect(),
  })
  executor.bind([[ROOT_TARGET, element]])
  const leave = new PresenceOperation([capturePresence('leave', [ROOT_TARGET])], 'leave')
  leave.play()
  await nextTick()
  expect(controller.history[0].inputs).toEqual({})
  leave.cancel('owner-teardown')
})
