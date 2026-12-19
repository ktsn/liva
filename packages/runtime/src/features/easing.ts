import type { Feature } from '../execution/feature.ts'

/** Each scope gets a fresh constants map sharing one frozen easing value. */
export function easingFeature<Name extends string, Css extends string>(name: Name, css: Css) {
  const easing = Object.freeze({ kind: 'easing', css } as const)

  return {
    id: name as string,
    scope: (): { constants: Record<Name, typeof easing> } => ({
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- Computed keys widen to string, but each feature supplies one literal name.
      constants: { [name]: easing } as Record<Name, typeof easing>,
    }),
  } satisfies Feature
}
