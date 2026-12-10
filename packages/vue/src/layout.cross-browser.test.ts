import { PresenceExecution } from '../../runtime/src/features/presence/presence-execution.ts'
import { LayoutExecution } from '../../runtime/src/features/layout/layout-execution.ts'
import { LayoutCoordinator } from '../../runtime/src/features/layout/layout-coordinator.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  createApp,
  createBlock,
  createElementBlock,
  createVNode,
  KeepAlive,
  Suspense,
  Teleport,
  defineComponent,
  h,
  nextTick,
  openBlock,
  reactive,
  ref,
  resolveDirective,
  renderSlot,
  vShow,
  withCtx,
  withDirectives,
  type App,
  type VNode,
} from 'vue'
import {
  BrowserExecutor,
  type Definition,
  type Expression,
  type Layer,
  type LayoutAxes,
  type RuntimeDiagnostic,
} from '@liva/runtime'
import { type LivaOptions, type InstanceBinding } from './compiled.ts'
import { createTestLivaPlugin } from './__test__/plugin.ts'
import { LivaPresenceBoundary, PresenceEntry } from './presence.ts'
import { readLayoutBounds } from '../../runtime/src/__test__/helpers/layout-bounds.ts'

const all: LayoutAxes = { x: true, y: true, width: true, height: true }
const apps: App[] = []
const hosts: HTMLElement[] = []
let time = 1000
let frames: Map<number, FrameRequestCallback>
let nextFrame = 0
let nativeFrame: (callback: FrameRequestCallback) => number

function definition(): Definition {
  return {
    name: 'item',
    layers: [
      {
        name: 'base',
        targets: [
          {
            name: 'self',
            properties: [
              {
                kind: 'layout',
                name: '$layout',
                axes: all,
                timing: { kind: 'tween', durationMs: 1000, easing: 'linear' },
              },
            ],
          },
        ],
      },
    ],
  }
}

function opacityDefinition(name: string, opacity: string, withLayout = false): Definition {
  return {
    name,
    layers: [
      {
        name: 'base',
        targets: [
          ...(withLayout ? definition().layers[0].targets : []),
          {
            name: 'box',
            properties: [{ name: 'opacity', value: { kind: 'literal', value: opacity } }],
          },
        ],
      },
    ],
  }
}

function orderStates(when: Expression): Layer {
  return {
    name: 'state',
    targets: [],
    initialState: 'idle',
    states: [
      { name: 'idle', order: '1' },
      { name: 'first', order: '2' },
      { name: 'second', order: '3' },
    ].map(({ name, order }) => ({
      name,
      targets: [
        {
          name: 'self',
          properties: [{ name: 'order', value: { kind: 'literal', value: order } }],
        },
      ],
    })),
    transitions: [
      { from: 'idle', to: 'first' },
      { from: 'first', to: 'second' },
    ].map(({ from, to }) => ({ from, to, when, transition: { targets: [] } })),
  }
}

const whenUnfocused: Expression = {
  kind: 'binary',
  operator: '&&',
  left: { kind: 'reference', path: ['enabled'] },
  right: {
    kind: 'unary',
    operator: '!',
    operand: { kind: 'reference', path: ['status', 'focus'] },
  },
}

function focusDrivenState(name: string): Definition {
  return {
    name,
    parameters: [{ name: 'enabled', type: 'boolean' }],
    letBindings: [
      {
        name: 'status',
        initializer: {
          kind: 'call',
          function: 'interaction',
          arguments: [{ name: 'target', value: { kind: 'reference', path: ['self'] } }],
        },
      },
    ],
    layers: [orderStates(whenUnfocused)],
  }
}

type Bindings = {
  root(this: void, node: VNode, inputs?: Record<string, unknown>): VNode
  target(this: void, node: VNode, name: string): VNode
}

function motionComponent(source: Definition, render: (bindings: Bindings) => VNode | VNode[]) {
  return defineComponent({
    livaDefinitions: [source],
    setup() {
      const root = resolveDirective('liva')!
      const target = resolveDirective('liva-target')!
      const bindings: Bindings = {
        root: (node, inputs = {}) => withDirectives(node, [[root, inputs, source.name]]),
        target: (node, name) => withDirectives(node, [[target, undefined, name]]),
      }

      return () => render(bindings)
    },
  })
}

async function nativeTurn() {
  await new Promise<void>((resolve) => nativeFrame(() => resolve()))
}

function frame(milliseconds: number) {
  time += milliseconds
  const pending = [...frames.values()]
  frames.clear()

  for (const callback of pending) callback(time)
}

async function flush() {
  await nextTick()
  await Promise.resolve()
}

async function mount(component: ReturnType<typeof defineComponent>, options: LivaOptions = {}) {
  const host = document.createElement('div')
  document.body.append(host)
  hosts.push(host)
  const errors: RuntimeDiagnostic[] = []
  const app = createApp(component).use(
    createTestLivaPlugin({
      ...options,
      onDiagnostic: (error) => {
        errors.push(error)
        options.onDiagnostic?.(error)
      },
    }),
  )
  apps.push(app)
  app.mount(host)
  await flush()

  return { host, errors, app }
}

function element(host: HTMLElement, selector = '[data-item]'): HTMLElement {
  const target = host.querySelector(selector)
  if (!(target instanceof HTMLElement)) throw new Error(`Missing ${selector}`)
  return target
}

async function failLayoutBinding(options: { changeBinding: boolean; running: boolean }) {
  const width = ref(100)
  const sibling = motionComponent(definition(), ({ root, target }) =>
    root(
      h(
        'div',
        { 'data-sibling': '', style: { width: `${width.value}px`, height: '20px' } },
        options.changeBinding && width.value >= 120 ? [target(h('span'), 'label')] : [],
      ),
    ),
  )
  const failing = motionComponent(definition(), ({ root, target }) =>
    root(h('section', width.value >= 120 ? [target(h('span'), 'box')] : [])),
  )
  const { host, errors } = await mount(
    defineComponent({ setup: () => () => h('main', [h(failing), h(sibling)]) }),
  )
  const siblingTarget = element(host, '[data-sibling]')

  if (options.running) {
    width.value = 110
    await flush()
    frame(500)
  }

  const before = siblingTarget.getBoundingClientRect().width
  const cause = new Error('Could not bind the new named target')
  // Retain the unbound method only for direct forwarding inside the spy.
  // eslint-disable-next-line typescript/unbound-method
  const bind = BrowserExecutor.prototype.bind
  vi.spyOn(BrowserExecutor.prototype, 'bind').mockImplementation(function (
    this: BrowserExecutor,
    entries,
  ) {
    if (entries.some(([name]) => name === 'box')) throw cause

    bind.call(this, entries)
  })

  width.value = 120
  await flush()

  return { before, cause, errors, sibling: siblingTarget }
}

function nativeRadius(host: HTMLElement, value: string) {
  const control = document.createElement('div')
  control.style.borderTopLeftRadius = value
  host.append(control)
  const radius = getComputedStyle(control).borderTopLeftRadius
  control.remove()

  return radius
}

function markers() {
  return [
    [0, 0],
    [100, 0],
    [100, 100],
    [0, 100],
  ].map(([x, y]) =>
    h('i', {
      'data-corner': '',
      style: { position: 'absolute', left: `${x}%`, top: `${y}%`, width: '0px', height: '0px' },
    }),
  )
}

function corners(target: HTMLElement) {
  return [...target.querySelectorAll('[data-corner]')].map((marker) => {
    const rect = marker.getBoundingClientRect()
    return { x: rect.x, y: rect.y }
  })
}

beforeEach(() => {
  time = 1000
  frames = new Map()
  nativeFrame = window.requestAnimationFrame.bind(window)
  vi.spyOn(performance, 'now').mockImplementation(() => time)
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id)
  })
})

afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount()
  await flush()
  for (const host of hosts.splice(0)) host.remove()
  vi.restoreAllMocks()
})

