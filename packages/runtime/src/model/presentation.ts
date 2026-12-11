import type { Expression, Target, Timing } from './definition.ts'

/** Evaluated CSS keyframe; expressions and template structure remain in the source IR. */
export interface RenderedFrame {
  readonly offset: number
  readonly value: string
  readonly easing?: string
}

/**
 * Evaluated presentation, distinct from the declaration's exclusive source variant.
 * A binding retains its controller expression until the owner supplies the CSS value.
 */
export interface RenderedProperty {
  readonly name: string
  readonly value: string
  readonly timing?: Timing
  readonly keyframes?: readonly RenderedFrame[]
  readonly binding?: Expression
}

/** Fully evaluated CSS values for one presentation. */
export interface RenderedState<Property extends RenderedProperty = RenderedProperty> {
  readonly name: string
  readonly targets: readonly Target<Property>[]
}

/** Logical declaration identity, distinct from receiver-specific canonical addresses. */
export const layerPropertyKey = (target: string, property: string) => `${target}\0${property}`

/** Tests target membership without exposing the logical key's separator to callers. */
export const layerPropertyMatchesTarget = (key: string, target: string) =>
  key.startsWith(layerPropertyKey(target, ''))
