import toggle from '../../../../fixtures/toggle.json'
import { assert, expect, it, afterEach, vi } from 'vite-plus/test'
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
  update?: () => object | undefined,
  saved = definition,
) {
  const panel = document.createElement('div')
  document.body.append(root, panel)
  const diagnostics: RuntimeDiagnostic[] = []
  let committed = false
  const controller = new EditorController(async (request) => {
    committed ||= request.action === 'commit'
    return {
      hash: 'original',
      definition: committed ? saved : definition,
      fields: [],
      sequence: request.sequence,
    }
  })
  const assembly = assembleRuntime(
    definition,
    { ...inputs, active: false },
    (d) => diagnostics.push(d),
    (inspection, browser, previous, effects, phase) =>
      controller.record(inspection, browser, previous, effects, phase, update?.()),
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
  await vi.waitFor(() => expect(controller.inspection).toBeDefined())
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
  expect(controller.history).toHaveLength(2)
  expect(controller.history).not.toContain(first)
  expect(controller.historical).toBe(first)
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
    const update = {}
    const { assembly, controller, change } = await mount(definition, {}, undefined, () => update)
    const operation = new PresenceOperation([assembly.capturePresence(phase, [ROOT_TARGET])], phase)
    operation.initialize()
    operation.play()
    await nextTick()
    const [record] = controller.history
    expect(record.phase).toBe(phase)
    expect(recordedStarts(record, motion)[0].value).toBeUndefined()
    if (phase === 'enter') {
      await change()
      await controller.select(controller.history[0].id)
      await nextTick()
    }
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
  const sibling = document.createElement('div')
  track.append(thumb, sibling)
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
  const isolated = restore(
    {
      ...record,
      receivers: record.receivers.map((item) => ({ ...item, animated: item.target === 'thumb' })),
    },
    definition,
    console.warn,
  )
  isolated.show()
  const child = isolated.inspection.targetElement?.('thumb')
  assert(child)
  expect(getComputedStyle(child).visibility).toBe('visible')
  expect(getComputedStyle(child.nextElementSibling!).visibility).toBe('hidden')
  isolated.dispose()

  const backdrop = restore(
    { ...record, receivers: record.receivers.map((item) => ({ ...item, animated: false })) },
    definition,
    console.warn,
    [record],
  )
  backdrop.show()
  const covered = backdrop.inspection.targetElement?.('thumb')
  assert(covered)
  expect(getComputedStyle(covered).visibility).toBe('hidden')
  backdrop.dispose()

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
  await vi.waitFor(() => expect(controller.errorMessage).toContain('unsupported input'))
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

it('keeps all members of only the latest matching group as counts change', async () => {
  let token = {}
  const { controller, change, panel } = await mount(motion, {}, undefined, () => token)
  await change()
  await change(false)
  const history = panel.querySelector('section[aria-label="History"]')!
  history.querySelector('button')!.click()
  await vi.waitFor(() => expect(controller.previewActive).toBe(true))
  expect(controller.group).toHaveLength(2)

  token = {}
  await change()
  await change(false)
  await change()
  expect(controller.history).toHaveLength(3)
  expect(history.querySelectorAll('button')).toHaveLength(1)
  history.querySelector('button')!.click()
  await vi.waitFor(() => expect(controller.previewActive).toBe(true))
  expect(controller.group).toHaveLength(3)
  controller.sourceChanged('unrelated')
  expect(controller.stale).toBe(false)
  expect(document.querySelectorAll('body > [inert]')).toHaveLength(3)

  const member = panel.querySelectorAll<HTMLButtonElement>('[data-testid="history-member"]')[1]
  member.click()
  await vi.waitFor(() => expect(controller.historical).toBe(controller.history[1]))
  await vi.waitFor(() => expect(controller.previewActive).toBe(true))
  controller.history[2].instanceId = 'another'
  await controller.select(controller.history[2].id)
  await vi.waitFor(() => expect(controller.previewActive).toBe(true))
  expect(document.querySelectorAll('body > [inert]')).toHaveLength(3)

  controller.setDraft([{ op: 'timing', path: 'base', value: '200' }])
  token = {}
  await change(false)
  await change()
  expect(controller.history).toHaveLength(2)
  expect(controller.group).toHaveLength(3)
  await controller.commit()
  expect(controller.group).toHaveLength(0)
  expect(controller.draft).toHaveLength(0)

  delete controller.history[1].inputs.active
  await expect(controller.select(controller.history[0].id)).rejects.toThrow('unsupported input')
  expect(controller.group).toHaveLength(0)
  expect(document.querySelectorAll('body > [inert]')).toHaveLength(0)
})

it('drops a whole oversized update without leaving a partial occurrence', async () => {
  let token = {}
  const { controller, change } = await mount(motion, {}, undefined, () => token)
  await change()
  const original = controller.history[0]
  token = {}
  await Promise.all(Array.from({ length: 52 }, (_, i) => change(i % 2 !== 0)))
  await change(false)
  expect(controller.history).toEqual([original])
})

it('refreshes peer durations after a shared save and reports invalid peer compositions', async () => {
  const token = {}
  const saved = {
    ...motion,
    layers: motion.layers.map((layer) => ({ ...layer, timing: { ...timing, durationMs: 200 } })),
  }
  const { controller, change, panel, binding } = await mount(
    motion,
    {},
    undefined,
    () => token,
    saved,
  )
  await change()
  await change(false)
  controller.observe('unmount', binding)
  const [first, peer] = controller.history
  peer.instanceId = 'other'
  await controller.select(first.id)
  await vi.waitFor(() =>
    expect(panel.querySelector('input[aria-label="Playhead"]')?.getAttribute('max')).toBe('500'),
  )
  controller.setDraft([{ op: 'timing', path: 'base', value: '200' }])
  await controller.commit()
  await vi.waitFor(() =>
    expect(panel.querySelector('input[aria-label="Playhead"]')?.getAttribute('max')).toBe('200'),
  )

  peer.sourceId = 'different-source'
  const other = controller.group[1]
  const before = other.inspection
  await controller.commit()
  expect(other.inspection).toBe(before)
  peer.to = { layers: { removed: true }, states: {} }
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await controller.select(first.id)
    await vi.waitFor(() => expect(panel.textContent).toContain('Invalid composition'))
    expect(controller.previewActive).toBe(false)
  } finally {
    errors.mockRestore()
  }
})

it('restores a mounted child above the masked parent and ignores unpublished instances', async () => {
  const token = {}
  const { controller, change, root } = await mount(motion, {}, undefined, () => token)
  const child = document.createElement('div')
  child.textContent = 'Child'
  root.append(child)
  const { runtime, executor, inspection } = assembleRuntime(
    motion,
    { active: false },
    console.warn,
    (preview, browser, previous, effects, phase) =>
      controller.record(preview, browser, previous, effects, phase, token),
  )
  cleanup.push(() => runtime.dispose())
  executor.bind([[ROOT_TARGET, child]])
  runtime.updateParameters({ active: true })
  await nextTick()
  expect(controller.history).toHaveLength(0)

  controller.observe('mount', {
    runtime,
    inspection,
    definition: motion,
    source: 'fixture',
    label: 'child',
    bounds: () => child.getBoundingClientRect(),
  })
  await change()
  await change(false)
  runtime.updateParameters({ active: false })
  await nextTick()
  const live = root.getAnimations()
  await controller.select(controller.history[0].id)
  await vi.waitFor(() => expect(controller.previewActive).toBe(true))
  controller.seek(250)
  const clone = controller.group[0].overlay.inspection.targetElement?.(ROOT_TARGET)
  assert(clone)
  expect(clone.checkVisibility({ opacityProperty: true })).toBe(true)
  expect(getComputedStyle(root).opacity).toBe('0')
  expect(document.querySelectorAll('body > [inert]')).toHaveLength(3)

  const { from, to, transitions } = controller.history[0]
  await controller.previewComposition(from, to, transitions)
  expect(getComputedStyle(root).opacity).toBe('0')
  controller.endPreview()
  expect(root.getAnimations().filter((animation) => !live.includes(animation))).toHaveLength(0)
  expect(Number(getComputedStyle(root).opacity)).toBeGreaterThan(0)
  expect(document.querySelectorAll('body > [inert]')).toHaveLength(0)
})
