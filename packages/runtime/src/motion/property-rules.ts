/**
 * Computed CSS writing-mode/direction strings used to resolve logical components.
 * Can be supplied independently of the DOM; only direction='rtl' reverses inline flow.
 */
export interface WritingContext {
  readonly writingMode: string
  readonly direction: string
}

/** Physical dimension or side used as a canonical length address. */
type PhysicalLength = 'width' | 'height' | 'top' | 'right' | 'bottom' | 'left'

/** Semantic length component awaiting resolution in a writing context; not a CSS name. */
type LogicalLength =
  | 'inlineSize'
  | 'blockSize'
  | 'inlineStart'
  | 'inlineEnd'
  | 'blockStart'
  | 'blockEnd'

/** One independently owned numeric value, possibly awaiting logical-to-physical resolution. */
type Component =
  | PhysicalLength
  | LogicalLength
  | `${'translate' | 'scale'}.${'x' | 'y' | 'z'}`
  | 'rotate'
  | 'opacity'

/**
 * Numeric property semantics shared by CSS decoding, track expansion, and ownership.
 * Components identify independent physical values after logical resolution. Longhands
 * name the authored CSS fields used to split a shorthand without resolving its units.
 * Clamps apply either to every serialization or only when bounded output is requested.
 * Component/longhand ordering must agree so decoded values and expanded tracks refer
 * to the same physical values. Units describe canonical output, not authored input.
 */
export interface PropertyRule {
  readonly kind: 'length' | 'translate' | 'scale' | 'rotate' | 'opacity'
  readonly components: readonly Component[]
  readonly unit: 'px' | 'deg' | ''
  readonly longhands?: readonly string[]
  readonly clamp?: {
    readonly minimum: number
    readonly maximum: number
    readonly boundedOnly: boolean
  }
}

const length = { kind: 'length', unit: 'px' } as const
const dimension = {
  ...length,
  clamp: { minimum: 0, maximum: Infinity, boundedOnly: true },
}
const physicalSides = ['top', 'right', 'bottom', 'left'] as const

// Keep property relationships in one table. Consumers dispatch on numeric kind,
// rather than repeating lists of property names for each operation.
const rules = new Map<string, PropertyRule>([
  [
    'translate',
    { kind: 'translate', components: ['translate.x', 'translate.y', 'translate.z'], unit: 'px' },
  ],
  ['scale', { kind: 'scale', components: ['scale.x', 'scale.y', 'scale.z'], unit: '' }],
  ['rotate', { kind: 'rotate', components: ['rotate'], unit: 'deg' }],
  [
    'opacity',
    {
      kind: 'opacity',
      components: ['opacity'],
      unit: '',
      clamp: { minimum: 0, maximum: 1, boundedOnly: false },
    },
  ],
  ['inset', { ...length, components: physicalSides, longhands: physicalSides }],
])

for (const name of ['width', 'height'] as const) {
  rules.set(name, { ...dimension, components: [name] })
}

for (const side of physicalSides) {
  rules.set(side, { ...length, components: [side] })
}

for (const axis of ['inline', 'block'] as const) {
  rules.set(`${axis}-size`, { ...dimension, components: [`${axis}Size`] })
  const shorthand = 'inset-' + axis
  const names = [shorthand + '-start', shorthand + '-end']
  const components = [`${axis}Start`, `${axis}End`] as const
  rules.set(shorthand, { ...length, longhands: names, components })

  for (const [index, name] of names.entries()) {
    rules.set(name, { ...length, components: [components[index]] })
  }
}

/**
 * Returns shared, read-only numeric semantics for an exact CSS property name.
 * Unrecognized names return undefined and remain outside numeric decoding.
 */
export function propertyRule(property: string): PropertyRule | undefined {
  return rules.get(property)
}

/**
 * Resolves a supported rule's components using writing mode and direction.
 * Output order matches the rule, with logical lengths replaced by physical names;
 * physical lengths and transform components retain their identities. No DOM is read.
 * Unknown modes retain the vertical fallback (right-to-left block flow for an rl
 * suffix); empty CSSOM context, such as a detached element, follows vertical-lr.
 */
export function resolvePropertyComponents(
  rule: PropertyRule,
  context: WritingContext,
): readonly string[] {
  if (rule.kind !== 'length') {
    return rule.components
  }

  const mode = context.writingMode
  const horizontal = mode === 'horizontal-tb'
  const rightToLeftBlock = mode.endsWith('rl')
  const reversedInline = (context.direction === 'rtl') !== (mode === 'sideways-lr')
  const inlineStarts = horizontal ? ['left', 'right'] : ['top', 'bottom']
  const [inlineStart, inlineEnd] = reversedInline ? inlineStarts.toReversed() : inlineStarts
  const logical: Readonly<Partial<Record<Component, string>>> = {
    inlineSize: horizontal ? 'width' : 'height',
    blockSize: horizontal ? 'height' : 'width',
    inlineStart,
    inlineEnd,
    blockStart: horizontal ? 'top' : rightToLeftBlock ? 'right' : 'left',
    blockEnd: horizontal ? 'bottom' : rightToLeftBlock ? 'left' : 'right',
  }

  return rule.components.map((component) => logical[component] ?? component)
}
