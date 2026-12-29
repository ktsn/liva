import {
  BrowserExecutor,
  MotionRuntime,
  installMotionFeatures,
  ROOT_TARGET,
  type Definition,
  type RuntimeDiagnostic,
} from '@liva-ui/runtime'
import { standardFeatures } from '@liva-ui/runtime/internal'
import { createPreviewFeature, type PlaybackObserver } from '@liva-ui/runtime/features/preview'
import { copyComposition } from './compositions.ts'

// Root identities are shared across snapshots without retaining the live DOM.
const identities = new WeakMap<Element, object>()
interface Picture {
  identity: object
  tag: string
  svg: boolean
  attributes: [string, string][]
  styles: [string, string][]
  targets: { target: string; id: number }[]
  children: (Picture | string)[]
}

const svgTags = new Set([
  'svg',
  'g',
  'path',
  'rect',
  'line',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'text',
  'tspan',
])
const geometry =
  /^(viewBox|preserveAspectRatio|d|points|x|y|x1|x2|y1|y2|cx|cy|r|rx|ry|width|height)$/
const unsafe = /url\s*\(|image(?:-set)?\s*\(|paint\s*\(|element\s*\(|cross-fade\s*\(|\\|\/\*/i
const sensitive =
  /password|secret|token|credential|authorization|cookie|private|passcode|api[-_]?key/i

const excluded =
  'script,style,template,noscript,input,textarea,select,option,output,iframe,object,embed,video,audio,canvas,[contenteditable],[data-private]'

/** Copy presentation data only. Never clone nodes, even into a detached document. */
function picture(
  root: Element,
  targets: Map<Element, Picture['targets']>,
  variables: Map<Element, Set<string>>,
) {
  let count = 0
  function visit(element: Element): Picture | undefined {
    if (++count > 500 || element.matches(excluded) || element.localName.includes('-')) {
      return undefined
    }
    const svg = element instanceof SVGElement
    if (svg && !svgTags.has(element.localName)) {
      return undefined
    }

    const style = getComputedStyle(element)
    const styles: [string, string][] = []
    for (const property of style) {
      if (
        /^(animation|transition|pointer-events|cursor|content|font-family|will-change|scroll-|view-transition|anchor-name|position-anchor)/.test(
          property,
        ) ||
        sensitive.test(property) ||
        (property.startsWith('--') && !variables.get(element)?.has(property))
      ) {
        continue
      }
      const value = style.getPropertyValue(property)
      if (value && !unsafe.test(value)) {
        styles.push([property, value])
      }
    }

    const children: Picture['children'] = []
    for (const node of element.childNodes) {
      if (node instanceof Text) {
        children.push(node.data)
      }
      if (node instanceof Element) {
        const child = visit(node)
        if (child) {
          children.push(child)
        }
      }
    }

    let identity = identities.get(element)
    if (!identity) {
      identity = {}
      identities.set(element, identity)
    }
    return {
      identity,
      tag: svg ? element.localName : 'div',
      svg,
      attributes: svg
        ? Array.from(element.attributes)
            .filter((a) => geometry.test(a.name))
            .map((a) => [a.name, a.value])
        : [],
      styles,
      targets: targets.get(element) ?? [],
      children,
    }
  }
  return visit(root)
}

function firstFrame(
  definition: Definition,
  phase: 'enter' | 'leave',
  target: string,
  property: string,
) {
  return JSON.stringify(
    definition[phase]?.targets
      .find((item) => item.name === target)
      ?.properties.find((item) => item.name === property)
      ?.keyframes?.find((frame) => frame.offset === 0)?.value,
  )
}

type Playback = Parameters<PlaybackObserver>
export function capture(
  browser: Playback[1],
  previous: Playback[2],
  effects: Playback[3],
  phase: Playback[4],
) {
  const targets = new Map<Element, Picture['targets']>()
  const receivers = browser.presentationFacts().receivers
  for (const { id, target } of receivers) {
    const element = browser.receiver(id).element
    targets.set(element, [...(targets.get(element) ?? []), { target, id }])
  }
  const self =
    [...targets.keys()].find((element) =>
      targets.get(element)?.some((item) => item.target === ROOT_TARGET),
    ) ?? effects[0].element
  const root = self.closest('svg') ?? self
  if (
    effects.some(
      ({ element, frames, sourceProperty, track }) =>
        element.closest(excluded) ||
        sensitive.test(sourceProperty) ||
        sensitive.test(track.property) ||
        unsafe.test(frames[0].value),
    )
  ) {
    return undefined
  }

  let rootDepth = 0
  for (let ancestor = root.parentElement; ancestor; ancestor = ancestor.parentElement) {
    rootDepth++
  }
  const { left, top, width, height } = root.getBoundingClientRect()
  const { definition, layerResolution: next } = browser
  // Ordinary computed styles already resolve var(). Each receiver can override
  // the same name with unrelated data, so only retain its own track dependencies.
  const variables = new Map<Element, Set<string>>()
  for (const { element, sourceProperty, frames } of effects) {
    const names = variables.get(element) ?? new Set<string>()
    names.add(sourceProperty)
    for (const { value } of frames) {
      // Skip ambiguous syntax and nested fallbacks. Computed styles cannot
      // distinguish an empty custom property from an absent one reliably.
      if (unsafe.test(value) || /['"]/.test(value)) {
        continue
      }
      const references = /(?<![\w\u0080-\uFFFF-])var\(/gi
      for (let match = references.exec(value); match; match = references.exec(value)) {
        const name = /^[\t\n\f\r ]*(--[\w\u0080-\uFFFF-]+)[\t\n\f\r ]*[,)]/.exec(
          value.slice(references.lastIndex),
        )?.[1]
        if (name) {
          names.add(name)
        }
        let depth = 1
        while (depth && references.lastIndex < value.length) {
          const char = value[references.lastIndex++]
          if (char === '(') {
            depth++
          }
          if (char === ')') {
            depth--
          }
        }
      }
    }
    variables.set(element, names)
  }

  const literals = new Set<string>()
  JSON.stringify(definition, (_key, value: unknown) => {
    if (
      typeof value === 'object' &&
      value &&
      'kind' in value &&
      value.kind === 'string' &&
      'value' in value &&
      typeof value.value === 'string'
    ) {
      literals.add(value.value)
    }
    return value
  })
  const tree = picture(root, targets, variables)
  if (!tree) {
    return undefined
  }

  const inputs = Object.fromEntries(
    (definition.parameters ?? []).flatMap(({ name, type }) => {
      const value = browser.values[name]
      if (sensitive.test(name)) {
        return []
      }
      if (
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        (typeof value === 'string' && literals.has(value)) ||
        (typeof type === 'object' && type.kind === 'stringUnion' && typeof value === 'string')
      ) {
        return [[name, value]]
      }
      return []
    }),
  )
  // Live transitions are resolved from the same definition by resolveTransitions.
  // Preserve their original declaration index, even when the instruction was rendered.
  const transitions = [...next.transitions].map(([layer, transition]) => {
    const routes = definition.layers.find((item) => item.name === layer)!.transitions!
    const index = routes.findIndex(
      (route) => route === transition || route === transition.declaration,
    )
    return { layer, index }
  })
  return {
    name: definition.name,
    receivers: receivers.map(({ id, target }) => ({
      id,
      target,
      animated: effects.some((effect) => effect.receiver === id && effect.track.target === target),
    })),
    depth: rootDepth,
    time: Date.now(),
    duration: Math.max(...effects.map((effect) => effect.durationMs)),
    from: copyComposition(phase ? next.composition : previous.composition),
    to: copyComposition(next.composition),
    transitions,
    phase,
    inputs,
    tree,
    left,
    top,
    width,
    height,
    initial: effects.map(({ track, frames, receiver, sourceProperty }) => ({
      target: track.target,
      property: sourceProperty,
      component: track.property,
      authored: phase ? firstFrame(definition, phase, track.target, sourceProperty) : undefined,
      implicit: track.implicitStart || track.keyframes[0].value !== frames[0].value,
      value: frames[0].value,
      index: receivers
        .filter((item) => item.target === track.target)
        .findIndex((item) => item.id === receiver),
    })),
  }
}

export type Recording = NonNullable<ReturnType<typeof capture>> & {
  id: string
  groupId: string
  instanceId: string
  sourceId: string
  label: string
  bytes: number
}

// A real interrupted lifecycle may start somewhere other than the explicit 0% frame.
// Keep that observation unless this particular frame was edited.
export function recordedStarts(record: Recording, definition: Definition) {
  const { phase } = record
  return record.initial.map((item) => {
    const preserve = phase
      ? firstFrame(definition, phase, item.target, item.property) === item.authored
      : item.implicit
    return { ...item, value: preserve ? item.value : undefined }
  })
}

// Keep resource-loading CSS out of both the live and restored history previews.
// Candidate definitions are validated compiler data. CSS aliases can resolve URLs
// via inherited variables, so reject resource-bearing destinations as well.
export function checkCandidate(record: Recording, definition: Definition) {
  const blocked =
    /^(?:background(?:-image)?|border-image(?:-source)?|(?:-webkit-)?mask(?:-image)?|list-style(?:-image)?|cursor|content|font(?:-family)?|animation(?:-name)?|transition(?:-property)?|filter|clip-path|offset-path|shape-outside|marker(?:-.*)?)$/i
  const scopes = [
    definition.enter,
    definition.leave,
    ...definition.layers.flatMap((layer) => [
      layer,
      ...(layer.states ?? []),
      ...(layer.transitions ?? []).map((route) => route.transition),
    ]),
  ]
  if (
    unsafe.test(JSON.stringify(definition)) ||
    scopes.some((scope) =>
      scope?.targets.some((target) =>
        target.properties.some((property) => 'name' in property && blocked.test(property.name)),
      ),
    )
  ) {
    throw new Error('History cannot preview resource-loading or active CSS.')
  }
  if (record.phase && !definition[record.phase]) {
    throw new Error('The recorded lifecycle no longer exists.')
  }
  if (definition.parameters?.some(({ name }) => !Object.hasOwn(record.inputs, name))) {
    throw new Error('This recording omits a private or unsupported input.')
  }
}

/** Rebuild inert receivers for a single selected recording. The owner must dispose on deselection. */
export function restore(
  record: Recording,
  definition: Definition,
  report: (diagnostic: RuntimeDiagnostic) => void,
  siblings?: Recording[],
  roots = new Set<object>(),
) {
  const host = document.createElement('div')
  host.inert = true
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText =
    'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important;contain:strict!important'
  const shadow = host.attachShadow({ mode: 'closed' })
  const elements = new Map<number, HTMLElement>()
  const animated = new Set(record.receivers.filter((item) => item.animated).map((item) => item.id))
  const covered = new Set(
    siblings?.flatMap((item) =>
      item.receivers.filter((receiver) => receiver.animated).map((receiver) => receiver.id),
    ),
  )
  const nested = new Set<object>()
  function build(node: Picture, inside = !!siblings) {
    const separate = node !== record.tree && roots.has(node.identity)
    if (separate) {
      nested.add(node.identity)
    }
    // Keep surrounding boxes for layout without painting siblings over other group members.
    const visible =
      !separate &&
      (node.targets.some((target) => animated.has(target.id)) ||
        (inside && !node.targets.some((target) => covered.has(target.id))))
    const element = node.svg
      ? document.createElementNS('http://www.w3.org/2000/svg', node.tag)
      : document.createElement('div')
    for (const [name, value] of node.attributes) {
      element.setAttribute(name, value)
    }
    for (const [name, value] of node.styles) {
      element.style.setProperty(name, value)
    }
    if (!visible) {
      element.style.visibility = 'hidden'
    }
    for (const { id } of node.targets) {
      // Vue's runtime uses HTMLElement for both HTML and SVG style receivers.
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- BrowserExecutor models SVG and HTML receivers with the same style interface.
      elements.set(id, element as HTMLElement)
    }
    for (const child of node.children) {
      element.append(typeof child === 'string' ? child : build(child, visible))
    }
    return element
  }
  const root = build(record.tree)
  const entries = record.receivers.flatMap(({ id, target }) => {
    const element = elements.get(id)
    return element ? [[target, element] as const] : []
  })
  Object.assign(root.style, {
    position: 'absolute',
    inset: 'auto',
    left: '0',
    top: '0',
    margin: '0',
  })
  shadow.append(root)

  const executor = new BrowserExecutor(report)
  let runtime: MotionRuntime | undefined
  function dispose() {
    host.remove()
    if (runtime) {
      runtime.dispose()
    } else {
      executor.dispose()
    }
  }

  try {
    const features = [...standardFeatures, createPreviewFeature(standardFeatures)]
    const context = {
      roots: new Map(),
      report,
      reconcile: () => executor.bind(entries),
    }
    const hooks = installMotionFeatures(executor, features, (feature) =>
      feature.setupApp?.(context),
    )
    // Only the preview evaluator should see authored calls. A live definition here
    // would attach interactions, timers and layout observers to the reconstruction.
    const baseline: Definition = {
      name: definition.name,
      parameters: definition.parameters,
      // Lifecycle bindings can contain multiple elements for the same target.
      enter: definition.enter || definition.leave ? { targets: [] } : undefined,
      layers: [
        {
          name: 'baseline',
          targets: [...new Set(entries.map(([name]) => name))].map((name) => ({
            name,
            properties: [],
          })),
        },
      ],
    }
    runtime = new MotionRuntime(executor, baseline, record.inputs, report, features, hooks)
    executor.attach(runtime.environment)
    context.reconcile()
    if (
      record.initial.some(
        ({ target }) =>
          entries.filter(([name]) => name === target).length !==
          record.receivers.filter((item) => item.target === target).length,
      )
    ) {
      throw new Error('The recorded receiver is unavailable in this snapshot.')
    }
    // The preview feature installed above always provides the inspection hook.
    const inspection = hooks.find((hook) => typeof hook.inspect === 'function')!.inspect!(runtime)

    let positioned = false
    return {
      runtime,
      inspection,
      nested,
      dispose,
      show() {
        // A leave can collapse the live layout. Cover the recorded bounds once,
        // including areas now occupied by unrelated siblings outside the root.
        if (siblings) {
          host.style.setProperty(
            'background',
            `linear-gradient(Canvas, Canvas) ${record.left}px ${record.top}px / ${record.width}px ${record.height}px no-repeat`,
            'important',
          )
        }
        document.body.append(host)
        if (!positioned) {
          // The recorded bounds include the root's own transforms. Measure them
          // once at the origin before the preview starts changing its styles.
          const bounds = root.getBoundingClientRect()
          root.style.left = record.left - bounds.left + 'px'
          root.style.top = record.top - bounds.top + 'px'
          positioned = true
        }
      },
      hide: () => host.remove(),
    }
  } catch (error) {
    dispose()
    throw error
  }
}

/** Preserve every member, including repeated instances, in newest-first occurrences. */
export function occurrences(history: Recording[]) {
  const groups = new Map<string, Recording[]>()
  for (const item of history) {
    const group = groups.get(item.groupId)
    if (group) {
      group.push(item)
    } else {
      groups.set(item.groupId, [item])
    }
  }
  return [...groups.values()]
}

const changes = (from: Record<string, unknown>, to: Record<string, unknown>) =>
  [...new Set([...Object.keys(from), ...Object.keys(to)])]
    .toSorted()
    .filter((key) => from[key] !== to[key])
    .map((key) => [key, from[key], to[key]])

function direction(record: Recording) {
  if (record.phase) {
    return record.phase
  }
  return [
    changes(record.from.layers, record.to.layers),
    changes(record.from.states, record.to.states),
  ]
}

/** Collapse only the list. Timing, instance identity and multiplicity stay on each occurrence. */
export function historyRows(history: Recording[]) {
  const rows = new Map<string, Recording[][]>()
  for (const group of occurrences(history)) {
    const members = group.map((item) => JSON.stringify([item.sourceId, item.name, direction(item)]))
    const key = JSON.stringify([...new Set(members)].toSorted())
    const row = rows.get(key)
    if (row) {
      row.push(group)
    } else {
      rows.set(key, [group])
    }
  }
  return [...rows.values()]
}
