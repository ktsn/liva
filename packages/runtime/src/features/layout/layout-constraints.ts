/** Stabilization length addresses in write phase order. */
export const layoutConstraintSources = [
  'padding-inline-start',
  'padding-inline-end',
  'padding-block-start',
  'padding-block-end',
  'inline-size',
  'block-size',
] as const

export type LayoutConstraintProperty =
  | (typeof layoutConstraintSources)[0 | 1 | 2 | 3]
  | `${'min' | 'max'}-${'inline' | 'block'}-size`

/** Padding, inline reflow, and then the otherwise-natural block size. */
export const layoutConstraintPhases: readonly (readonly (readonly [
  LayoutConstraintProperty,
  number,
])[])[] = [
  layoutConstraintSources
    .slice(0, 4)
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The first four entries of the layout source tuple are the padding properties.
    .map((name, index) => [name as LayoutConstraintProperty, index]),
  [
    ['min-inline-size', 4],
    ['max-inline-size', 4],
  ],
  [
    ['min-block-size', 5],
    ['max-block-size', 5],
  ],
]

export type LayoutBoxConstraints = ReadonlyMap<LayoutConstraintProperty, string>

/** Used CSS lengths in the natural writing mode and box sizing. */
export type LayoutAbsoluteBox = {
  readonly containingBlock: Element | null
  readonly lengths: readonly string[]
}

/**
 * Return the cumulative constraints only when this phase needs a write.
 * The natural box precedes projection. The installed box reflects all earlier
 * phases, so a size that recovered through reflow stays under CSS control.
 */
export function planLayoutConstraints(
  rules: (typeof layoutConstraintPhases)[number],
  natural: LayoutAbsoluteBox | undefined,
  installed: LayoutAbsoluteBox | undefined,
  previous: LayoutBoxConstraints | undefined,
): LayoutBoxConstraints | undefined {
  if (!natural || !installed || natural.containingBlock === installed.containingBlock) {
    return undefined
  }

  let next: Map<LayoutConstraintProperty, string> | undefined

  for (const [property, source] of rules) {
    if (natural.lengths[source] !== installed.lengths[source]) {
      next ??= new Map(previous)
      next.set(property, natural.lengths[source])
    }
  }

  return next
}
