import * as address from './source-address.ts'
import {
  compositionLayerSelection,
  targetTiming,
  layerTargets,
  compositionTransitions,
  resolveLayerCascade,
  transitionPropertySources,
  type Composition,
  type CompositionTransition,
  type PropertySource,
  type TimingSource,
} from '@liva-ui/runtime'
import type { TransitionEndpoints } from './compositions.ts'
import type { Inspection } from './communication/protocol.ts'

export interface DeclarationSource {
  path: string
  text: string
  label: string
}

export interface TrackProvenance {
  timingBindings: readonly string[]
  fromDeclarationPath?: string
  toDeclarationPath?: string
  frameDeclarationPath?: string
  transition?: TransitionEndpoints
  from?: DeclarationSource
  to?: DeclarationSource
  fromDescription?: string
  toDescription?: string
  sharedValue: boolean
  owner: string
  overridden: DeclarationSource[]
  timingSource?: DeclarationSource
  timingDestination?: string
  timingUnavailable?: string
  frameDestination?: string
  framesUnavailable?: string
  localTiming?: DeclarationSource
  fields: Inspection['fields']
}

function timingBindings({ definition, fields }: Inspection, block: string | undefined): string[] {
  // The selected transition can be nested in a source state or handler even
  // though its editor address is flattened into the layer.
  const locals = fields.find((item) => item.path === block)?.locals

  return [
    ...(locals ?? []),
    ...(definition.parameters ?? []).map((parameter) => parameter.name),
    ...(definition.letBindings ?? []).map((binding) => binding.name),
    ...layerTargets(definition).map((target) => target.name),
  ]
}

function field(fields: Inspection['fields'], path: string): DeclarationSource | undefined {
  const found = fields.find((item) => item.path === path && item.kind === 'value')

  return found ? { path, text: found.value, label: path } : undefined
}

function timingField(fields: Inspection['fields'], path: string): DeclarationSource | undefined {
  return (
    field(fields, address.field(path, 'timing')) ??
    field(fields, address.field(path, 'blockTiming'))
  )
}

function styleBlockPath(motion: string, source: TimingSource | PropertySource) {
  const layer = address.layer(motion, source.layer.name)

  return source.state ? address.state(layer, source.state.name) : layer
}

function scopePath(motion: string, source: TimingSource | PropertySource) {
  let path = styleBlockPath(motion, source)

  if (source.target) {
    path = address.target(path, source.target.name)
  }

  if (source.property) {
    path = address.property(path, source.property.name)
  }

  return path
}

function valuePath(motion: string, source: PropertySource) {
  const path = scopePath(motion, source)

  return address.field(
    source.property.value.kind === 'keyframes' ? address.frame(path, 1) : path,
    'value',
  )
}

export function trackProvenance(
  inspection: Inspection,
  from: Composition,
  to: Composition,
  identities: readonly CompositionTransition[],
  target: string,
  property: string,
): TrackProvenance {
  const { definition, fields } = inspection
  const sources = (composition: Composition) =>
    resolveLayerCascade(
      compositionLayerSelection(definition, composition),
      (source) => source,
      (source) => source,
    )
      .find((item) => item.name === target)
      ?.properties.find((item) => item.name === property)
  const before = sources(from)
  const after = sources(to)
  const owner = after?.source
  const fromSource = before?.source
  const transitions = compositionTransitions(definition, to, from, identities)
  const selected = identities.find((identity) => identity.layer === owner?.layer.name)
  const transition = owner ? transitions.get(owner.layer.name) : undefined
  const effectiveTransition = transition?.transition
  const transitionPath =
    selected && effectiveTransition
      ? address.transition(address.layer(definition.name, selected.layer), selected.index)
      : undefined
  let timingSource = after?.timing
    ? timingField(fields, scopePath(definition.name, after.timing))
    : undefined

  if (transitionPath) {
    const transitionSources = transitionPropertySources(effectiveTransition, target, property)

    if (transitionSources.timing) {
      const targetPath = address.target(transitionPath, target)
      const timingPath =
        transitionSources.timing === transitionSources.property
          ? address.property(targetPath, property)
          : transitionSources.timing === transitionSources.target
            ? targetPath
            : transitionPath

      timingSource = timingField(fields, timingPath)
    }
  }

  const mapped = (path: string | undefined) =>
    fields.some((item) => item.path === path && item.kind === 'block')
  const availableTransition = mapped(transitionPath) ? transitionPath : undefined
  const declaredStylePath = owner ? scopePath(definition.name, owner) : undefined
  const stylePath = mapped(declaredStylePath) ? declaredStylePath : undefined
  const timingDestination = availableTransition
    ? address.property(address.target(availableTransition, target), property)
    : stylePath
  const localTiming = timingDestination
    ? field(fields, address.field(timingDestination, 'timing'))
    : undefined
  const stateMasksCommon =
    !availableTransition &&
    owner?.layer.states?.length &&
    stylePath &&
    address.owner(stylePath).scope !== 'state' &&
    timingSource &&
    address.owner(timingSource.path).scope === 'state'
  const frameDestination = availableTransition
    ? timingDestination
    : owner?.layer.states?.length
      ? undefined
      : stylePath

  return {
    timingBindings: timingBindings(
      inspection,
      availableTransition ?? (owner && styleBlockPath(definition.name, owner)),
    ),
    fromDeclarationPath:
      fromSource && fromSource.property.value.kind !== 'binding'
        ? valuePath(definition.name, fromSource)
        : undefined,
    toDeclarationPath:
      owner && owner.property.value.kind !== 'binding'
        ? valuePath(definition.name, owner)
        : undefined,
    frameDeclarationPath: transitionPath ?? declaredStylePath,
    transition,
    from:
      fromSource && fromSource.property.value.kind !== 'binding'
        ? field(fields, valuePath(definition.name, fromSource))
        : undefined,
    to:
      owner && owner.property.value.kind !== 'binding'
        ? field(fields, valuePath(definition.name, owner))
        : undefined,
    fromDescription:
      fromSource?.property.value.kind === 'binding'
        ? 'Controller attachment: edit := in source. Preview uses a frozen live snapshot.'
        : undefined,
    toDescription:
      owner?.property.value.kind === 'binding'
        ? 'Controller attachment: edit := in source. Preview uses a frozen live snapshot.'
        : undefined,
    sharedValue:
      !!fromSource &&
      !!owner &&
      valuePath(definition.name, fromSource) === valuePath(definition.name, owner),
    owner: owner?.layer.name ?? 'External CSS',
    overridden: (after?.declarations.slice(0, -1) ?? []).flatMap((item) => {
      const source = field(fields, valuePath(definition.name, item))
      return source ? [source] : []
    }),
    timingSource,
    timingDestination:
      stateMasksCommon || owner?.property.value.kind === 'binding' ? undefined : timingDestination,
    timingUnavailable:
      owner?.property.value.kind === 'binding'
        ? 'Controllers apply direct input without animation timing.'
        : stateMasksCommon
          ? 'Destination-state timing overrides this common declaration. Select an existing transition to create an effective local override.'
          : undefined,
    frameDestination: owner?.property.value.kind === 'binding' ? undefined : frameDestination,
    framesUnavailable:
      owner?.property.value.kind === 'binding'
        ? 'Controller attachments have no editable keyframes.'
        : !frameDestination
          ? 'Select an existing transition in the animation owner to edit keyframes. State style tracks are not chosen automatically.'
          : undefined,
    localTiming,
    fields,
  }
}