describe('Vue coordinated layout projection', () => {
  it('keeps v-show in control of display when template styles change during projection', async () => {
    const width = ref(100)
    const shown = ref(true)
    const { host, errors } = await mount(
      motionComponent(definition(), ({ root }) =>
        root(
          withDirectives(
            h('div', {
              'data-item': '',
              style: {
                width: `${width.value}px`,
                height: '40px',
                display: shown.value ? 'block' : 'grid',
              },
            }),
            [[vShow, shown.value]],
          ),
        ),
      ),
    )
    const box = element(host)

    width.value = 200
    await flush()
    expect(box.style.transform).toMatch(/^matrix\(/)

    shown.value = false
    await flush()

    expect(box.style.transform).toBe('')
    expect(box.style.display).toBe('none')
    expect(getComputedStyle(box).display).toBe('none')
    expect(errors).toEqual([])
  })

  it('restores the latest template transform on a root with a named alias', async () => {
    const width = ref(100)
    const transform = ref('rotate(5deg)')
    const { host, errors } = await mount(
      motionComponent(definition(), ({ root, target }) =>
        target(
          root(
            h('div', {
              'data-item': '',
              style: { width: `${width.value}px`, height: '40px', transform: transform.value },
            }),
          ),
          'box',
        ),
      ),
    )
    const box = element(host)

    width.value = 200
    await flush()
    frame(250)
    expect(box.style.transform).toMatch(/^matrix\(/)
    transform.value = 'rotate(10deg)'
    await flush()
    box.style.transform = 'rotate(45deg)'

    frame(1000)

    expect(box.style.transform).toBe('rotate(10deg)')
    expect(errors).toEqual([])
  })

  it.each([
    { mode: 'update', expected: 'rotate(10deg)', radius: '16px' },
    { mode: 'rejected value', expected: 'rotate(5deg)', radius: '8px' },
    { mode: 'remove', expected: '', radius: '' },
    { mode: 'DOM only', expected: 'rotate(5deg)', radius: '8px' },
  ])('restores named target template styles after $mode during projection', async (scenario) => {
    const width = ref(100)
    const authored = ref<{ transform?: string; borderRadius?: string }>({
      transform: 'rotate(5deg)',
      borderRadius: '8px',
    })
    const source = definition()
    const layout = {
      ...source,
      layers: source.layers.map((layer) => ({
        ...layer,
        targets: layer.targets.map((target) => ({ ...target, name: 'box' })),
      })),
    }
    const Slot = defineComponent({
      setup:
        (_, { slots }) =>
        () =>
          slots.default?.(),
    })
    const { host, errors } = await mount(
      motionComponent(layout, ({ root, target }) => {
        const size = `${width.value}px`

        return root(
          h('section', [
            h(Slot, null, {
              default: withCtx(() =>
                target(
                  h('div', {
                    'data-item': '',
                    style: { width: size, height: '40px', ...authored.value },
                  }),
                  'box',
                ),
              ),
            }),
          ]),
        )
      }),
    )
    const box = element(host)

    width.value = 200
    await flush()
    frame(250)
    const projected = box.style.transform
    expect(projected).toMatch(/^matrix\(/)
    const begin = vi.spyOn(LayoutCoordinator.prototype, 'begin')

    if (scenario.mode === 'update') {
      authored.value = { transform: 'rotate(10deg)', borderRadius: '16px' }
    } else if (scenario.mode === 'rejected value') {
      authored.value = { transform: 'invalid-transform', borderRadius: '8px' }
    } else if (scenario.mode === 'remove') {
      authored.value = {}
    }

    await flush()

    expect(begin).not.toHaveBeenCalled()
    expect(box.style.transform).toBe(projected)

    box.style.transform = 'rotate(45deg)'
    box.style.borderRadius = '99px'
    box.style.color = 'blue'
    frame(750)

    expect(box.style.transform).toBe(scenario.expected)
    expect(box.style.borderRadius).toBe(scenario.radius)
    expect(box.style.color).toBe('blue')
    expect(errors).toEqual([])
  })

  it('restores a logical corner radius written after Vue patches its physical alias', async () => {
    const width = ref(100)
    const changed = ref(false)
    const source = definition()
    const layout = {
      ...source,
      layers: source.layers.map((layer) => ({
        ...layer,
        targets: layer.targets.map((target) => ({ ...target, name: 'box' })),
      })),
    }
    const Slot = defineComponent({
      setup:
        (_, { slots }) =>
        () =>
          slots.default?.(),
    })
    const { host, errors } = await mount(
      motionComponent(layout, ({ root, target }) => {
        const size = `${width.value}px`
        const box = (projected: boolean) =>
          h('div', {
            'data-box': projected ? 'projected' : 'native',
            class: 'radius-source',
            style: {
              width: size,
              height: '40px',
              borderTopLeftRadius: changed.value ? '16px' : '',
            },
            onVnodeUpdated(vnode: VNode) {
              if (changed.value && vnode.el instanceof HTMLElement)
                vnode.el.style.borderStartStartRadius = '24px'
            },
          })

        return root(
          h('section', [
            h(
              'style',
              '.radius-source { direction: ltr; writing-mode: horizontal-tb; border-radius: 8px }',
            ),
            h(Slot, null, {
              default: withCtx(() => [target(box(true), 'box'), box(false)]),
            }),
          ]),
        )
      }),
    )
    const projected = element(host, '[data-box="projected"]')
    const native = element(host, '[data-box="native"]')

    width.value = 200
    await flush()
    frame(250)
    expect(projected.style.transform).toMatch(/^matrix\(/)
    expect(projected.style.getPropertyPriority('border-top-left-radius')).toBe('important')

    changed.value = true
    await flush()
    expect(getComputedStyle(native).borderTopLeftRadius).toBe('24px')

    frame(750)

    expect(projected.style.transform).toBe('')
    expect(projected.style.borderTopLeftRadius).toBe('16px')
    expect(projected.style.borderStartStartRadius).toBe('24px')
    expect(getComputedStyle(projected).borderTopLeftRadius).toBe(
      getComputedStyle(native).borderTopLeftRadius,
    )
    expect(errors).toEqual([])
  })

  it.each([false, true])(
    'keeps correction when Vue reapplies the same style object (mutated=%s)',
    async (mutated) => {
      const width = ref(100)
      const tick = ref(0)
      const original = { width: '100%', height: '40px', transform: 'rotate(5deg)' }
      const style = mutated ? reactive(original) : original
      const source = definition()
      const layout = {
        ...source,
        layers: source.layers.map((layer) => ({
          ...layer,
          targets: layer.targets.map((target) => ({ ...target, name: 'box' })),
        })),
      }
      const Slot = defineComponent({
        setup:
          (_, { slots }) =>
          () =>
            slots.default?.(),
      })
      const { host, errors } = await mount(
        motionComponent(layout, ({ root, target }) =>
          root(
            h('section', { style: { width: `${width.value}px` } }, [
              h(Slot, null, {
                default: withCtx(() => {
                  openBlock()

                  // Match a compiled element with dynamic style and data bindings.
                  return target(
                    createElementBlock(
                      'div',
                      {
                        'data-item': '',
                        'data-tick': tick.value,
                        style,
                      },
                      null,
                      12,
                      ['data-tick'],
                    ),
                    'box',
                  )
                }),
              }),
            ]),
          ),
        ),
      )
      const box = element(host)

      width.value = 200
      await flush()
      frame(250)
      const projected = box.style.transform
      expect(projected).toMatch(/^matrix\(/)
      const begin = vi.spyOn(LayoutCoordinator.prototype, 'begin')

      if (mutated) style.transform = 'rotate(15deg)'
      tick.value++
      await flush()

      expect(box.dataset.tick).toBe('1')
      expect(begin).not.toHaveBeenCalled()
      expect(box.style.transform).toBe(projected)

      frame(750)

      expect(box.style.transform).toBe(mutated ? 'rotate(15deg)' : 'rotate(5deg)')
      expect(errors).toEqual([])
    },
  )

  it.each([false, true])(
    'refreshes current %s-important CSS paint while keeping the layout clock',
    async (important) => {
      const expanded = ref(false)
      const updated = ref(false)
      const priority = important ? '!important' : ''
      const { host, errors } = await mount(
        motionComponent(definition(), ({ root }) =>
          h('section', [
            h(
              'style',
              `.paint-layout {border-radius:8px ${priority};box-shadow:rgb(20,40,60) 2px 4px 6px 1px ${priority}} .paint-layout.updated {border-radius:12px ${priority};box-shadow:rgb(60,80,100) 3px 6px 9px 2px ${priority}}`,
            ),
            root(
              h('div', {
                'data-item': '',
                class: ['paint-layout', { updated: updated.value }],
                style: {
                  width: expanded.value ? '200px' : '100px',
                  height: expanded.value ? '100px' : '50px',
                },
              }),
            ),
          ]),
        ),
      )
      await nativeTurn()
      frame(0)
      const target = element(host)

      expanded.value = true
      await flush()

      expect(getComputedStyle(target).borderTopLeftRadius).toBe('16px')
      frame(250)
      expect(getComputedStyle(target).borderTopLeftRadius).toBe('12.8px')
      const transform = target.style.transform

      updated.value = true
      await flush()

      expect(target.style.transform).toBe(transform)
      expect(getComputedStyle(target).borderTopLeftRadius).toBe(nativeRadius(host, '19.2px'))
      expect(getComputedStyle(target).boxShadow).toContain('4.8px 9.6px')
      frame(250)
      expect(getComputedStyle(target).borderTopLeftRadius).toBe('16px')
      frame(500)
      expect(getComputedStyle(target).borderTopLeftRadius).toBe('12px')
      expect(target.style.borderRadius).toBe('')
      expect(target.style.boxShadow).toBe('')
      expect(target.getAnimations()).toEqual([])
      expect(errors).toEqual([])
    },
  )

  it('keeps source Liva corner animation independent of automatic projection and layer removal', async () => {
    const expanded = ref(false)
    const active = ref(false)
    const ordinary: Definition['layers'][number] = {
      name: 'ordinary',
      when: { kind: 'reference', path: ['active'] },
      timing: { kind: 'tween', durationMs: 1000, easing: 'linear' },
      targets: [
        {
          name: 'self',
          properties: [{ name: 'border-radius', value: { kind: 'literal', value: '24px' } }],
        },
      ],
    }
    const actualDefinition: Definition = {
      ...definition(),
      parameters: [{ name: 'active', type: 'boolean' }],
      layers: [...definition().layers, ordinary],
    }
    const sourceDefinition: Definition = { ...actualDefinition, layers: [ordinary] }
    const Actual = motionComponent(actualDefinition, ({ root }) =>
      root(
        h('div', {
          'data-item': '',
          style: {
            width: expanded.value ? '200px' : '100px',
            height: expanded.value ? '100px' : '25px',
            borderRadius: '8px',
          },
        }),
        { active: active.value },
      ),
    )
    const Source = motionComponent(sourceDefinition, ({ root }) =>
      root(
        h('div', {
          'data-source': '',
          style: {
            width: expanded.value ? '200px' : '100px',
            height: expanded.value ? '100px' : '25px',
            borderRadius: '8px',
          },
        }),
        { active: active.value },
      ),
    )
    const { host, errors } = await mount(
      defineComponent({ setup: () => () => h('section', [h(Actual), h(Source)]) }),
    )
    await nativeTurn()
    frame(0)
    const target = element(host)
    const source = element(host, '[data-source]')

    expanded.value = true
    active.value = true
    await flush()
    const authored = [target, source].map((node) =>
      node.getAnimations().find((animation) => animation.effect?.getTiming().duration === 1000),
    )
    for (const animation of authored) {
      if (!animation) throw new Error('Expected ordinary native corner effect')
      animation.pause()
      animation.currentTime = 250
    }
    const original = authored[0]
    if (!original || !(original.effect instanceof KeyframeEffect))
      throw new Error('Expected ordinary corner keyframes')
    const effect = original.effect
    const keyframes = effect.getKeyframes()
    frame(250)

    expect(getComputedStyle(source).borderTopLeftRadius).toBe('12px')
    expect(getComputedStyle(target).borderTopLeftRadius).toBe(
      nativeRadius(host, `${12 / 0.625}px ${12 / 0.4375}px`),
    )
    expect(original.currentTime).toBe(250)
    expect(original.effect).toBe(effect)
    expect(effect.getKeyframes()).toEqual(keyframes)

    active.value = false
    await flush()

    expect(getComputedStyle(source).borderTopLeftRadius).toBe('8px')
    expect(getComputedStyle(target).borderTopLeftRadius).toBe(
      nativeRadius(host, `${8 / 0.625}px ${8 / 0.4375}px`),
    )
    frame(750)
    expect(getComputedStyle(target).borderTopLeftRadius).toBe('8px')
    expect(target.style.borderRadius).toBe('8px')
    expect(target.getAnimations()).toEqual([])
    expect(errors).toEqual([])
  })

  it('installs position/size correction before paint while destination dimensions stay in layout', async () => {
    const expanded = ref(false)
    const { host, errors } = await mount(
      motionComponent(definition(), ({ root }) =>
        root(
          h('div', {
            'data-item': '',
            style: {
              marginLeft: expanded.value ? '120px' : '20px',
              width: expanded.value ? '200px' : '100px',
              height: expanded.value ? '80px' : '40px',
            },
          }),
        ),
      ),
    )
    const target = element(host)
    const before = target.getBoundingClientRect()
    expect(target.style.transform).toBe('')

    expanded.value = true
    await flush()
    const first = target.getBoundingClientRect()
    expect(first.x).toBeCloseTo(before.x, 3)
    expect(first.width).toBeCloseTo(100, 3)
    expect(first.height).toBeCloseTo(40, 3)
    expect(target.style.width).toBe('200px')
    expect(target.style.height).toBe('80px')

    frame(500)
    expect(target.getBoundingClientRect().width).toBeCloseTo(150, 3)
    expect(target.getBoundingClientRect().x).toBeCloseTo(before.x + 50, 3)
    frame(500)
    expect(target.style.transform).toBe('')
    expect(target.getBoundingClientRect().width).toBe(200)
    expect(errors).toEqual([])
  })

  it('captures only updated directives and their named targets, with one shared finish', async () => {
    const plain = ref(0)
    const widths = [ref(40), ref(40), ref(40)]
    const source = definition()
    const projected = source.layers[0].targets[0]
    const item = motionComponent(
      {
        ...source,
        layers: [{ ...source.layers[0], targets: [projected, { ...projected, name: 'label' }] }],
      },
      ({ root, target }) =>
        root(
          h('section', [
            target(
              h('div', { 'data-label': '', style: { width: '100%', height: '10px' } }),
              'label',
            ),
          ]),
        ),
    )
    const instances = widths.map((width) =>
      defineComponent({
        setup: () => () => h(item, { 'data-motion': '', style: { width: `${width.value}px` } }),
      }),
    )
    const plainComponent = defineComponent({ setup: () => () => h('span', String(plain.value)) })
    const { host, errors } = await mount(
      defineComponent({
        setup: () => () =>
          h('main', [h(plainComponent), ...instances.map((instance) => h(instance))]),
      }),
    )

    const roots = [...host.querySelectorAll<HTMLElement>('[data-motion]')]
    const labels = [...host.querySelectorAll<HTMLElement>('[data-label]')]
    const rootReads = roots.map((root) => vi.spyOn(root, 'getBoundingClientRect'))
    const labelReads = labels.map((label) => vi.spyOn(label, 'getBoundingClientRect'))
    const begin = vi.spyOn(LayoutCoordinator.prototype, 'begin')
    const finish = vi.spyOn(LayoutCoordinator.prototype, 'finish')
    const lookup = vi.spyOn(LayoutExecution.prototype, 'layoutCandidates')
    const rebind = vi.spyOn(BrowserExecutor.prototype, 'bind')

    plain.value++
    await flush()

    expect(begin).not.toHaveBeenCalled()
    expect(finish).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()

    widths[0].value = 80
    widths[1].value = 100
    await flush()

    expect(begin).toHaveBeenCalledTimes(2)
    expect(finish).toHaveBeenCalledTimes(1)
    expect(new Set(lookup.mock.contexts)).toEqual(new Set(begin.mock.calls.flat()))
    expect(rebind).not.toHaveBeenCalled()
    expect(rootReads.map((read) => read.mock.calls.length > 0)).toEqual([true, true, false])
    expect(labelReads.map((read) => read.mock.calls.length > 0)).toEqual([true, true, false])

    frame(500)
    expect(labels.map((label) => label.getBoundingClientRect().width)).toEqual([60, 70, 40])
    expect(errors).toEqual([])
  })

  it('moves keyed roots without capturing directives that did not update', async () => {
    const order = ref([0, 1, 2])
    const renders = [0, 0, 0]
    const item = defineComponent({
      props: { id: { type: Number, required: true } },
      livaDefinitions: [definition()],
      setup(props) {
        const directive = resolveDirective('liva')!
        return () => {
          renders[props.id]++
          return withDirectives(
            h('div', {
              'data-item': props.id,
              style: { width: '100px', height: `${30 + props.id * 10}px` },
            }),
            [[directive, {}, 'item']],
          )
        }
      },
    })
    const { host, errors } = await mount(
      defineComponent({
        setup: () => () =>
          h(
            'div',
            order.value.map((id) => h(item, { id, key: id })),
          ),
      }),
    )
    const targets = order.value.map((id) => element(host, `[data-item="${id}"]`))

    order.value = [2, 0, 1]
    await flush()
    expect(renders).toEqual([1, 1, 1])
    expect([...host.querySelectorAll('[data-item]')]).toEqual([targets[2], targets[0], targets[1]])

    expect(targets.map((target) => target.style.transform)).toEqual(['', '', ''])
    expect(errors).toEqual([])
  })

  it('preserves the full displayed child shape when enabling under an active anisotropic parent and affine intermediate', async () => {
    const expanded = ref(false)
    const enabled = ref(false)
    const source: Definition = {
      ...definition(),
      parameters: [{ name: 'enabled', type: 'boolean' }],
      layers: [
        ...definition().layers,
        {
          name: 'child',
          when: { kind: 'reference', path: ['enabled'] },
          targets: [
            {
              name: 'child',
              properties: [
                {
                  kind: 'layout',
                  name: '$layout',
                  axes: all,
                  timing: { kind: 'tween', durationMs: 1000, easing: 'linear' },
                },
              ],
            },
          ],
        },
      ],
    }
    const { host, errors } = await mount(
      motionComponent(source, ({ root, target }) =>
        root(
          h(
            'div',
            {
              'data-item': '',
              style: {
                width: expanded.value ? '200px' : '100px',
                height: expanded.value ? '240px' : '80px',
              },
            },
            [
              h(
                'div',
                {
                  style: {
                    width: '100px',
                    height: '60px',
                    transform: 'rotate(25deg) skewX(12deg)',
                    transformOrigin: '0 0',
                  },
                },
                [
                  target(
                    h(
                      'div',
                      {
                        'data-child': '',
                        style: {
                          position: 'relative',
                          width: enabled.value ? '60px' : '40px',
                          height: '20px',
                        },
                      },
                      markers(),
                    ),
                    'child',
                  ),
                ],
              ),
            ],
          ),
          { enabled: enabled.value },
        ),
      ),
    )
    const child = element(host, '[data-child]')
    expanded.value = true
    await flush()
    frame(250)
    const before = child.getBoundingClientRect()
    const previousCorners = corners(child)

    enabled.value = true
    await flush()
    const first = child.getBoundingClientRect()
    expect(first.x).toBeCloseTo(before.x, 3)
    expect(first.y).toBeCloseTo(before.y, 3)
    expect(first.width).toBeCloseTo(before.width, 3)
    expect(first.height).toBeCloseTo(before.height, 3)
    corners(child).forEach((point, index) => {
      expect(point.x).toBeCloseTo(previousCorners[index].x, 3)
      expect(point.y).toBeCloseTo(previousCorners[index].y, 3)
    })
    expect(errors).toEqual([])
  })
  it('captures fresh disabled-period geometry when enabling and resizing in one Vue update', async () => {
    const width = ref(40)
    const enabled = ref(false)
    const source: Definition = {
      ...definition(),
      parameters: [{ name: 'enabled', type: 'boolean' }],
      layers: [{ ...definition().layers[0], when: { kind: 'reference', path: ['enabled'] } }],
    }
    const { host, errors } = await mount(
      motionComponent(source, ({ root }) =>
        root(h('div', { 'data-item': '', style: { width: `${width.value}px`, height: '20px' } }), {
          enabled: enabled.value,
        }),
      ),
    )
    const target = element(host)
    target.style.width = '60px'
    frame(1000)
    expect(target.style.transform).toBe('')

    enabled.value = true
    width.value = 80
    await flush()
    expect(target.getBoundingClientRect().width).toBeCloseTo(60, 3)
    frame(1000)
    expect(target.getBoundingClientRect().width).toBe(80)
    expect(errors).toEqual([])
  })

  it('reports scheduler restoration output failure, releases projection and stops pending work', async () => {
    const width = ref(100)
    const { host, errors } = await mount(
      motionComponent(definition(), ({ root }) =>
        root(h('div', { 'data-item': '', style: { width: `${width.value}px`, height: '40px' } })),
      ),
    )
    width.value = 200
    await flush()
    const target = element(host)
    const cause = new Error('Style output failed')
    const write = vi.spyOn(target.style, 'setProperty').mockImplementationOnce(() => {
      throw cause
    })

    // Force the shared observation callback, rather than relying only on the
    // coordinator's projection RAF catch. Restoration runs after publications.
    window.dispatchEvent(new Event('resize'))
    frame(0)
    expect(target.style.transform).toBe('')
    expect(errors.at(-1)?.error).toBe(cause)
    write.mockRestore()
    const reads = vi.spyOn(target, 'getBoundingClientRect')
    frame(500)
    expect(reads).not.toHaveBeenCalled()
  })

  it('preserves an active trajectory while another directive captures and animates', async () => {
    const firstWidth = ref(100)
    const secondWidth = ref(100)
    const motion = (width: typeof firstWidth, id: string) =>
      motionComponent(definition(), ({ root }) =>
        root(h('div', { id, style: { width: `${width.value}px`, height: '40px' } })),
      )
    const first = motion(firstWidth, 'first-motion')
    const second = motion(secondWidth, 'second-motion')
    const { host, errors } = await mount(
      defineComponent({ setup: () => () => h('main', [h(first), h(second)]) }),
    )
    const target = element(host, '#first-motion')
    const other = element(host, '#second-motion')

    firstWidth.value = 200
    await flush()
    frame(250)
    expect(target.getBoundingClientRect().width).toBeCloseTo(125, 3)

    const read = vi.spyOn(target, 'getBoundingClientRect')
    secondWidth.value = 200
    await flush()
    expect(read).not.toHaveBeenCalled()

    frame(250)
    expect(target.getBoundingClientRect().width).toBeCloseTo(150, 3)
    expect(other.getBoundingClientRect().width).toBeCloseTo(125, 3)
    frame(500)
    expect(target.style.transform).toBe('')
    expect(other.getBoundingClientRect().width).toBeCloseTo(175, 3)
    expect(errors).toEqual([])
  })

  it.each(['page', 'nested', 'both'] as const)(
    'retains the same active trajectory across %s scrolling and an unrelated Vue update',
    async (scrolling) => {
      const originalScroll = { x: window.scrollX, y: window.scrollY }
      const expanded = ref(false)
      const counter = ref(0)
      const { host, errors } = await mount(
        motionComponent(definition(), ({ root }) =>
          h('div', { style: { width: '2000px', height: '2000px' } }, [
            h('output', counter.value),
            h(
              'div',
              { 'data-scroller': '', style: { width: '300px', height: '150px', overflow: 'auto' } },
              [
                root(
                  h(
                    'div',
                    {
                      'data-item': '',
                      style: {
                        position: 'relative',
                        width: expanded.value ? '800px' : '600px',
                        height: expanded.value ? '700px' : '400px',
                        transformOrigin: '0 0',
                      },
                    },
                    markers(),
                  ),
                ),
              ],
            ),
          ]),
        ),
      )
      const target = element(host)
      const scroller = element(host, '[data-scroller]')

      try {
        await nativeTurn()
        await nativeTurn()
        frame(0)
        expanded.value = true
        await flush()
        frame(250)
        await nativeTurn()
        await nativeTurn()
        frame(0)
        expect(target.style.transform).not.toBe('')

        if (scrolling !== 'nested') window.scrollTo(35.5, 51.5)
        if (scrolling !== 'page') scroller.scrollTo(27.5, 31.5)
        await nativeTurn()
        await nativeTurn()
        frame(0)
        const scroll = {
          pageX: window.scrollX,
          pageY: window.scrollY,
          x: scroller.scrollLeft,
          y: scroller.scrollTop,
        }
        expect(scrolling === 'nested' ? scroll.y : scroll.pageY).toBeGreaterThan(0)
        const before = corners(target)
        const transform = target.style.transform
        expect(transform).not.toBe('')

        counter.value++
        await flush()
        const after = corners(target)

        expect(target.style.transform).toBe(transform)
        expect({
          pageX: window.scrollX,
          pageY: window.scrollY,
          x: scroller.scrollLeft,
          y: scroller.scrollTop,
        }).toEqual(scroll)
        for (let index = 0; index < before.length; index++) {
          expect(Math.abs(after[index].x - before[index].x)).toBeLessThan(0.0005)
          expect(Math.abs(after[index].y - before[index].y)).toBeLessThan(0.0005)
        }
        frame(750)
        expect(target.style.transform).toBe('')
        expect(errors).toEqual([])
      } finally {
        window.scrollTo(originalScroll.x, originalScroll.y)
      }
    },
  )

  it.each(
    ['WAAPI', 'CSS animation', 'CSS transition'].flatMap((kind) =>
      [false, true].map((important) => ({ kind, important })),
    ),
  )(
    'preserves an active ancestor effect through synchronous collection: %j',
    async ({ kind, important }) => {
      const width = ref(100)
      const { host, errors } = await mount(
        motionComponent(definition(), ({ root }) => [
          h(
            'style',
            `.liva-observation-ancestor { transform: rotate(0deg) ${important ? '!important' : ''}; } .liva-observation-ancestor.active { transform: rotate(40deg) ${important ? '!important' : ''}; } @keyframes liva-layout-observation { from { transform: rotate(0deg); } to { transform: rotate(40deg); } }`,
          ),
          h(
            'div',
            {
              'data-ancestor': '',
              class: 'liva-observation-ancestor',
              style: {
                width: '300px',
                height: '100px',
                transformOrigin: '0 0',
              },
            },
            [
              root(
                h('div', { 'data-item': '', style: { width: `${width.value}px`, height: '40px' } }),
              ),
            ],
          ),
        ]),
      )
      const ancestor = element(host, '[data-ancestor]')
      const events: string[] = []
      for (const name of [
        'transitionrun',
        'transitionstart',
        'transitioncancel',
        'transitionend',
        'animationstart',
        'animationcancel',
        'animationend',
      ])
        ancestor.addEventListener(name, (event) => events.push(event.type))
      let animation: Animation

      if (kind === 'WAAPI') {
        animation = ancestor.animate(
          [{ transform: 'rotate(0deg)' }, { transform: 'rotate(40deg)' }],
          { duration: 1000, easing: 'linear', fill: 'both' },
        )
      } else {
        if (kind === 'CSS animation') {
          ancestor.style.animation = 'liva-layout-observation 1000ms linear both'
        } else {
          ancestor.style.transition = 'transform 1000ms linear'
          getComputedStyle(ancestor).getPropertyValue('transform')
          ancestor.classList.add('active')
        }
        const effects = ancestor.getAnimations()
        animation = effects[0]
      }
      expect(ancestor.getAnimations()).toHaveLength(1)
      void animation.finished.catch(() => undefined)
      await animation.ready
      animation.pause()
      animation.currentTime = 250
      const completion = animation.finished
      const effect = animation.effect
      const keyframes = effect instanceof KeyframeEffect ? effect.getKeyframes() : []
      const presentation = getComputedStyle(ancestor).transform
      const endTime = effect?.getComputedTiming().endTime
      const sourceCss = ancestor.style.cssText
      await nativeTurn()
      await nativeTurn()
      events.length = 0

      width.value = 200
      await flush()

      expect(ancestor.getAnimations()).toHaveLength(1)
      expect(ancestor.getAnimations()[0]).toBe(animation)
      expect(effect instanceof KeyframeEffect ? effect.getKeyframes() : []).toEqual(keyframes)
      expect(animation.effect).toBe(effect)
      expect(animation.playState).toBe('paused')
      expect(animation.currentTime).toBe(250)
      expect(animation.finished).toBe(completion)
      expect(getComputedStyle(ancestor).transform).toBe(presentation)
      expect(ancestor.style.cssText).toBe(sourceCss)
      expect(effect?.getComputedTiming().endTime).toBe(endTime)
      await nativeTurn()
      await nativeTurn()
      expect(events).toEqual([])
      animation.finish()
      await completion
      expect(animation.playState).toBe('finished')
      await nativeTurn()
      await nativeTurn()
      const endEvent =
        kind === 'CSS transition'
          ? 'transitionend'
          : kind === 'CSS animation'
            ? 'animationend'
            : undefined
      expect(events.filter((name) => name === endEvent)).toHaveLength(endEvent ? 1 : 0)
      expect(events.some((name) => name.endsWith('cancel'))).toBe(false)
      expect(errors).toEqual([])
    },
  )
  it.each(
    ['width', 'height', 'both'].flatMap((axis) =>
      [false, true].map((retarget) => ({ axis, retarget })),
    ),
  )(
    'settles fixed-basis spring size overshoot without losing validity during capture/compensation: %j',
    async ({ axis, retarget }) => {
      const size = ref(100)
      const timing = { kind: 'spring-physics', stiffness: 300, damping: 25, mass: 1 } as const
      const source: Definition = {
        ...definition(),
        layers: [
          {
            name: 'base',
            targets: [
              {
                name: 'self',
                properties: [{ kind: 'layout', name: '$layout', axes: all, timing }],
              },
              {
                name: 'child',
                properties: [{ kind: 'layout', name: '$layout', axes: all, timing }],
              },
            ],
          },
        ],
      }
      const { host, errors } = await mount(
        motionComponent(source, ({ root, target }) =>
          root(
            h(
              'div',
              {
                'data-item': '',
                style: {
                  width: `${axis === 'height' ? 20 : size.value}px`,
                  height: `${axis === 'width' ? 20 : size.value}px`,
                },
              },
              [
                target(
                  h('div', { 'data-child': '', style: { width: '8px', height: '8px' } }),
                  'child',
                ),
              ],
            ),
          ),
        ),
      )
      const parent = element(host)
      const child = element(host, '[data-child]')
      size.value = 1
      await flush()
      expect(parent.style.transform).not.toBe('')

      if (retarget) {
        // Let the shared clock reach the invalid solver sample before Vue's next
        // capture, without a preceding projection RAF publishing that sample.
        time += 220
        size.value = 40
        await flush()
      } else {
        frame(220)
      }

      const rect = parent.getBoundingClientRect()
      expect(rect.width).toBeCloseTo(axis === 'height' ? 20 : 1, 3)
      expect(rect.height).toBeCloseTo(axis === 'width' ? 20 : 1, 3)
      expect(child.getBoundingClientRect().width).toBeCloseTo(8, 3)
      expect(child.getBoundingClientRect().height).toBeCloseTo(8, 3)
      expect(parent.style.transform === '').toBe(!retarget)
      expect(child.style.transform === '').toBe(!retarget)
      expect(errors).toEqual([])
    },
  )
  it.each([false, true])(
    'does not start or alter an idle transform transition declaration (important=%s)',
    async (important) => {
      const width = ref(100)
      const { host, errors } = await mount(
        motionComponent(definition(), ({ root }) => [
          h(
            'style',
            `.liva-idle-ancestor { transform: rotate(25deg) skewX(12deg) ${important ? '!important' : ''}; transition: transform 1000ms linear; }`,
          ),
          h(
            'div',
            {
              'data-ancestor': '',
              class: 'liva-idle-ancestor',
              style: { width: '300px', height: '100px', transformOrigin: '0 0' },
            },
            [
              root(
                h('div', { 'data-item': '', style: { width: `${width.value}px`, height: '40px' } }),
              ),
            ],
          ),
        ]),
      )
      const ancestor = element(host, '[data-ancestor]')
      const events: string[] = []
      for (const name of ['transitionrun', 'transitionstart', 'transitioncancel', 'transitionend'])
        ancestor.addEventListener(name, (event) => events.push(event.type))
      const css = ancestor.style.cssText
      const presentation = getComputedStyle(ancestor).transform
      expect(ancestor.getAnimations()).toHaveLength(0)

      width.value = 200
      await flush()
      await nativeTurn()
      await nativeTurn()

      expect(ancestor.getAnimations()).toHaveLength(0)
      expect(ancestor.style.cssText).toBe(css)
      expect(getComputedStyle(ancestor).transform).toBe(presentation)
      expect(events).toEqual([])
      expect(errors).toEqual([])
    },
  )

  it('keeps source children, selectors and attributes unchanged during observation', async () => {
    const width = ref(100)
    const { host, errors } = await mount(
      motionComponent(definition(), ({ root }) => [
        h(
          'style',
          '.liva-source-ancestor:has(svg) { padding-left: 99px; } [data-empty-target]:empty { margin-left: 11.25px; }',
        ),
        h(
          'div',
          {
            'data-ancestor': '',
            class: 'liva-source-ancestor',
            style: {
              width: '300px',
              height: '100px',
              transform: 'rotate(25deg) skewX(12deg)',
              transformOrigin: '0 0',
            },
          },
          [
            root(
              h('div', {
                'data-item': '',
                'data-empty-target': '',
                style: { width: `${width.value}px`, height: '40px' },
              }),
            ),
          ],
        ),
      ]),
    )
    const ancestor = element(host, '[data-ancestor]')
    const target = element(host)
    const before = ancestor.outerHTML
    const mutations: MutationRecord[] = []
    // Retain the method only for explicit .call(this) inside the spy wrapper.
    // eslint-disable-next-line typescript/unbound-method
    const begin = LayoutCoordinator.prototype.begin
    const observe = vi.spyOn(LayoutCoordinator.prototype, 'begin').mockImplementation(function (
      this: LayoutCoordinator,
      participant,
    ) {
      const observer = new MutationObserver(() => {})
      observer.observe(ancestor, {
        subtree: true,
        attributes: true,
        childList: true,
        characterData: true,
      })
      try {
        return begin.call(this, participant)
      } finally {
        mutations.push(...observer.takeRecords())
        observer.disconnect()
        expect(ancestor.outerHTML).toBe(before)
        expect(target.matches(':empty')).toBe(true)
        expect(ancestor.matches(':has(svg)')).toBe(false)
      }
    })

    width.value = 200
    await flush()

    expect(mutations).toEqual([])
    expect(errors).toEqual([])
    observe.mockRestore()
  })

  it.each([
    { translate: '50% 25%' },
    { rotate: '25deg' },
    { rotate: '25deg', transform: 'none !important' },
    { scale: '1.5 .75' },
    { translate: '50% 25%', rotate: '25deg', scale: '1.5 .75', transform: 'skewX(12deg)' },
  ])('preserves existing individual ancestor transform geometry: %j', async (transform) => {
    const width = ref(100)
    const { host, errors } = await mount(
      motionComponent(definition(), ({ root }) =>
        h(
          'div',
          {
            style: { width: '300px', height: '100px', transformOrigin: '20% 80%', ...transform },
          },
          [
            root(
              h(
                'div',
                {
                  'data-item': '',
                  style: { position: 'relative', width: `${width.value}px`, height: '40px' },
                },
                markers(),
              ),
            ),
          ],
        ),
      ),
    )
    const target = element(host)
    const before = corners(target)

    width.value = 200
    await flush()

    corners(target).forEach((point, index) => {
      expect(point.x).toBeCloseTo(before[index].x, 3)
      expect(point.y).toBeCloseTo(before[index].y, 3)
    })
    expect(errors).toEqual([])
  })
  it.each(
    ['auto', 'scroll', 'hidden'].flatMap((overflow) =>
      [false, true].map((active) => ({ overflow, active })),
    ),
  )(
    'preserves scroll positions, viewport dimensions and events during capture with %j',
    async ({ overflow, active }) => {
      const updated = ref(0)
      const { host, errors } = await mount(
        motionComponent(definition(), ({ root }) =>
          h(
            'div',
            {
              'data-scroller': '',
              style: {
                width: '160px',
                height: '100px',
                overflow,
                scrollbarGutter: 'stable both-edges',
              },
            },
            [
              root(
                h('div', {
                  'data-item': '',
                  'data-update': updated.value,
                  style: {
                    width: '120px',
                    height: '80px',
                    transform: 'scale(2)',
                    transformOrigin: '0 0',
                  },
                }),
              ),
            ],
          ),
        ),
      )
      const scroller = element(host, '[data-scroller]')
      const target = element(host)
      const animation = active
        ? target.animate([{ transform: 'scale(2)' }, { transform: 'scale(3)' }], {
            duration: 1000,
            fill: 'both',
          })
        : undefined
      if (animation) {
        await animation.ready
        animation.pause()
        animation.currentTime = 250
      }
      const sourceCss = scroller.style.cssText
      scroller.scrollLeft = 40
      scroller.scrollTop = 20
      await nativeTurn()
      await nativeTurn()
      const events: string[] = []
      scroller.addEventListener('scroll', () => events.push('scroll'))
      const snapshot = () => ({
        x: scroller.scrollLeft,
        y: scroller.scrollTop,
        width: scroller.clientWidth,
        height: scroller.clientHeight,
        scrollWidth: scroller.scrollWidth,
        scrollHeight: scroller.scrollHeight,
      })
      const before = snapshot()
      expect(before.x).toBe(40)
      expect(before.y).toBe(20)
      updated.value++
      await flush()
      expect(snapshot()).toEqual(before)
      await nativeTurn()
      await nativeTurn()

      expect(snapshot()).toEqual(before)
      expect(events).toEqual([])
      expect(scroller.style.cssText).toBe(sourceCss)
      expect(target.getAnimations()).toHaveLength(active ? 1 : 0)
      expect(target.getAnimations()[0]).toBe(animation)
      expect(animation?.currentTime).toBe(active ? 250 : undefined)
      animation?.cancel()
      expect(errors).toEqual([])
    },
  )

  it('keeps absolute percentage children visually stable during projection', async () => {
    const expanded = ref(false)
    const source: Definition = {
      ...definition(),
      layers: [
        {
          name: 'base',
          targets: ['self', 'child'].map((name) => ({
            name,
            properties: [
              {
                kind: 'layout',
                name: '$layout',
                axes: all,
                timing: { kind: 'tween', durationMs: 1000, easing: 'linear' },
              },
            ],
          })),
        },
      ],
    }
    const { host, errors } = await mount(
      motionComponent(source, ({ root, target }) =>
        h(
          'div',
          {
            'data-reference': '',
            style: { position: 'relative', width: '400px', height: '300px' },
          },
          [
            root(
              h(
                'div',
                {
                  'data-item': '',
                  style: {
                    width: expanded.value ? '200px' : '100px',
                    height: expanded.value ? '120px' : '80px',
                  },
                },
                [
                  target(
                    h(
                      'div',
                      {
                        'data-child': '',
                        style: {
                          position: 'absolute',
                          left: '25%',
                          top: '20%',
                          width: '50%',
                          height: '50%',
                        },
                      },
                      markers(),
                    ),
                    'child',
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    )
    const parent = element(host)
    const child = element(host, '[data-child]')
    const displayed = corners(child)

    expanded.value = true
    await flush()
    expect(parent.style.transform).not.toBe('')
    expect(child.style.transform).not.toBe('')
    expect(getComputedStyle(child).width).toBe('200px')

    for (const elapsed of [0, 500, 500]) {
      frame(elapsed)
      await flush()
      corners(child).forEach((point, index) => {
        expect(point.x).toBeCloseTo(displayed[index].x, 3)
        expect(point.y).toBeCloseTo(displayed[index].y, 3)
      })
    }

    expect(parent.style.transform).toBe('')
    expect(child.style.transform).toBe('')
    expect(getComputedStyle(child).width).toBe('200px')
    expect(errors).toEqual([])
  })

  it.each(
    ['content-box', 'border-box'].flatMap((boxSizing) =>
      ['horizontal-tb', 'vertical-rl'].flatMap((writingMode) =>
        ['6px', '5%'].map((padding) => ({ boxSizing, writingMode, padding })),
      ),
    ),
  )(
    'keeps destination text layout when projection changes an absolute containing block: %j',
    async ({ boxSizing, writingMode, padding }) => {
      const expanded = ref(false)
      const source: Definition = {
        ...definition(),
        layers: [
          {
            name: 'base',
            targets: ['self', 'child'].map((name) => ({
              ...definition().layers[0].targets[0],
              name,
            })),
          },
        ],
      }
      const { host, errors } = await mount(
        motionComponent(source, ({ root, target }) =>
          h(
            'section',
            {
              'data-reference': '',
              style: { position: 'relative', width: '400px', height: '300px' },
            },
            [
              root(
                h(
                  'div',
                  {
                    'data-item': '',
                    style: {
                      width: expanded.value ? '300px' : '200px',
                      height: expanded.value ? '180px' : '100px',
                      transformOrigin: '0 0',
                    },
                  },
                  [
                    target(
                      h(
                        'article',
                        {
                          'data-child': '',
                          style: {
                            position: 'absolute',
                            left: '25%',
                            top: '25%',
                            width: '50%',
                            height: '50%',
                            boxSizing,
                            writingMode,
                            border: '2px solid',
                            padding,
                            transformOrigin: '0 0',
                          },
                        },
                        [
                          h(
                            'p',
                            { 'data-text': '', style: { margin: 0, font: '16px/16px monospace' } },
                            'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda',
                          ),
                          ...markers(),
                        ],
                      ),
                      'child',
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      )
      const reference = element(host, '[data-reference]')
      const child = element(host, '[data-child]')
      const twin = reference.cloneNode(true)
      if (!(twin instanceof HTMLElement)) throw new Error('Expected HTML native twin')
      const origin = reference.getBoundingClientRect()
      Object.assign(twin.style, {
        position: 'absolute',
        left: `${origin.x + scrollX}px`,
        top: `${origin.y + scrollY}px`,
      })
      document.body.append(twin)
      const nativeChild = element(twin, '[data-child]')
      const nativeParent = element(twin)
      const fragments = (box: HTMLElement) => {
        const range = document.createRange()
        range.selectNodeContents(element(box, '[data-text]'))
        const bounds = box.getBoundingClientRect()
        return [...range.getClientRects()].map((rect) => ({
          x: rect.x - bounds.x,
          y: rect.y - bounds.y,
          width: rect.width,
          height: rect.height,
        }))
      }
      const write = vi.spyOn(child.style, 'setProperty')

      try {
        nativeParent.style.width = '300px'
        nativeParent.style.height = '180px'
        expanded.value = true
        await flush()
        const constraintWrites = () =>
          write.mock.calls.filter(
            ([property]) =>
              property.startsWith('min-') ||
              property.startsWith('max-') ||
              property.startsWith('padding-'),
          ).length
        expect(constraintWrites()).toBeGreaterThan(0)
        const assertDestination = () => {
          expect(child.style.width).toBe('50%')
          expect(child.style.height).toBe('50%')
          expect(getComputedStyle(child).inlineSize).toBe(getComputedStyle(nativeChild).inlineSize)
          expect(getComputedStyle(child).blockSize).toBe(getComputedStyle(nativeChild).blockSize)
          const actual = fragments(child)
          const expected = fragments(nativeChild)
          expect(actual).toHaveLength(expected.length)
          for (let index = 0; index < actual.length; index++)
            for (const axis of ['x', 'y', 'width', 'height'] as const)
              expect(Math.abs(actual[index][axis] - expected[index][axis])).toBeLessThan(0.0005)
          const displayed = corners(child)
          const natural = corners(nativeChild)
          for (let index = 0; index < displayed.length; index++) {
            expect(Math.abs(displayed[index].x - natural[index].x)).toBeLessThan(0.0005)
            expect(Math.abs(displayed[index].y - natural[index].y)).toBeLessThan(0.0005)
          }
        }
        assertDestination()
        // Drain native observation delivery before distinguishing retained playback
        // from legitimate initial geometry invalidation/reinstallation.
        await nativeTurn()
        await nativeTurn()
        frame(0)
        const installed = constraintWrites()

        for (const elapsed of [0, 250, 250, 500]) {
          frame(elapsed)
          assertDestination()
          expect(constraintWrites()).toBe(installed)
        }

        expect(
          write.mock.calls.some(([property]) => property === 'width' || property === 'height'),
        ).toBe(false)
        expect(child.style.minInlineSize).toBe('')
        expect(child.style.maxInlineSize).toBe('')
        expect(child.style.minBlockSize).toBe('')
        expect(child.style.maxBlockSize).toBe('')
        expect(child.getAnimations()).toEqual([])
        expect(errors).toEqual([])
      } finally {
        write.mockRestore()
        twin.remove()
      }
    },
  )

  it.each(['text', 'minimum', 'padding'] as const)(
    'retains automatic block sizing and settles on a genuine external %s change',
    async (change) => {
      const width = ref(200)
      const source: Definition = {
        ...definition(),
        layers: [
          {
            name: 'base',
            targets: ['self', 'child'].map((name) => ({
              ...definition().layers[0].targets[0],
              name,
            })),
          },
        ],
      }
      const { host, errors } = await mount(
        motionComponent(source, ({ root, target }) =>
          h(
            'section',
            {
              style: { position: 'relative', width: '400px', height: '300px' },
            },
            [
              root(
                h(
                  'div',
                  {
                    'data-item': '',
                    style: { width: `${width.value}px`, height: '100px', transformOrigin: '0 0' },
                  },
                  [
                    target(
                      h(
                        'article',
                        {
                          'data-child': '',
                          style: {
                            position: 'absolute',
                            width: '50%',
                            padding: '5%',
                            font: '16px/16px monospace',
                            transformOrigin: '0 0',
                          },
                        },
                        [
                          h(
                            'p',
                            { 'data-text': '', style: { margin: 0 } },
                            'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda',
                          ),
                        ],
                      ),
                      'child',
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      )
      const parent = element(host)
      const child = element(host, '[data-child]')
      const naturalHeight = getComputedStyle(child).height

      width.value = 300
      await flush()
      expect(child.style.minInlineSize).toBe('200px')
      expect(child.style.minBlockSize).toBe('')
      expect(child.style.maxBlockSize).toBe('')
      expect(getComputedStyle(child).height).toBe(naturalHeight)
      frame(250)
      expect(parent.style.transform).not.toBe('')

      if (change === 'text') {
        element(child, '[data-text]').append(
          ' additional external content alpha beta gamma delta epsilon zeta eta theta iota kappa lambda',
        )
      } else {
        const style = document.createElement('style')
        style.textContent =
          '.liva-external-minimum { min-inline-size: 240px !important; } .liva-external-padding { padding: 10% !important; }'
        host.append(style)
        child.classList.add(`liva-external-${change}`)
        // The generated important constraint masks this class from ResizeObserver.
        // A supported signal lets the scheduler read the underlying natural CSS.
      }
      expect(getComputedStyle(child).inlineSize).toBe('200px')
      await flush()
      window.dispatchEvent(new Event('resize'))
      frame(0)

      expect(parent.style.transform).toBe('')
      expect(child.style.minInlineSize).toBe('')
      expect(child.style.maxInlineSize).toBe('')
      expect(child.style.minBlockSize).toBe('')
      expect(child.style.maxBlockSize).toBe('')
      expect(parseFloat(getComputedStyle(child).height) > parseFloat(naturalHeight)).toBe(
        change === 'text',
      )
      expect(getComputedStyle(child).inlineSize).toBe(change === 'minimum' ? '240px' : '200px')
      expect(getComputedStyle(child).paddingInlineStart).toBe(
        change === 'padding' ? '40px' : '20px',
      )
      expect(parent.getAnimations()).toEqual([])
      expect(child.getAnimations()).toEqual([])
      expect(errors).toEqual([])
    },
  )

  it('moves a teleported root whose directive did not update without starting projection', async () => {
    const moved = ref(false)
    const first = document.createElement('div')
    const second = document.createElement('div')
    first.style.cssText = 'position:absolute;left:10px;top:10px'
    second.style.cssText = 'position:absolute;left:210px;top:10px'
    document.body.append(first, second)
    hosts.push(first, second)
    const item = motionComponent(definition(), ({ root }) =>
      root(
        h('div', {
          'data-item': '',
          style: { width: '100px', height: '40px' },
        }),
      ),
    )
    const component = defineComponent({
      setup: () => () => h(Teleport, { to: moved.value ? second : first }, [h(item)]),
    })
    const { errors } = await mount(component)
    const target = element(first)
    const before = target.getBoundingClientRect()

    moved.value = true
    await flush()

    expect(target.parentElement).toBe(second)
    expect(target.getBoundingClientRect().x).toBeCloseTo(before.x + 200, 3)
    expect(target.style.transform).toBe('')
    expect(errors).toEqual([])
  })

  it.each(['render', 'scoped slot', 'container component', 'render without layout'])(
    'keeps a target declared outside the Motion roots unbound when teleported from a %s',
    async (delivery) => {
      const destination = ref('first')
      const slotHost = defineComponent({
        setup(_, { slots }) {
          return () => {
            openBlock()
            return createElementBlock('div', null, [
              renderSlot(slots, 'default', { to: destination.value }),
            ])
          }
        },
      })
      const carrier = defineComponent({
        setup: () => () =>
          h(Teleport, { defer: true, to: '#' + destination.value }, [
            h('div', { id: 'cached-target-carrier' }),
          ]),
      })
      const withoutLayout = delivery === 'render without layout'
      const component = defineComponent({
        livaDefinitions: [
          opacityDefinition('first', '0.2', !withoutLayout),
          opacityDefinition('second', '0.8', !withoutLayout),
        ],
        ...(withoutLayout ? { livaFeatures: { first: [], second: [] } } : {}),
        setup() {
          const root = resolveDirective('liva')!
          const target = resolveDirective('liva-target')!
          let roots: VNode[] | undefined
          let box: VNode | undefined

          const teleport = (to: string) => {
            // Reuse the cached target outside the block's dynamic children as in v-once.
            box ??= withDirectives(
              createVNode('span', { 'data-box': '', style: 'opacity: 0.4 !important' }, 'box', -1),
              [[target, undefined, 'box']],
            )
            openBlock()
            return createBlock(Teleport, { defer: true, to: '#' + to }, [box], 8, ['to'])
          }

          return () => {
            roots ??= ['first', 'second'].map((name) =>
              withDirectives(createVNode('div', { id: name }, null, -1), [[root, {}, name]]),
            )
            openBlock()
            const placement =
              delivery === 'container component'
                ? [h(carrier), teleport('cached-target-carrier')]
                : [
                    delivery === 'scoped slot'
                      ? createVNode(slotHost, null, {
                          default: withCtx(({ to }: { to: string }) => [teleport(to)]),
                          _: 1, // Stable scoped slot, as emitted by Vue.
                        })
                      : teleport(destination.value),
                  ]
            return createElementBlock('main', null, [
              ...roots,
              createVNode('div', { id: 'outside' }, null, -1),
              ...placement,
            ])
          }
        },
      })
      const { host } = await mount(component)
      const box = element(host, '[data-box]')

      expect(box.closest('#first, #second')?.id).toBe('first')
      expect(box.style.opacity).toBe('0.4')

      destination.value = 'second'
      await flush()

      expect(element(host, '[data-box]')).toBe(box)
      expect(box.closest('#first, #second')?.id).toBe('second')
      expect(box.style.opacity).toBe('0.4')

      destination.value = 'first'
      await flush()

      expect(box.closest('#first, #second')?.id).toBe('first')
      expect(box.style.opacity).toBe('0.4')

      destination.value = 'outside'
      await flush()

      expect(box.closest('#outside')).not.toBeNull()
      expect(box.style.opacity).toBe('0.4')
      expect(box.style.getPropertyPriority('opacity')).toBe('important')
    },
  )

  it.each(['Teleport', 'DOM API'] as const)(
    'keeps an authored target with its Motion when moved by %s',
    async (method) => {
      const moved = ref(false)
      const targetName = ref('box')
      const { host } = await mount(
        defineComponent({
          livaDefinitions: [opacityDefinition('home', '0.2'), opacityDefinition('other', '0.8')],
          setup() {
            const root = resolveDirective('liva')!
            const target = resolveDirective('liva-target')!

            return () => {
              const box = withDirectives(h('span', { 'data-box': '' }), [
                [target, undefined, targetName.value],
              ])
              const content =
                method === 'Teleport'
                  ? h(Teleport, { defer: true, to: moved.value ? '#other' : '#home' }, [box])
                  : box

              return h('main', [
                withDirectives(h('div', { id: 'home' }, [content]), [[root, {}, 'home']]),
                withDirectives(h('div', { id: 'other' }), [[root, {}, 'other']]),
              ])
            }
          },
        }),
      )
      const box = element(host, '[data-box]')
      const other = element(host, '#other')

      expect(box.style.opacity).toBe('0.2')

      if (method === 'Teleport') moved.value = true
      else other.append(box)
      await flush()

      // Reconcile real directive changes while the target is still under #other.
      targetName.value = 'unused'
      await flush()
      targetName.value = 'box'
      await flush()

      expect(box.parentElement).toBe(other)
      expect(box.style.opacity).toBe('0.2')
    },
  )

  it.each([true, false])(
    'uses the slot author’s Motion ancestry (enclosed=%s)',
    async (enclosed) => {
      const receiver = defineComponent({
        livaDefinitions: [opacityDefinition('receiver', '0.8')],
        setup(_, { slots }) {
          const root = resolveDirective('liva')!

          return () =>
            withDirectives(h('div', [renderSlot(slots, 'default')]), [[root, {}, 'receiver']])
        },
      })
      const { host } = await mount(
        motionComponent(opacityDefinition('author', '0.2'), ({ root, target }) => {
          const slot = h(receiver, null, {
            default: () => [target(h('span', { 'data-box': '', style: 'opacity: 0.4' }), 'box')],
          })

          return enclosed ? root(h('main', [slot])) : h('main', [slot])
        }),
      )

      expect(element(host, '[data-box]').style.opacity).toBe(enclosed ? '0.2' : '0.4')
    },
  )

  it('binds a named target to the nearest Motion declared by the same component', async () => {
    const { host } = await mount(
      defineComponent({
        livaDefinitions: [opacityDefinition('outer', '0.2'), opacityDefinition('inner', '0.8')],
        setup() {
          const root = resolveDirective('liva')!
          const target = resolveDirective('liva-target')!
          const box = (id: string) =>
            withDirectives(h('span', { id }), [[target, undefined, 'box']])

          return () =>
            withDirectives(
              h('main', [
                box('outer-box'),
                withDirectives(h('div', [box('inner-box')]), [[root, {}, 'inner']]),
              ]),
              [[root, {}, 'outer']],
            )
        },
      }),
    )

    expect(element(host, '#outer-box').style.opacity).toBe('0.2')
    expect(element(host, '#inner-box').style.opacity).toBe('0.8')
  })

  it('keeps the state already advanced by disconnection when the CSS retry succeeds', async () => {
    const added = ref(false)
    const retry = ref(0)
    const { host, errors } = await mount(
      motionComponent(focusDrivenState('item'), ({ root, target }) =>
        root(
          h(
            'section',
            { 'data-item': '', 'data-retry': retry.value, tabindex: -1 },
            added.value ? [target(h('span'), 'label')] : [],
          ),
          { enabled: added.value },
        ),
      ),
    )
    const item = element(host)
    item.focus()
    await flush()

    const cause = new Error('Rebound state could not write CSS')
    const write = vi.spyOn(item.style, 'setProperty').mockImplementationOnce(() => {
      throw cause
    })

    expect(item.style.order).toBe('1')

    added.value = true
    await flush()

    expect(write).toHaveBeenCalledWith('order', '2', '')
    expect(errors.map(({ error }) => error)).toContain(cause)

    retry.value++
    await flush()

    expect(item.style.order).toBe('2')
  })

  it.each([
    { name: 'an unchanged binding', changeBinding: false, running: false },
    { name: 'a new named target', changeBinding: true, running: false },
    { name: 'a new named target during playback', changeBinding: true, running: true },
  ])(
    'finishes an independent layout capture with $name when another binding fails',
    async (options) => {
      const { sibling, before, cause, errors } = await failLayoutBinding(options)

      expect(errors.map(({ error }) => error)).toContain(cause)
      expect(sibling.getBoundingClientRect().width).toBeCloseTo(before, 3)

      frame(500)

      expect(sibling.getBoundingClientRect().width).toBeGreaterThan(before)
      expect(sibling.getBoundingClientRect().width).toBeLessThan(120)
    },
  )

  it('retains a moving absolute receiver when Teleport reparents it under another projection', async () => {
    const moved = ref(false)
    const parentWidth = ref(100)
    const childWidth = ref(40)
    const child = motionComponent(definition(), ({ root }) =>
      root(
        h('div', {
          'data-child': '',
          style: {
            position: 'absolute',
            left: '50%',
            top: '0',
            width: `${childWidth.value}px`,
            height: '20px',
          },
        }),
      ),
    )
    const parent = motionComponent(definition(), ({ root }) =>
      root(
        h(
          'div',
          {
            style: { width: `${parentWidth.value}px`, height: '80px', marginLeft: '100px' },
          },
          [h('div', { id: 'projecting-parent' })],
        ),
      ),
    )
    const { host, errors } = await mount(
      defineComponent({
        setup: () => () =>
          h('main', { style: { position: 'relative', width: '400px' } }, [
            h('div', { id: 'outside-projection' }),
            h('section', [h(parent)]),
            h(
              Teleport,
              {
                defer: true,
                to: moved.value ? '#projecting-parent' : '#outside-projection',
              },
              [h(child)],
            ),
          ]),
      }),
    )
    const target = element(host, '[data-child]')
    const x = target.getBoundingClientRect().x

    childWidth.value = 80
    await flush()
    frame(100)
    parentWidth.value = 200
    await flush()
    frame(150)
    const begin = vi.spyOn(LayoutCoordinator.prototype, 'begin')

    moved.value = true
    await flush()
    window.dispatchEvent(new Event('resize'))
    frame(0)
    await Promise.resolve()

    expect(begin).not.toHaveBeenCalled()
    expect(target.parentElement?.id).toBe('projecting-parent')
    expect(target.getBoundingClientRect().x).toBeCloseTo(x, 3)
    expect(target.getBoundingClientRect().width).toBeCloseTo(50, 3)

    frame(250)
    expect(target.getBoundingClientRect().x).toBeCloseTo(x, 3)
    expect(target.getBoundingClientRect().width).toBeCloseTo(60, 3)
    expect(errors).toEqual([])
  })

  it('moves static neighbors without projection during KeepAlive deactivation and reactivation', async () => {
    const shown = ref(true)
    const item = motionComponent(definition(), ({ root }) =>
      root(
        h('div', {
          'data-item': '',
          style: { width: '100px', height: '40px' },
        }),
      ),
    )
    const empty = defineComponent({ setup: () => () => null })
    const neighbor = motionComponent({ ...definition(), name: 'neighbor' }, ({ root }) =>
      root(
        h('div', {
          'data-neighbor': '',
          style: { width: '100px', height: '40px' },
        }),
      ),
    )
    const component = defineComponent({
      setup: () => () =>
        h('div', { style: { display: 'flex' } }, [
          h(KeepAlive, null, { default: () => h(shown.value ? item : empty) }),
          h(neighbor),
        ]),
    })
    const { host, errors } = await mount(component)
    const target = element(host)
    const sibling = element(host, '[data-neighbor]')
    const before = sibling.getBoundingClientRect().x

    shown.value = false
    await flush()

    expect(target.isConnected).toBe(false)
    expect(sibling.style.transform).toBe('')
    expect(sibling.getBoundingClientRect().x).toBeCloseTo(before - 100, 3)

    shown.value = true
    await flush()

    expect(element(host)).toBe(target)
    expect(target.style.transform).toBe('')
    expect(sibling.style.transform).toBe('')
    expect(sibling.getBoundingClientRect().x).toBeCloseTo(before, 3)
    expect(errors).toEqual([])
  })

  it('moves static neighbors without projection when Suspense replaces its fallback', async () => {
    // Promise executors run synchronously before the async component is created.
    let resolveReady!: () => void
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const item = motionComponent(definition(), ({ root }) =>
      root(
        h('div', {
          'data-item': '',
          style: { width: '100px', height: '40px' },
        }),
      ),
    )
    const delayed = defineComponent({
      async setup() {
        await ready
        return () => h(item)
      },
    })
    const neighbor = motionComponent({ ...definition(), name: 'neighbor' }, ({ root }) =>
      root(
        h('div', {
          'data-neighbor': '',
          style: { width: '100px', height: '40px' },
        }),
      ),
    )
    const component = defineComponent({
      setup: () => () =>
        h('div', { style: { display: 'flex' } }, [
          h(Suspense, null, {
            default: () => h(delayed),
            fallback: () => h('div', { style: { width: '40px', height: '40px' } }),
          }),
          h(neighbor),
        ]),
    })
    const { host, errors } = await mount(component)
    const sibling = element(host, '[data-neighbor]')
    const before = sibling.getBoundingClientRect().x

    resolveReady()
    await ready
    await flush()
    await flush()

    expect(element(host).style.transform).toBe('')
    expect(sibling.style.transform).toBe('')
    expect(sibling.getBoundingClientRect().x).toBeCloseTo(before + 60, 3)
    expect(errors).toEqual([])
  })

  it('completes a Presence leave without projecting static neighbors', async () => {
    const shown = ref(true)
    let entry: PresenceEntry | undefined
    const owner: Definition = {
      name: 'owner',
      layers: [
        {
          name: 'base',
          targets: [
            {
              name: 'leaver',
              properties: [{ name: 'opacity', value: { kind: 'literal', value: '1' } }],
            },
          ],
        },
      ],
      leave: {
        timing: { kind: 'tween', durationMs: 10000, easing: 'linear' },
        targets: [
          {
            name: 'leaver',
            properties: [
              {
                name: 'opacity',
                keyframes: [{ offset: 1, value: { kind: 'literal', value: '0' } }],
              },
            ],
          },
        ],
      },
    }
    const neighbor = motionComponent(definition(), ({ root }) =>
      root(
        h('div', {
          'data-neighbor': '',
          style: { width: '100px', height: '40px' },
        }),
      ),
    )
    const component = defineComponent({
      livaDefinitions: [owner],
      setup() {
        const root = resolveDirective('liva')!
        const target = resolveDirective('liva-target')!
        const entryDirective = resolveDirective('liva-entry')!
        return () =>
          withDirectives(
            h('div', { style: { display: 'flex' } }, [
              h(LivaPresenceBoundary, null, {
                default: ({ item }: { item: (key: unknown) => PresenceEntry }) => {
                  entry = item('leaver')
                  return shown.value
                    ? withDirectives(
                        h('div', {
                          key: 'leaver',
                          'data-leaver': '',
                          style: { width: '100px', height: '40px' },
                        }),
                        [
                          [
                            target,
                            { owner: ['root'], entries: [entry] },
                            'leaver',
                            { compiled: true },
                          ],
                          [entryDirective, entry],
                        ],
                      )
                    : null
                },
              }),
              h(neighbor),
            ]),
            [[root, { value: {}, owner: ['root'] }, 'owner', { compiled: true }]],
          )
      },
    })
    const { host, errors } = await mount(component)
    const sibling = element(host, '[data-neighbor]')
    const leaving = element(host, '[data-leaver]')
    const before = sibling.getBoundingClientRect().x

    shown.value = false
    await flush()
    expect(leaving.isConnected).toBe(true)
    expect(sibling.style.transform).toBe('')
    const session = entry?.session
    expect(session).toBeDefined()
    const animations = leaving.getAnimations()
    expect(animations).toHaveLength(1)
    for (const animation of animations) animation.finish()
    await session!.finished
    await flush()
    await flush()

    expect(leaving.isConnected).toBe(false)
    expect(entry?.session).toBeUndefined()
    expect(errors).toEqual([])
    expect(sibling.style.transform).toBe('')
    expect(sibling.getBoundingClientRect().x).toBeCloseTo(before - 100, 3)
  })
  it('does not start on external changes and settles active projection on a real fractional change', async () => {
    const width = ref(100)
    const { host, errors } = await mount(
      motionComponent(definition(), ({ root }) =>
        root(
          h('div', {
            'data-item': '',
            style: { width: `${width.value}px`, height: '40px' },
          }),
        ),
      ),
    )
    const target = element(host)
    target.style.width = '150px'
    window.dispatchEvent(new Event('resize'))
    frame(0)
    expect(target.style.transform).toBe('')

    width.value = 200
    await flush()
    expect(target.getBoundingClientRect().width).toBeCloseTo(150, 3)
    frame(100)
    expect(target.getBoundingClientRect().width).toBeCloseTo(155, 3)
    window.dispatchEvent(new Event('resize'))
    frame(0)
    expect(target.style.transform).not.toBe('')

    target.style.marginLeft = '.125px'
    window.dispatchEvent(new Event('resize'))
    frame(0)
    expect(target.style.transform).toBe('')
    expect(target.getBoundingClientRect().width).toBeCloseTo(200, 3)
    expect(errors).toEqual([])
  })

  it('samples retained projection without geometry reads and leaves no idle frame loop', async () => {
    const width = ref(100)
    const { host, errors } = await mount(
      motionComponent(definition(), ({ root }) =>
        root(
          h('div', {
            'data-item': '',
            style: { width: `${width.value}px`, height: '40px' },
          }),
        ),
      ),
    )
    const target = element(host)
    width.value = 200
    await flush()
    // Drain initialization/DOM invalidations before isolating transform-only work.
    frame(0)
    await flush()
    frame(0)
    await flush()
    const targetRead = vi.spyOn(target, 'getBoundingClientRect')
    const ancestorRead = vi.spyOn(host, 'getBoundingClientRect')

    for (let index = 0; index < 10; index++) {
      frame(16)
      await flush()
    }

    expect(targetRead).not.toHaveBeenCalled()
    expect(ancestorRead).not.toHaveBeenCalled()
    frame(1000)
    await flush()
    frame(0)
    await flush()
    expect(frames.size).toBe(0)
    targetRead.mockClear()
    ancestorRead.mockClear()
    frame(1000)
    expect(targetRead).not.toHaveBeenCalled()
    expect(ancestorRead).not.toHaveBeenCalled()
    expect(errors).toEqual([])
  })

  it.each([
    { transform: 'matrix3d(1,0,0,0,0,1,0,0,0,0,2,0,0,0,0,1)' },
    { perspective: '1000px' },
    { zoom: '2' },
    { transform: 'scale(0)' },
    { transformBox: 'stroke-box' },
    { transformBox: 'content-box', transform: 'rotate(10deg)', padding: '10px' },
  ])(
    'retains the original unsupported geometry verdict and recovers after it is removed: %j',
    async (unsupported) => {
      const supported = ref(false)
      const width = ref(100)
      const { host, errors } = await mount(
        motionComponent(definition(), ({ root }) =>
          h(
            'div',
            {
              style: { width: '400px', height: '200px', ...(supported.value ? {} : unsupported) },
            },
            [
              root(
                h('div', { 'data-item': '', style: { width: `${width.value}px`, height: '40px' } }),
              ),
            ],
          ),
        ),
      )
      const target = element(host)

      width.value = 200
      await flush()
      expect(target.style.transform).toBe('')
      supported.value = true
      width.value = 300
      await flush()
      expect(target.style.transform).toBe('')
      width.value = 400
      await flush()
      expect(target.style.transform).not.toBe('')
      expect(target.getBoundingClientRect().width).toBeCloseTo(300, 3)
      frame(1000)
      expect(target.getBoundingClientRect().width).toBeCloseTo(400, 3)
      expect(errors).toEqual([])
    },
  )
  it.each([true, false])(
    'retains child compensation across different timing and ownership boundaries (child ends first=%s)',
    async (childFirst) => {
      const expanded = ref(false)
      const source: Definition = {
        ...definition(),
        layers: [
          {
            name: 'base',
            targets: ['child', 'self'].map((name) => ({
              name,
              properties: [
                {
                  kind: 'layout',
                  name: '$layout',
                  axes: all,
                  timing: {
                    kind: 'tween',
                    durationMs: (name === 'child') === childFirst ? 250 : 1000,
                    easing: 'linear',
                  },
                },
              ],
            })),
          },
        ],
      }
      const { host, errors } = await mount(
        motionComponent(source, ({ root, target }) =>
          root(
            h(
              'div',
              {
                'data-item': '',
                style: { width: expanded.value ? '200px' : '100px', height: '100px' },
              },
              [
                target(
                  h('div', {
                    'data-child': '',
                    style: { width: expanded.value ? '40px' : '20px', height: '20px' },
                  }),
                  'child',
                ),
                h('div', { 'data-unregistered': '', style: { width: '20px', height: '20px' } }),
              ],
            ),
          ),
        ),
      )
      const child = element(host, '[data-child]')
      const unregistered = element(host, '[data-unregistered]')

      expanded.value = true
      await flush()
      expect(child.getBoundingClientRect().width).toBeCloseTo(20, 3)
      expect(unregistered.getBoundingClientRect().width).toBeCloseTo(10, 3)
      frame(250)
      expect(child.getBoundingClientRect().width).toBeCloseTo(childFirst ? 40 : 25, 3)
      expect(child.style.transform).not.toBe('')
      frame(250)
      expect(child.getBoundingClientRect().width).toBeCloseTo(childFirst ? 40 : 30, 3)
      frame(500)
      expect(child.style.transform).toBe('')
      expect(child.getBoundingClientRect().width).toBeCloseTo(40, 3)
      expect(unregistered.getBoundingClientRect().width).toBeCloseTo(20, 3)
      expect(errors).toEqual([])
    },
  )

  it.each([
    { interleave: false, resizeChild: false },
    { interleave: true, resizeChild: false },
    { interleave: false, resizeChild: true },
    { interleave: true, resizeChild: true },
  ])(
    'orders separate roots globally before child compensation: %j',
    async ({ interleave, resizeChild }) => {
      const expanded = ref(false)
      const remote = document.createElement('div')
      document.body.append(remote)
      hosts.push(remote)
      const childSource: Definition = {
        ...definition(),
        name: 'inner',
        layers: [
          {
            name: 'base',
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    kind: 'layout',
                    name: '$layout',
                    axes: all,
                    timing: { kind: 'tween', durationMs: 200, easing: 'linear' },
                  },
                ],
              },
            ],
          },
        ],
      }
      const child = motionComponent(childSource, ({ root }) =>
        root(
          h(
            'div',
            {
              'data-child': '',
              style: {
                position: 'relative',
                width: expanded.value && resizeChild ? '80px' : '40px',
                height: '20px',
                transformOrigin: '0 0',
              },
            },
            markers(),
          ),
        ),
      )
      const noise = motionComponent({ ...definition(), name: 'unrelated' }, ({ root }) =>
        root(h('aside', { style: { width: '10px', height: '10px' } })),
      )
      const component = motionComponent({ ...definition(), name: 'outer' }, ({ root }) =>
        root(
          h(
            'div',
            {
              'data-item': '',
              style: {
                position: 'relative',
                width: expanded.value ? '200px' : '100px',
                height: expanded.value ? '160px' : '80px',
                transformOrigin: '0 0',
              },
            },
            [h(child), ...(interleave ? [h(Teleport, { to: remote }, [h(noise)])] : [])],
          ),
        ),
      )
      const registrations: string[] = []
      const { host, errors } = await mount(component, {
        observe: (event, binding) => {
          if (event === 'mount') registrations.push(binding.label.trim())
        },
      })
      const target = element(host, '[data-child]')
      const original = corners(target)
      expect(registrations).toEqual(
        interleave ? ['inner', 'unrelated', 'outer'] : ['inner', 'outer'],
      )

      expanded.value = true
      await flush()

      for (const elapsed of [0, 100, 200, 500, 1000]) {
        frame(elapsed - (time - 1000))
        const width = resizeChild ? 40 + 40 * Math.min(1, elapsed / 200) : 40
        const expected = [
          original[0],
          { x: original[0].x + width, y: original[0].y },
          { x: original[0].x + width, y: original[0].y + 20 },
          { x: original[0].x, y: original[0].y + 20 },
        ]
        const actual = corners(target)

        for (let index = 0; index < actual.length; index++) {
          expect(Math.abs(actual[index].x - expected[index].x)).toBeLessThan(0.0005)
          expect(Math.abs(actual[index].y - expected[index].y)).toBeLessThan(0.0005)
        }
      }

      expect(target.style.transform).toBe('')
      expect(frames.size).toBe(0)
      expect(errors).toEqual([])
    },
  )

  it('uses browser easing and carries displayed edge velocity into a spring retarget', async () => {
    const width = ref(100)
    const spring = ref(false)
    const easing = 'cubic-bezier(.25, .1, .25, 1)'
    const source: Definition = {
      ...definition(),
      parameters: [{ name: 'spring', type: 'boolean' }],
      layers: [
        {
          name: 'base',
          targets: [
            {
              name: 'self',
              properties: [
                {
                  kind: 'layout',
                  name: '$layout',
                  axes: all,
                  timing: { kind: 'tween', durationMs: 1000, easing },
                },
              ],
            },
          ],
        },
        {
          name: 'spring',
          when: { kind: 'reference', path: ['spring'] },
          targets: [
            {
              name: 'self',
              properties: [
                {
                  kind: 'layout',
                  name: '$layout',
                  axes: all,
                  timing: { kind: 'spring-physics', stiffness: 300, damping: 25, mass: 1 },
                },
              ],
            },
          ],
        },
      ],
    }
    const { host, errors } = await mount(
      motionComponent(source, ({ root }) =>
        root(
          h('div', {
            'data-item': '',
            style: { width: `${width.value}px`, height: '40px' },
          }),
          { spring: spring.value },
        ),
      ),
    )
    const target = element(host)
    const control = document.createElement('div')
    control.style.cssText = 'width:100px;height:40px'
    host.append(control)
    const effect = control.animate([{ width: '100px' }, { width: '200px' }], {
      duration: 1000,
      easing,
      fill: 'both',
    })
    await effect.ready
    effect.pause()
    effect.currentTime = 250

    try {
      width.value = 200
      await flush()
      frame(249)
      // In this axis-aligned scene the browser's used matrix times its local
      // width gives displayed CSS pixels without quantizing two DOMRect edges.
      const usedWidth = () =>
        new DOMMatrix(getComputedStyle(target).transform).a *
        parseFloat(getComputedStyle(target).width)
      const earlier = usedWidth()
      frame(1)
      const before = target.getBoundingClientRect().width
      const beforeUsed = usedWidth()
      expect(before).toBeCloseTo(control.getBoundingClientRect().width, 1)
      const incoming = beforeUsed - earlier
      spring.value = true
      width.value = 300
      await flush()
      expect(target.getBoundingClientRect().width).toBeCloseTo(before, 3)
      frame(1)
      const outgoing = usedWidth() - beforeUsed
      // With k=300, damping=25 and a <120px remaining distance, one millisecond
      // contributes <.018px displacement from acceleration. The .03px budget
      // also covers backward/forward differencing and CSS matrix serialization.
      // Exact same-time DOM presentation is checked separately above.
      expect(Math.abs(outgoing - incoming)).toBeLessThan(0.03)
      frame(2000)
      expect(target.getBoundingClientRect().width).toBeCloseTo(300, 3)
      expect(target.style.transform).toBe('')
      expect(errors).toEqual([])
    } finally {
      effect.cancel()
      control.remove()
    }
  })
  it.each([false, true])(
    'settles active size correction when selection disables or removes size (position remains=%s)',
    async (position) => {
      const width = ref(100)
      const disabled = ref(false)
      const source: Definition = {
        ...definition(),
        parameters: [{ name: 'disabled', type: 'boolean' }],
        layers: [
          definition().layers[0],
          {
            name: 'disabled',
            when: { kind: 'reference', path: ['disabled'] },
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    kind: 'layout',
                    name: '$layout',
                    axes: { x: position, y: position, width: false, height: false },
                  },
                ],
              },
            ],
          },
        ],
      }
      const { host, errors } = await mount(
        motionComponent(source, ({ root }) =>
          root(
            h('div', {
              'data-item': '',
              style: { width: `${width.value}px`, height: '40px' },
            }),
            { disabled: disabled.value },
          ),
        ),
      )
      const target = element(host)
      width.value = 200
      await flush()
      frame(250)
      expect(target.getBoundingClientRect().width).toBeCloseTo(125, 3)

      disabled.value = true
      await flush()
      expect(target.style.transform).toBe('')
      expect(target.getBoundingClientRect().width).toBeCloseTo(200, 3)
      disabled.value = false
      width.value = 250
      await flush()
      expect(target.getBoundingClientRect().width).toBeCloseTo(200, 3)
      frame(1000)
      expect(target.getBoundingClientRect().width).toBeCloseTo(250, 3)
      expect(errors).toEqual([])
    },
  )

  it('overrides target CSS rotation while active and releases to the current class', async () => {
    const width = ref(100)
    const changed = ref(false)
    const { host, errors } = await mount(
      motionComponent(definition(), ({ root }) => [
        h(
          'style',
          '.liva-layout-css-before { transform: rotate(20deg) !important; } .liva-layout-css-after { transform: rotate(35deg) !important; }',
        ),
        root(
          h('div', {
            'data-item': '',
            class: changed.value ? 'liva-layout-css-after' : 'liva-layout-css-before',
            style: { width: `${width.value}px`, height: '40px' },
          }),
        ),
      ]),
    )
    const target = element(host)
    expect(new DOMMatrix(getComputedStyle(target).transform).b).not.toBe(0)

    width.value = 200
    await flush()
    expect(new DOMMatrix(getComputedStyle(target).transform).b).toBe(0)
    expect(target.style.getPropertyPriority('transform')).toBe('important')
    frame(250)
    changed.value = true
    await flush()
    expect(new DOMMatrix(getComputedStyle(target).transform).b).toBe(0)
    frame(750)

    expect(target.style.transform).toBe('')
    expect(new DOMMatrix(getComputedStyle(target).transform).b).toBeCloseTo(
      Math.sin((35 * Math.PI) / 180),
      5,
    )
    expect(errors).toEqual([])
  })

  it('keeps app-scoped active trajectories independent while sharing document measurement', async () => {
    const firstWidth = ref(100)
    const secondWidth = ref(100)
    const component = (width: typeof firstWidth) =>
      motionComponent(definition(), ({ root }) =>
        root(h('div', { 'data-item': '', style: { width: `${width.value}px`, height: '40px' } })),
      )
    const first = await mount(component(firstWidth))
    const second = await mount(component(secondWidth))
    const firstTarget = element(first.host)
    const secondTarget = element(second.host)

    secondWidth.value = 200
    await flush()
    frame(250)
    expect(secondTarget.getBoundingClientRect().width).toBeCloseTo(125, 3)
    firstWidth.value = 300
    await flush()
    expect(firstTarget.getBoundingClientRect().width).toBeCloseTo(100, 3)
    expect(secondTarget.getBoundingClientRect().width).toBeCloseTo(125, 3)
    frame(250)
    expect(firstTarget.getBoundingClientRect().width).toBeCloseTo(150, 3)
    expect(secondTarget.getBoundingClientRect().width).toBeCloseTo(150, 3)
    frame(1000)
    expect(firstTarget.style.transform).toBe('')
    expect(secondTarget.style.transform).toBe('')
    expect([...first.errors, ...second.errors]).toEqual([])
  })

  it('coordinates nested motion components before a common first frame', async () => {
    const expanded = ref(false)
    const child = motionComponent({ ...definition(), name: 'child' }, ({ root }) =>
      root(
        h('div', {
          'data-child': '',
          style: { width: expanded.value ? '40px' : '20px', height: '20px' },
        }),
      ),
    )
    const parent = motionComponent(definition(), ({ root }) =>
      root(
        h(
          'div',
          {
            'data-item': '',
            style: { width: expanded.value ? '200px' : '100px', height: '100px' },
          },
          [h(child)],
        ),
      ),
    )
    const { host, errors } = await mount(parent)
    const target = element(host, '[data-child]')

    expanded.value = true
    await flush()
    expect(target.getBoundingClientRect().width).toBeCloseTo(20, 3)
    frame(500)
    expect(target.getBoundingClientRect().width).toBeCloseTo(30, 3)
    frame(500)
    expect(target.getBoundingClientRect().width).toBeCloseTo(40, 3)
    expect(target.style.transform).toBe('')
    expect(errors).toEqual([])
  })

  it('repairs an already-planned descendant when a retained intermediate frame changes', async () => {
    const outerWidth = ref(100)
    const middleWidth = ref(40)
    // A 5/8 ancestor scale gives a displayed width of 20px. The 25%
    // sample toward 40px is then 25px, on every engine's layout grid.
    const innerWidth = ref(32)
    const inner = motionComponent(definition(), ({ root }) =>
      root(
        h('div', {
          'data-inner': '',
          style: { width: `${innerWidth.value}px`, height: '10px' },
        }),
      ),
    )
    const middle = motionComponent(definition(), ({ root }) =>
      root(
        h(
          'div',
          {
            style: {
              position: 'absolute',
              left: '50%',
              top: '0',
              width: `${middleWidth.value}px`,
              height: '30px',
            },
          },
          [h(inner)],
        ),
      ),
    )
    const outer = motionComponent(definition(), ({ root }) =>
      root(h('div', { style: { width: `${outerWidth.value}px`, height: '50px' } }, [h(middle)])),
    )
    const { host, errors } = await mount(
      defineComponent({
        setup: () => () =>
          h('main', { style: { position: 'relative', width: '400px' } }, [h(outer)]),
      }),
    )
    const target = element(host, '[data-inner]')
    middleWidth.value = 80
    await flush()
    frame(250)
    const before = target.getBoundingClientRect()
    const begin = vi.spyOn(LayoutCoordinator.prototype, 'begin')

    outerWidth.value = 200
    innerWidth.value = 40
    await flush()

    expect(begin).toHaveBeenCalledTimes(2)
    expect(target.getBoundingClientRect().x).toBeCloseTo(before.x, 3)
    expect(target.getBoundingClientRect().width).toBeCloseTo(before.width, 3)

    frame(250)
    expect(target.getBoundingClientRect().x).toBeCloseTo(before.x, 3)
    expect(target.getBoundingClientRect().width).toBeCloseTo(25, 3)
    expect(errors).toEqual([])
  })

  it('repairs a retained containing block when an ancestor expires during scoped capture', async () => {
    const outerWidth = ref(100)
    const middleWidth = ref(40)
    const innerWidth = ref(10)
    const inner = motionComponent(definition(), ({ root }) =>
      root(
        h('div', { 'data-inner': '', style: { width: `${innerWidth.value}px`, height: '10px' } }),
      ),
    )
    const middle = motionComponent(definition(), ({ root }) =>
      root(
        h(
          'div',
          {
            'data-middle': '',
            style: {
              position: 'absolute',
              left: '50%',
              top: '0',
              width: `${middleWidth.value}px`,
              height: '20px',
            },
          },
          [h(inner)],
        ),
      ),
    )
    const short: Definition = {
      ...definition(),
      layers: [
        {
          name: 'base',
          targets: [
            {
              name: 'self',
              properties: [
                {
                  kind: 'layout',
                  name: '$layout',
                  axes: all,
                  timing: { kind: 'tween', durationMs: 200, easing: 'linear' },
                },
              ],
            },
          ],
        },
      ],
    }
    const outer = motionComponent(short, ({ root }) =>
      root(
        h('div', { 'data-outer': '', style: { width: `${outerWidth.value}px`, height: '50px' } }, [
          h(middle),
        ]),
      ),
    )
    const { host, errors } = await mount(
      defineComponent({
        setup: () => () =>
          h('main', { style: { position: 'relative', width: '400px' } }, [h(outer)]),
      }),
    )
    const target = element(host, '[data-inner]')
    const middleTarget = element(host, '[data-middle]')
    const outerTarget = element(host, '[data-outer]')
    const before = target.getBoundingClientRect()

    outerWidth.value = 200
    middleWidth.value = 80
    await flush()
    frame(199)

    expect(outerTarget.style.transform).not.toBe('')
    expect(middleTarget.style.transform).not.toBe('')
    expect(target.getBoundingClientRect().x).toBeCloseTo(before.x, 3)

    // Cross the ancestor's deadline without giving RAF a chance to release it.
    time += 2
    innerWidth.value = 20
    await flush()

    expect(outerTarget.style.transform).toBe('')
    expect(middleTarget.style.transform).not.toBe('')
    expect(target.getBoundingClientRect().x).toBeCloseTo(before.x, 3)
    expect(errors).toEqual([])
  })

  it.each(['parent', 'child'] as const)(
    'keeps an absolute child on its trajectory when the %s projects first',
    async (first) => {
      const parentWidth = ref(100)
      const childWidth = ref(40)
      const child = motionComponent({ ...definition(), name: 'child' }, ({ root }) =>
        root(
          h('div', {
            'data-child': '',
            style: {
              position: 'absolute',
              left: '50%',
              width: `${childWidth.value}px`,
              height: '20px',
            },
          }),
        ),
      )
      const parent = motionComponent(definition(), ({ root }) =>
        root(
          h(
            'div',
            {
              'data-item': '',
              style: { width: `${parentWidth.value}px`, height: '100px' },
            },
            [h(child)],
          ),
        ),
      )
      const { host, errors } = await mount(
        defineComponent({
          setup: () => () =>
            h('section', { style: { width: '400px', position: 'relative' } }, [h(parent)]),
        }),
      )
      const target = element(host, '[data-child]')
      const naturalX = target.getBoundingClientRect().x

      if (first === 'parent') parentWidth.value = 200
      else childWidth.value = 80
      await flush()
      frame(250)

      const before = target.getBoundingClientRect()
      const read = vi.spyOn(target, 'getBoundingClientRect')
      const readsDuringFinish: number[] = []
      // Retain the method only to invoke it with the real coordinator in the spy.
      // eslint-disable-next-line typescript/unbound-method
      const finish = LayoutCoordinator.prototype.finish
      vi.spyOn(LayoutCoordinator.prototype, 'finish').mockImplementation(function (
        this: LayoutCoordinator,
      ) {
        const start = read.mock.calls.length
        finish.call(this)
        readsDuringFinish.push(read.mock.calls.length - start)
      })

      if (first === 'parent') childWidth.value = 80
      else parentWidth.value = 200
      await flush()

      expect(readsDuringFinish.some((count) => count > 0)).toBe(first === 'parent')
      expect(target.getBoundingClientRect().x).toBeCloseTo(before.x, 3)
      expect(target.getBoundingClientRect().width).toBeCloseTo(before.width, 3)

      window.dispatchEvent(new Event('resize'))
      frame(250)

      const expectedX = first === 'parent' ? before.x + (naturalX - before.x) * 0.25 : naturalX
      const expectedWidth = first === 'parent' ? before.width + (80 - before.width) * 0.25 : 60
      expect(target.style.transform).not.toBe('')
      // Firefox rounds used positions to a 1/60 CSS-pixel layout grid.
      expect(Math.abs(target.getBoundingClientRect().x - expectedX)).toBeLessThan(1 / 60)
      expect(target.getBoundingClientRect().width).toBeCloseTo(expectedWidth, 3)

      frame(750)
      expect(target.getBoundingClientRect().x).toBeCloseTo(naturalX, 3)
      expect(target.getBoundingClientRect().width).toBeCloseTo(80, 3)
      expect(target.style.transform).toBe('')
      expect(errors).toEqual([])
    },
  )

  it.each(['directive update', 'external edit'] as const)(
    'retains an absolute trajectory when its projecting ancestor changes border through a %s',
    async (source) => {
      const parentWidth = ref(100)
      const childWidth = ref(40)
      const border = ref(0)
      const child = motionComponent(definition(), ({ root }) =>
        root(
          h('div', {
            'data-child': '',
            style: {
              position: 'absolute',
              left: '50%',
              width: `${childWidth.value}px`,
              height: '20px',
            },
          }),
        ),
      )
      const parent = motionComponent(definition(), ({ root }) =>
        root(
          h(
            'div',
            {
              'data-item': '',
              style: {
                boxSizing: 'border-box',
                width: `${parentWidth.value}px`,
                height: '80px',
                borderLeft: `${border.value}px solid transparent`,
              },
            },
            [h(child)],
          ),
        ),
      )
      const { host, errors } = await mount(
        defineComponent({
          setup: () => () =>
            h('section', { style: { width: '400px', position: 'relative' } }, [h(parent)]),
        }),
      )
      const target = element(host, '[data-child]')
      const ancestor = element(host)
      const destinationX = target.getBoundingClientRect().x

      parentWidth.value = 200
      await flush()
      frame(100)
      childWidth.value = 80
      await flush()
      frame(150)
      const before = target.getBoundingClientRect()
      const parentBox = ancestor.getBoundingClientRect()

      if (source === 'directive update') {
        border.value = 20
        await flush()
      } else {
        ancestor.style.borderLeftWidth = '20px'
        window.dispatchEvent(new Event('resize'))
        frame(0)
        await Promise.resolve()
      }

      expect(ancestor.getBoundingClientRect().width).toBeCloseTo(parentBox.width, 3)
      expect(target.getBoundingClientRect().x).toBeCloseTo(before.x, 3)
      expect(target.getBoundingClientRect().width).toBeCloseTo(before.width, 3)

      frame(850)
      expect(target.getBoundingClientRect().x).toBeCloseTo(destinationX, 3)
      expect(target.getBoundingClientRect().width).toBeCloseTo(80, 3)
      expect(errors).toEqual([])
    },
  )

  it('keeps the visible trajectory when an ordinary Vue update changes its CSS transform origin', async () => {
    const width = ref(100)
    const movedOrigin = ref(false)
    const child = motionComponent(definition(), ({ root }) =>
      root(
        h('div', {
          'data-item': '',
          style: { width: `${width.value}px`, height: '40px', transformOrigin: 'var(--origin)' },
        }),
      ),
    )
    const { host, errors } = await mount(
      defineComponent({
        setup: () => () =>
          h('main', { style: { '--origin': movedOrigin.value ? '0 0' : '50% 50%' } }, [h(child)]),
      }),
    )
    const receiver = element(host)
    const x = receiver.getBoundingClientRect().x
    width.value = 200
    await flush()
    frame(250)
    const begin = vi.spyOn(LayoutCoordinator.prototype, 'begin')

    movedOrigin.value = true
    await flush()
    window.dispatchEvent(new Event('resize'))
    frame(0)
    await flush()

    expect(begin).not.toHaveBeenCalled()
    expect(receiver.getBoundingClientRect().x).toBeCloseTo(x, 3)
    expect(receiver.getBoundingClientRect().width).toBeCloseTo(125, 3)

    frame(250)
    expect(receiver.getBoundingClientRect().x).toBeCloseTo(x, 3)
    expect(receiver.getBoundingClientRect().width).toBeCloseTo(150, 3)
    expect(errors).toEqual([])
  })

  it('recalculates an absolute renderer offset when its natural position is unchanged', async () => {
    const parentWidth = ref(100)
    const childWidth = ref(40)
    const inset = ref('50%')
    const child = motionComponent(definition(), ({ root }) =>
      root(
        h('div', {
          'data-child': '',
          style: {
            position: 'absolute',
            left: 'var(--offset)',
            top: '0',
            width: `${childWidth.value}px`,
            height: '20px',
          },
        }),
      ),
    )
    const parent = motionComponent(definition(), ({ root }) =>
      root(h('div', { style: { width: `${parentWidth.value}px`, height: '80px' } }, [h(child)])),
    )
    const { host, errors } = await mount(
      defineComponent({
        setup: () => () =>
          h('main', { style: { position: 'relative', width: '400px', '--offset': inset.value } }, [
            h(parent),
          ]),
      }),
    )
    const receiver = element(host, '[data-child]')
    const x = receiver.getBoundingClientRect().x
    parentWidth.value = 200
    childWidth.value = 80
    await flush()
    frame(250)
    const begin = vi.spyOn(LayoutCoordinator.prototype, 'begin')

    inset.value = '200px'
    await flush()
    window.dispatchEvent(new Event('resize'))
    frame(0)
    await flush()

    expect(begin).not.toHaveBeenCalled()
    expect(receiver.getBoundingClientRect().x).toBeCloseTo(x, 3)
    expect(receiver.getBoundingClientRect().width).toBeCloseTo(50, 3)

    frame(250)
    expect(receiver.getBoundingClientRect().x).toBeCloseTo(x, 3)
    expect(receiver.getBoundingClientRect().width).toBeCloseTo(60, 3)
    expect(errors).toEqual([])
  })

  it.each(['different CSS endpoint', 'boxless receiver'] as const)(
    'releases a child projection when its ancestor ends and leaves a %s',
    async (reason) => {
      const parentWidth = ref(100)
      const childWidth = ref(40)
      const earlierWidth = ref(20)
      const earlier: Definition = {
        name: 'earlier',
        layers: [
          {
            name: 'base',
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    kind: 'layout',
                    name: '$layout',
                    axes: all,
                    timing: { kind: 'tween', durationMs: 2000, easing: 'linear' },
                  },
                ],
              },
            ],
          },
        ],
      }
      const earlierChild = motionComponent(earlier, ({ root }) =>
        root(
          h('div', {
            'data-earlier-child': '',
            style: { width: `${earlierWidth.value}px`, height: '20px' },
          }),
        ),
      )
      const child = motionComponent(definition(), ({ root }) =>
        root(
          h('div', {
            'data-child': '',
            style: { width: `${childWidth.value}px`, height: '40px', marginLeft: '20px' },
          }),
        ),
      )
      const parent = motionComponent(definition(), ({ root }) =>
        root(
          h(
            'div',
            {
              'data-item': '',
              style: {
                width: `${parentWidth.value}px`,
                height: '80px',
                transform: 'rotate(45deg)',
                transformOrigin: '0 0',
              },
            },
            [h(earlierChild), h(child)],
          ),
        ),
      )
      const { host, errors } = await mount(parent)
      const ancestor = element(host)
      const receiver = element(host, '[data-child]')
      const previouslyRunning = element(host, '[data-earlier-child]')

      earlierWidth.value = 60
      await flush()
      parentWidth.value = 200
      await flush()
      frame(400)
      childWidth.value = 80
      await flush()
      frame(599)
      expect(receiver.style.transform).not.toBe('')

      if (reason === 'boxless receiver') receiver.style.display = 'none'
      frame(1)

      expect(ancestor.style.transform).toBe('rotate(45deg)')
      expect(receiver.style.transform).toBe('')
      expect(previouslyRunning.style.transform).not.toBe('')
      const endpoint = receiver.getBoundingClientRect()

      frame(400)
      expect(receiver.getBoundingClientRect().x).toBeCloseTo(endpoint.x, 3)
      expect(receiver.getBoundingClientRect().height).toBeCloseTo(endpoint.height, 3)
      expect(errors).toEqual([])
    },
  )

  it('reports a failed background frame repair and releases both projections', async () => {
    const parentWidth = ref(100)
    const childWidth = ref(40)
    const child = motionComponent(definition(), ({ root }) =>
      root(
        h('div', { 'data-child': '', style: { width: `${childWidth.value}px`, height: '20px' } }),
      ),
    )
    const parent = motionComponent(definition(), ({ root }) =>
      root(
        h(
          'div',
          { 'data-parent': '', style: { width: `${parentWidth.value}px`, height: '40px' } },
          [h(child)],
        ),
      ),
    )
    const { host, errors } = await mount(parent)
    const target = element(host, '[data-child]')
    childWidth.value = 80
    await flush()
    frame(250)

    const cause = new Error('Retained receiver frame repair failed')
    vi.spyOn(target, 'getBoundingClientRect').mockImplementationOnce(() => {
      throw cause
    })
    parentWidth.value = 180
    await flush()

    expect(errors.map((diagnostic) => diagnostic.error)).toEqual([cause])
    expect(target.getAnimations()).toEqual([])
    expect(element(host, '[data-parent]').getAnimations()).toEqual([])
    expect(frames.size).toBe(0)
  })

  it('reports both the destination read failure and the retained ancestor restoration failure', async () => {
    const parentWidth = ref(100)
    const childWidth = ref(40)
    const child = motionComponent(definition(), ({ root }) =>
      root(
        h('div', { 'data-child': '', style: { width: `${childWidth.value}px`, height: '20px' } }),
      ),
    )
    const parent = motionComponent(definition(), ({ root }) =>
      root(h('div', { style: { width: `${parentWidth.value}px`, height: '40px' } }, [h(child)])),
    )
    const { host, errors } = await mount(parent)
    const target = element(host, '[data-child]')
    parentWidth.value = 180
    await flush()
    frame(250)

    const cause = new Error('Destination geometry read failed')
    const cleanup = new Error('Retained ancestor restoration failed')
    const read = target.getBoundingClientRect.bind(target)
    let suspended = false
    vi.spyOn(target, 'getBoundingClientRect').mockImplementation(() => {
      if (suspended) throw cause
      return read()
    })
    // Retain the method only to invoke it with the real receiver in the spy.
    // eslint-disable-next-line typescript/unbound-method
    const suspend = LayoutExecution.prototype.suspendLayout
    vi.spyOn(LayoutExecution.prototype, 'suspendLayout').mockImplementation(function (
      this: LayoutExecution,
      elements,
    ) {
      const restore = suspend.call(this, elements)
      suspended = true

      return () => {
        suspended = false
        restore()
        throw cleanup
      }
    })

    childWidth.value = 80
    await flush()

    expect(errors).toHaveLength(1)
    expect(errors[0].error).toBeInstanceOf(AggregateError)
    expect(errors[0].error).toMatchObject({ cause, errors: [cause, cleanup] })
    expect(target.getAnimations()).toEqual([])
  })

  it.each([false, true])(
    'keeps target transform ownership separate from absolute-child containing-block changes (initial transform=%s)',
    async (initialTransform) => {
      const output = vi.spyOn(LayoutExecution.prototype, 'layoutTransform')
      const width = ref(200)
      const transformed = ref(initialTransform)
      const source: Definition = {
        ...definition(),
        layers: [
          {
            name: 'base',
            targets: ['self', 'child'].map((name) => ({
              name,
              properties: [
                {
                  kind: 'layout',
                  name: '$layout',
                  axes: all,
                  timing: { kind: 'tween', durationMs: 1000, easing: 'linear' },
                },
              ],
            })),
          },
        ],
      }
      const { host, errors } = await mount(
        motionComponent(source, ({ root, target }) => [
          h(
            'style',
            '.liva-cb-transform { transform: rotate(0deg) !important; } .liva-cb-natural { transform: none !important; }',
          ),
          h(
            'div',
            {
              'data-reference': '',
              style: { position: 'relative', width: '400px', height: '300px' },
            },
            [
              root(
                h(
                  'div',
                  {
                    'data-item': '',
                    class: transformed.value ? 'liva-cb-transform' : 'liva-cb-natural',
                    style: { width: `${width.value}px`, height: '100px' },
                  },
                  [
                    target(
                      h(
                        'div',
                        {
                          'data-child': '',
                          style: {
                            position: 'absolute',
                            left: '25%',
                            top: '20%',
                            width: '50%',
                            height: '50%',
                          },
                        },
                        markers(),
                      ),
                      'child',
                    ),
                  ],
                ),
              ),
            ],
          ),
        ]),
      )
      const reference = element(host, '[data-reference]')
      const parent = element(host)
      const child = element(host, '[data-child]')
      const twin = reference.cloneNode(true)
      if (!(twin instanceof HTMLElement)) throw new Error('Expected HTML twin')
      host.append(twin)
      const twinParent = element(twin)
      const twinChild = element(twin, '[data-child]')
      twinParent.style.width = '300px'
      twinParent.className = initialTransform ? 'liva-cb-natural' : 'liva-cb-transform'
      const expected = readLayoutBounds(twinChild, twin)

      try {
        width.value = 300
        await flush()
        frame(250)
        const before = corners(child)
        const oldWidth = child.getBoundingClientRect().width
        expect(oldWidth).toBe(initialTransform ? 112.5 : 200)
        transformed.value = !initialTransform
        await flush()
        expect(parent.getBoundingClientRect().width).toBeCloseTo(225, 3)
        corners(child).forEach((point, index) => {
          expect(point.x).toBeCloseTo(before[index].x, 3)
          expect(point.y).toBeCloseTo(before[index].y, 3)
        })
        frame(0)
        await flush()
        frame(750)
        expect(parent.style.transform).toBe('')
        const desiredWidth = oldWidth + (expected.width - oldWidth) * 0.75
        const desiredHeight = initialTransform ? 125 : 75
        const desiredX = initialTransform ? 89.0625 : 81.25
        const desiredY = initialTransform ? 50 : 30
        const naturalX = initialTransform ? 100 : 75
        const naturalY = initialTransform ? 60 : 20
        twinChild.style.transformOrigin = '0 0'
        twinChild.style.transform = `matrix(${desiredWidth / expected.width}, 0, 0, ${desiredHeight / expected.height}, ${desiredX - naturalX}, ${desiredY - naturalY})`
        const published = output.mock.calls
          .toReversed()
          .find(([receiver, transform]) => receiver === child && transform !== undefined)?.[1]
        if (!published) throw new Error('Expected active child projection output')
        // Inspect the actual published numeric matrix before CSSOM shortens its
        // decimal serialization; the independent native control below verifies rendering.
        const numericWidth = new DOMMatrix(published).a * parseFloat(getComputedStyle(child).width)
        expect(numericWidth).toBeCloseTo(desiredWidth, 3)
        // At 178.125px Firefox exposes 178.13333px for both this independently
        // authored native control and the projection. Compare native corners in
        // the same local reference basis; do not relax the .0005px bound.
        expect(child.getBoundingClientRect().width).toBeCloseTo(
          twinChild.getBoundingClientRect().width,
          3,
        )
        const originalReference = reference.getBoundingClientRect()
        const twinReference = twin.getBoundingClientRect()
        const controlCorners = corners(twinChild)
        corners(child).forEach((point, index) => {
          expect(point.x - originalReference.x).toBeCloseTo(
            controlCorners[index].x - twinReference.x,
            3,
          )
          expect(point.y - originalReference.y).toBeCloseTo(
            controlCorners[index].y - twinReference.y,
            3,
          )
        })
        twinChild.style.transform = ''

        frame(250)
        expect(child.style.transform).toBe('')
        expect(readLayoutBounds(child, reference)).toEqual(expected)
        expect(errors).toEqual([])
      } finally {
        twin.remove()
      }
    },
  )

  it('ignores hidden external target rotation changes while detecting real fractional layout movement', async () => {
    const width = ref(100)
    const { host, errors } = await mount(
      motionComponent(definition(), ({ root }) => [
        h(
          'style',
          '.liva-hidden-before { transform: rotate(20deg) !important; } .liva-hidden-after { transform: rotate(35deg) !important; }',
        ),
        root(
          h('div', {
            'data-item': '',
            class: 'liva-hidden-before',
            style: { width: `${width.value}px`, height: '40px' },
          }),
        ),
      ]),
    )
    const target = element(host)
    width.value = 200
    await flush()
    frame(250)
    target.className = 'liva-hidden-after'
    window.dispatchEvent(new Event('resize'))
    frame(0)
    expect(target.style.transform).not.toBe('')
    expect(new DOMMatrix(getComputedStyle(target).transform).a).toBeCloseTo(0.625, 5)
    target.style.marginLeft = '.125px'
    window.dispatchEvent(new Event('resize'))
    frame(0)
    expect(target.style.transform).toBe('')
    expect(new DOMMatrix(getComputedStyle(target).transform).b).toBeCloseTo(
      Math.sin((35 * Math.PI) / 180),
      5,
    )
    expect(errors).toEqual([])
  })
  it.each(['capture', 'destination'] as const)(
    'reports original %s failure and accepts a later Vue update',
    async (phase) => {
      const width = ref(100)
      const { host, errors, app } = await mount(
        motionComponent(definition(), ({ root }) =>
          root(h('div', { 'data-item': '', style: { width: `${width.value}px`, height: '40px' } })),
        ),
      )
      const target = element(host)
      const handled: unknown[] = []
      app.config.errorHandler = (error) => {
        handled.push(error)
      }
      width.value = 200
      await flush()
      frame(250)
      const cause = new Error(`${phase} failed`)
      const read = target.getBoundingClientRect.bind(target)
      let fail = true
      vi.spyOn(target, 'getBoundingClientRect').mockImplementation(() => {
        if (fail && (phase === 'capture' || target.style.width === '300px')) {
          fail = false
          throw cause
        }
        return read()
      })

      width.value = 300
      await flush()
      await flush()

      expect(errors.map((error) => error.error)).toEqual([cause])
      expect(handled).toEqual(phase === 'capture' ? [cause] : [])
      expect(target.style.transform).toBe('')
      width.value = 400
      await flush()
      expect(target.getBoundingClientRect().width).toBeCloseTo(300, 3)
      frame(1000)
      expect(target.getBoundingClientRect().width).toBeCloseTo(400, 3)
    },
  )

  it.each([
    { scope: 'root', failing: 'self', notifyFails: false },
    { scope: 'named', failing: 'first', notifyFails: false },
    { scope: 'owned', failing: 'first', notifyFails: false },
    { scope: 'owned', failing: 'second', notifyFails: true },
  ])(
    'releases $scope Presence registrations after a native $failing capture failure',
    async ({ scope, failing, notifyFails }) => {
      const shown = ref(true)
      const width = ref(100)
      const entries = new Map(
        ['self', 'first', 'second'].map((name) => [name, new PresenceEntry()]),
      )
      const bindings = new Set<InstanceBinding>()
      const cause = new Error('Native paint capture failed')
      const notificationCause = new Error('Unmount observer failed')
      const handled: unknown[] = []
      const source: Definition = {
        ...definition(),
        layers: [
          {
            name: 'base',
            targets: ['self', 'first', 'second'].map((name) => ({
              name,
              properties: definition().layers[0].targets[0].properties,
            })),
          },
        ],
        leave: {
          timing: { kind: 'tween', durationMs: 1000, easing: 'linear' },
          targets: ['self', 'first', 'second'].map((name) => ({
            name,
            properties: [
              {
                name: 'border-radius',
                keyframes: [{ offset: 1, value: { kind: 'literal', value: '0px' } }],
              },
            ],
          })),
        },
      }
      // Every caller uses one of the three names initialized in entries above.
      const metadata = (name: string, include: boolean) => ({
        owner: ['root'],
        value: {},
        entries: include ? [entries.get(name)!] : undefined,
      })

      const component = defineComponent({
        livaDefinitions: [source],
        setup() {
          const root = resolveDirective('liva')!
          const target = resolveDirective('liva-target')!
          const child = (name: string) =>
            withDirectives(
              h('div', {
                'data-capture': name,
                style: { width: `${width.value}px`, height: '40px', borderRadius: '8px' },
              }),
              [[target, metadata(name, scope !== 'root'), name, { compiled: true }]],
            )

          return () =>
            shown.value || scope === 'named'
              ? withDirectives(
                  h(
                    'section',
                    {
                      'data-capture': 'self',
                      style: { width: `${width.value}px`, borderRadius: '8px' },
                    },
                    shown.value ? [child('first'), child('second')] : [],
                  ),
                  [[root, metadata('self', scope === 'root'), source.name, { compiled: true }]],
                )
              : null
        },
      })
      const { host, app, errors } = await mount(component, {
        observe(event, binding) {
          if (event === 'mount') bindings.add(binding)
          if (event === 'unmount') {
            bindings.delete(binding)
            if (notifyFails) throw notificationCause
          }
        },
      })
      app.config.errorHandler = (error) => handled.push(error)
      await nativeTurn()
      frame(0)
      const previous = [...bindings]
      width.value = 200
      await flush()
      const receiver = element(host, `[data-capture="${failing}"]`)
      expect(receiver.style.transform).not.toBe('')
      const captured = vi.spyOn(PresenceExecution.prototype, 'capturePresence')
      // The wrapper retains this native method only for explicit .call(this).
      // eslint-disable-next-line typescript/unbound-method
      const set = KeyframeEffect.prototype.setKeyframes
      let injected = false
      vi.spyOn(KeyframeEffect.prototype, 'setKeyframes').mockImplementation(function (
        this: KeyframeEffect,
        keyframes,
      ) {
        const properties = Object.keys(
          Array.isArray(keyframes) ? (keyframes[0] ?? {}) : (keyframes ?? {}),
        )

        if (!injected && this.target === receiver && properties.join(',') === 'transform') {
          injected = true
          throw cause
        }
        set.call(this, keyframes)
      })

      shown.value = false
      await flush()

      expect(injected).toBe(true)
      expect([...entries.values()].every((entry) => entry.targets.size === 0)).toBe(true)
      expect(receiver.getAnimations()).toEqual([])
      expect(captured.mock.calls.map(([, names]) => names)).toEqual(
        scope === 'root' ? [['self']] : [['first'], ['second']],
      )
      expect(handled).toHaveLength(1)
      const failure = handled[0]
      expect(failure instanceof AggregateError ? failure.cause : failure).toBe(cause)
      expect(failure instanceof AggregateError ? failure.errors : []).toEqual(
        notifyFails ? [cause, notificationCause] : [],
      )
      expect(
        previous.every((binding) => binding.runtime.isDisposed && binding.bounds() === undefined),
      ).toBe(scope !== 'named')
      expect(bindings.size).toBe(scope === 'named' ? 1 : 0)

      shown.value = true
      await flush()
      width.value = 300
      await flush()
      frame(1000)

      expect(element(host, '[data-capture="self"]').getBoundingClientRect().width).toBe(300)
      expect(bindings.size).toBe(1)

      apps.splice(apps.indexOf(app), 1)
      app.unmount()
      await flush()

      expect(bindings.size).toBe(0)
      expect(host.getAnimations({ subtree: true })).toEqual([])
      expect(errors).toEqual([])
    },
  )

  it('reports registration cleanup failure and still disposes the removed executor', async () => {
    const width = ref(100)
    const shown = ref(true)
    let armed = false
    const child = defineComponent({
      livaDefinitions: [definition()],
      beforeUnmount() {
        armed = true
      },
      setup() {
        const directive = resolveDirective('liva')!
        return () =>
          withDirectives(
            h('div', { 'data-item': '', style: { width: `${width.value}px`, height: '40px' } }),
            [[directive, {}, 'item']],
          )
      },
    })
    const component = defineComponent({ setup: () => () => (shown.value ? h(child) : null) })
    const { host, errors } = await mount(component)
    const target = element(host)
    width.value = 200
    await flush()
    const cause = new Error('Registration restoration failed')
    // Retain only for explicit .call(this) in the fault-injection wrapper.
    // eslint-disable-next-line typescript/unbound-method
    const restore = LayoutExecution.prototype.layoutTransform
    let fail = true
    vi.spyOn(LayoutExecution.prototype, 'layoutTransform').mockImplementation(function (
      this: LayoutExecution,
      receiver,
      transform,
    ) {
      if (receiver === target && armed && transform === undefined && fail) {
        fail = false
        throw cause
      }
      restore.call(this, receiver, transform)
    })

    shown.value = false
    await flush()

    expect(errors.map((error) => ({ code: error.code, error: error.error }))).toEqual([
      { code: 'vue.layout-disposal', error: cause },
    ])
    expect(target.style.transform).toBe('')
    expect(target.getAnimations()).toEqual([])
    expect(frames.size).toBe(0)
  })
  it.each(
    [false, true].flatMap((important) =>
      ['idle', 'paused', 'running'].map((mode) => ({ important, mode })),
    ),
  )(
    'owns target transform output over CSS transitions and releases current CSS without touching opacity: %j',
    async ({ important, mode }) => {
      const width = ref(100)
      const source: Definition = {
        ...definition(),
        layers: [
          {
            name: 'base',
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    kind: 'layout',
                    name: '$layout',
                    axes: { x: false, y: false, width: true, height: false },
                    timing: { kind: 'tween', durationMs: 1000, easing: 'linear' },
                  },
                ],
              },
            ],
          },
        ],
      }
      const priority = important ? '!important' : ''
      const { host, errors } = await mount(
        motionComponent(source, ({ root }) => [
          h(
            'style',
            `.liva-owned-transition { transform:translateX(0px) ${priority}; opacity:1; transition:transform 1000ms linear, opacity 1000ms linear; } .liva-owned-transition.shifted { transform:translateX(80px) ${priority}; opacity:.5; } .liva-owned-transition.current { transform:translateX(120px) ${priority}; }`,
          ),
          root(
            h('div', {
              'data-item': '',
              class: 'liva-owned-transition',
              style: { width: `${width.value}px`, height: '40px', transformOrigin: '0 0' },
            }),
          ),
        ]),
      )
      const target = element(host)
      let opacity: Animation | undefined
      const events: string[] = []
      target.addEventListener('transitioncancel', (event) => events.push(event.propertyName))

      if (mode !== 'idle') {
        getComputedStyle(target).getPropertyValue('transform')
        target.classList.add('shifted')
        await nativeTurn()
        const effects = target
          .getAnimations()
          .filter((animation): animation is CSSTransition => animation instanceof CSSTransition)
        const transform = effects.find((animation) => animation.transitionProperty === 'transform')
        opacity = effects.find((animation) => animation.transitionProperty === 'opacity')
        if (!transform || !opacity)
          throw new Error('Expected real source transform and opacity transitions')
        await Promise.all(effects.map((animation) => animation.ready))
        if (mode === 'paused') {
          transform.pause()
          transform.currentTime = 400
          opacity.pause()
          opacity.currentTime = 250
        }
      }
      const opacityEffect = opacity?.effect
      const opacityTime = opacity?.currentTime
      const opacityStart = opacity?.startTime
      const completion = opacity?.finished
      const reference = document.createElement('div')
      reference.style.cssText = 'width:200px;height:40px;transform-origin:0 0'
      host.append(reference)
      const native = reference.animate([{ transform: 'scaleX(.5)' }, { transform: 'scaleX(1)' }], {
        duration: 1000,
        fill: 'both',
        easing: 'linear',
      })
      native.pause()
      native.currentTime = 0

      try {
        width.value = 200
        await flush()
        expect(target.getBoundingClientRect().width).toBeCloseTo(
          reference.getBoundingClientRect().width,
          3,
        )
        for (const delta of [250, 250]) {
          frame(delta)
          native.currentTime = time - 1000
          expect(target.getBoundingClientRect().width).toBeCloseTo(
            reference.getBoundingClientRect().width,
            3,
          )
        }
        target.classList.add('current')
        await flush()
        frame(500)
        expect(target.style.transform).toBe('')
        expect(target.getBoundingClientRect().width).toBeCloseTo(200, 3)
        expect(new DOMMatrix(getComputedStyle(target).transform).e).toBeCloseTo(120, 3)
        expect(target.getAnimations()).toHaveLength(mode === 'idle' ? 0 : 1)
        expect(target.getAnimations()[0]).toBe(opacity)
        expect(opacity?.effect).toBe(opacityEffect)
        expect(opacity?.startTime).toBe(opacityStart)
        expect(opacity?.finished).toBe(completion)
        expect(events.filter((property) => property === 'opacity')).toEqual([])
        expect(mode === 'paused' ? opacity?.currentTime : undefined).toBe(
          mode === 'paused' ? opacityTime : undefined,
        )
        if (mode === 'running') {
          await nativeTurn()
          await nativeTurn()
        }
        expect(mode === 'running' ? Number(opacity?.currentTime) > Number(opacityTime) : true).toBe(
          true,
        )
        if (opacity) {
          opacity.finish()
          await completion
        }
        expect(errors).toEqual([])
      } finally {
        native.cancel()
        reference.remove()
      }
    },
  )
  it('retries a failed transient observation cancellation through coordinator recovery and disposal', async () => {
    const width = ref(100)
    const { host, errors, app } = await mount(
      motionComponent(definition(), ({ root }) =>
        h(
          'div',
          {
            'data-ancestor': '',
            style: {
              width: '400px',
              height: '200px',
              transform: 'rotate(25deg)',
              transformOrigin: '0 0',
            },
          },
          [
            root(
              h('div', { 'data-item': '', style: { width: `${width.value}px`, height: '40px' } }),
            ),
          ],
        ),
      ),
    )
    const target = element(host)
    const handled: unknown[] = []
    app.config.errorHandler = (error) => {
      handled.push(error)
    }
    width.value = 200
    await flush()
    frame(250)
    const cause = new Error('Transient observation cancellation failed once')
    const held: Animation[] = []
    let restoring = false
    let fail = true
    // Retain native methods only for explicit .call(this) in the wrappers below.
    // eslint-disable-next-line typescript/unbound-method
    const observeLayout = LayoutExecution.prototype.layoutMeasure
    // eslint-disable-next-line typescript/unbound-method
    const cancel = Animation.prototype.cancel
    vi.spyOn(LayoutExecution.prototype, 'layoutMeasure').mockImplementation(function (
      this: LayoutExecution,
      receiver,
      properties,
    ) {
      const restore = observeLayout.call(this, receiver, properties)
      return () => {
        restoring = true
        try {
          restore()
        } finally {
          restoring = false
        }
      }
    })
    vi.spyOn(Animation.prototype, 'cancel').mockImplementation(function (this: Animation) {
      const first =
        this.effect instanceof KeyframeEffect ? this.effect.getKeyframes()[0] : undefined
      if (
        restoring &&
        fail &&
        first &&
        'rotate' in first &&
        'translate' in first &&
        'scale' in first
      ) {
        fail = false
        held.push(this)
        throw cause
      }
      cancel.call(this)
    })

    width.value = 300
    await flush()
    await flush()

    expect(held).toHaveLength(1)
    expect(held[0].playState).toBe('idle')
    expect(errors.map((error) => error.error)).toEqual([cause])
    expect(handled).toEqual([cause])
    width.value = 400
    await flush()
    frame(1000)
    expect(held[0].playState).toBe('idle')
    expect(target.style.transform).toBe('')
    app.unmount()
    apps.splice(apps.indexOf(app), 1)
    expect(held[0].playState).toBe('idle')
    expect(target.getAnimations()).toEqual([])
  })

  it('does not recreate runtimes from queued directive hooks after onDiagnostic unmounts the app', async () => {
    const parentWidth = ref(100)
    const childWidth = ref(40)
    const childSource: Definition = {
      ...definition(),
      name: 'child',
      layers: [
        {
          ...definition().layers[0],
          targets: [...definition().layers[0].targets, { name: 'label', properties: [] }],
        },
      ],
    }
    const child = motionComponent(childSource, ({ root, target }) =>
      root(
        h('div', { 'data-child': '', style: { width: `${childWidth.value}px`, height: '30px' } }, [
          target(
            h('span', { style: { display: 'block', width: `${childWidth.value}px` } }, 'label'),
            'label',
          ),
        ]),
      ),
    )
    const parent = motionComponent(definition(), ({ root }) =>
      root(
        h('div', { 'data-item': '', style: { width: `${parentWidth.value}px`, height: '80px' } }, [
          h(child),
          h(child),
        ]),
      ),
    )
    const records: { event: string; binding: InstanceBinding }[] = []
    // Installed after healthy mount, before the failure is armed below.
    let stop!: () => void
    const { host, app, errors } = await mount(parent, {
      observe: (event, binding) => records.push({ event, binding }),
      onDiagnostic: () => stop(),
    })
    stop = () => app.unmount()

    const old = records.filter((record) => record.event === 'mount').map((record) => record.binding)
    expect(old).toHaveLength(3)
    expect(errors).toEqual([])

    const handled: unknown[] = []
    app.config.errorHandler = (error) => {
      handled.push(error)
    }

    parentWidth.value = 200
    await flush()
    frame(250)

    const cause = new Error('Unmount while reporting failed layout preparation')
    let preparing = false
    let fail = true
    // Retain only for explicit .call(this) in the native fault wrappers.
    // eslint-disable-next-line typescript/unbound-method
    const observeLayout = LayoutExecution.prototype.layoutMeasure
    // eslint-disable-next-line typescript/unbound-method
    const pause = Animation.prototype.pause
    vi.spyOn(LayoutExecution.prototype, 'layoutMeasure').mockImplementation(function (
      this: LayoutExecution,
      receiver,
      properties,
    ) {
      preparing = true

      try {
        return observeLayout.call(this, receiver, properties)
      } finally {
        preparing = false
      }
    })
    vi.spyOn(Animation.prototype, 'pause').mockImplementation(function (this: Animation) {
      if (preparing && fail) {
        fail = false
        throw cause
      }

      pause.call(this)
    })

    childWidth.value = 80
    await flush()
    await flush()
    apps.splice(apps.indexOf(app), 1)

    expect(records.filter((record) => record.event === 'mount')).toHaveLength(3)
    expect(records.filter((record) => record.event === 'unmount')).toHaveLength(3)
    expect(old.every((binding) => binding.runtime.isDisposed)).toBe(true)
    expect(old.every((binding) => binding.bounds() === undefined)).toBe(true)
    expect(host.children).toHaveLength(0)
    expect(errors.map((error) => error.error)).toEqual([cause])
    expect(handled).toEqual([cause])
    expect(frames.size).toBe(0)
    expect(document.getAnimations()).toEqual([])
  })
})