export function lifecycleProvenance(
  inspection: Inspection,
  phase: 'enter' | 'leave',
  baseline: Composition,
  target: string,
  property: string,
): TrackProvenance {
  const { fields } = inspection
  const baselineSource = trackProvenance(inspection, baseline, baseline, [], target, property)
  const path = address.lifecycle(inspection.definition.name, phase)
  const destination = address.property(address.target(path, target), property)
  const localTiming = field(fields, address.field(destination, 'timing'))
  const lifecycleTarget = inspection.definition[phase]?.targets.find((item) => item.name === target)
  const timingSource =
    timingField(fields, destination) ??
    (targetTiming(lifecycleTarget, property)
      ? field(fields, address.field(address.target(path, target), 'timing'))
      : undefined) ??
    field(fields, address.field(path, 'timing'))

  return {
    timingBindings: timingBindings(inspection, path),
    fromDeclarationPath: baselineSource.fromDeclarationPath,
    toDeclarationPath: baselineSource.toDeclarationPath,
    frameDeclarationPath: destination,
    from:
      field(fields, address.field(address.frame(destination, 0), 'value')) ?? baselineSource.from,
    to: field(fields, address.field(address.frame(destination, 1), 'value')) ?? baselineSource.to,
    sharedValue: false,
    owner: `Motion ${phase}`,
    overridden: [],
    timingSource,
    timingDestination: destination,
    localTiming,
    frameDestination: destination,
    fields,
  }
}

export function typedEasingText(css: string, bindings: readonly string[] = []): string {
  const names: Record<string, string> = {
    linear: 'linear',
    ease: 'ease',
    'ease-in': 'easeIn',
    'ease-out': 'easeOut',
    'ease-in-out': 'easeInOut',
    'step-start': 'stepStart',
    'step-end': 'stepEnd',
  }

  if (Object.hasOwn(names, css)) {
    const name = names[css]

    if (bindings.includes(name)) {
      throw new Error(`The easing "${name}" is shadowed here. Edit the timing expression directly.`)
    }

    return name
  }

  const bezier = /^cubic-bezier\(([^)]+)\)$/.exec(css)

  if (bezier) {
    const values = bezier[1].split(',').map((value) => value.trim())
    return `cubicBezier(${['x1', 'y1', 'x2', 'y2'].map((name, index) => `${name}: ${values[index]}`).join(', ')})`
  }

  const steps = /^steps\((\d+),\s*([\w-]+)\)$/.exec(css)

  if (steps) {
    return `steps(count: ${steps[1]}, position: "${steps[2]}")`
  }

  throw new Error('This easing has no typed representation. Edit the timing expression directly.')
}

export function typedTimingText(
  timing: import('@liva-ui/runtime').Timing,
  bindings: readonly string[] = [],
): string {
  if (timing.kind === 'tween' && timing.durationMs === 0) {
    if (!bindings.includes('instant')) {
      return 'instant'
    }

    if (!bindings.includes('tween')) {
      return 'tween(duration: 0)'
    }

    throw new Error(
      'Instant and tween are both shadowed in this motion. Edit the timing expression directly.',
    )
  }

  if (timing.kind === 'tween') {
    return `tween(duration: ${timing.durationMs}, easing: ${typedEasingText(timing.easing, bindings)})`
  }

  if (timing.kind === 'spring-duration') {
    return `spring(duration: ${timing.durationMs}, bounce: ${timing.bounce})`
  }

  return `spring(stiffness: ${timing.stiffness}, damping: ${timing.damping}, mass: ${timing.mass})`
}
