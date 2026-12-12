import { springMotion } from '../spring/spring-motion.ts'
import type { Timing } from '../../model/definition.ts'
import type { LayoutAxes } from '../../model/layout.ts'
import type { ProjectionMatrix } from '../../layout/projection-matrix.ts'
import {
  identityProjection,
  inverseProjection,
  projectionFrameTransform,
  type ProjectionBox,
  type ProjectionTransformResult,
} from './projection.ts'
import { projectionTrajectory, type ProjectionTweenSampler } from './projection-trajectory.ts'

/** A point or edge vector in shared reference-plane physical CSS px. */
export interface ProjectionPoint {
  readonly x: number
  readonly y: number
}

/**
 * Displayed affine border-box parallelogram in one shared, scroll-neutral plane.
 * origin is its border origin; xEdge and yEdge are its complete width/height edges.
 * Every coordinate uses CSS px: normalized corners (u,v) map to
 * origin + u*xEdge + v*yEdge, for u/v in [0,1]. Full edges retain inherited direction
 * and shear that scalar lengths lose under unequal ancestor scales. This physical
 * shape is distinct from ProjectionMatrix's unitless linear coefficients.
 */
export interface ProjectionShape {
  readonly origin: ProjectionPoint
  readonly xEdge: ProjectionPoint
  readonly yEdge: ProjectionPoint
  /**
   * A fixed-direction size trajectory crossed zero. Raw sampled vectors remain
   * available for inspection, but this shape is not drawable. Preserve this marker
   * when forwarding a sampled shape to projectionShapeTransform or retargeting.
   * Ordinary reflected coordinate frames do not acquire this marker.
   */
  readonly invalidSize?: true
}

/** Displayed shape and corresponding six-component CSS-px/ms derivatives in the same plane. */
export interface ProjectionShapeState {
  readonly shape: ProjectionShape
  readonly velocity: ProjectionShape
}

/** Physical vectors use the same [a,b,c,d,e,f] order as an affine matrix. */
export type ProjectionVector = {
  readonly points: readonly number[]
  readonly invalidSize?: true
}
export type ProjectionVectorState = {
  readonly shape: ProjectionVector
  readonly velocity: readonly number[]
}

export function projectionVector(value: ProjectionShape): ProjectionVector {
  return {
    points: [
      value.xEdge.x,
      value.xEdge.y,
      value.yEdge.x,
      value.yEdge.y,
      value.origin.x,
      value.origin.y,
    ],
    invalidSize: value.invalidSize,
  }
}

export function vectorShape({ points, invalidSize }: ProjectionVector): ProjectionShape {
  const [a, b, c, d, e, f] = points
  return {
    xEdge: { x: a, y: b },
    yEdge: { x: c, y: d },
    origin: { x: e, y: f },
    ...(invalidSize && { invalidSize }),
  }
}

function usableShape(value: ProjectionVector): boolean {
  if (value.invalidSize || !value.points.every(Number.isFinite)) {
    return false
  }

  const [a, b, c, d] = value.points

  if ((a === 0 && b === 0) || (c === 0 && d === 0)) {
    return true
  }

  const area = a * d - b * c
  return Number.isFinite(area) && area !== 0
}

/**
 * Converts local dimensions and an observed affine frame into a displayed shape.
 * box.x/y already use the shared plane; frame columns map local CSS px into it,
 * including inherited correction. Exclude the target's own ordinary CSS transform
 * according to projection ownership. Zero dimensions produce zero edges. Invalid
 * dimensions, singular/nonfinite frames or unrepresentable edges return undefined.
 */
export function projectVector(
  box: ProjectionBox,
  frame: ProjectionMatrix,
): ProjectionVector | undefined {
  if (
    ![box.x, box.y, box.width, box.height].every(Number.isFinite) ||
    box.width < 0 ||
    box.height < 0 ||
    !inverseProjection(frame)
  ) {
    return undefined
  }

  const { width, height, x, y } = box
  const points = [frame.a * width, frame.b * width, frame.c * height, frame.d * height, x, y]
  const [a, b, c, d] = points

  if ((width > 0 && a === 0 && b === 0) || (height > 0 && c === 0 && d === 0)) {
    return undefined
  }

  const result = { points }
  return usableShape(result) ? result : undefined
}

export function projectionShape(box: ProjectionBox, frame: ProjectionMatrix) {
  const result = projectVector(box, frame)
  return result && vectorShape(result)
}

/** A retained full-shape trajectory or explicit immediate settlement. */
export type ProjectionMotionResultFor<Sample> =
  | { readonly kind: 'settle'; readonly reason: 'missing' | 'geometry' | 'inactive' }
  | {
      readonly kind: 'motion'
      readonly durationMs: number
      /** Elapsed performance-clock milliseconds; completion returns exact destination/rest. */
      sample(elapsedMs: number): Sample
    }

export type ProjectionShapeMotionResult = ProjectionMotionResultFor<ProjectionShapeState>

/** Unchanged zero edges need no scale; moving or changing them requires singular scaling. */
function usableEdge(
  initial: readonly number[],
  end: readonly number[],
  velocity: readonly number[],
  index: number,
): boolean {
  const fromZero = initial[index] === 0 && initial[index + 1] === 0
  const toZero = end[index] === 0 && end[index + 1] === 0

  return (
    (!fromZero && !toZero) ||
    (fromZero && toZero && velocity[index] === 0 && velocity[index + 1] === 0)
  )
}

type FixedEdge = { readonly component: number; readonly sign: number }

/**
 * Tests only numerical collinearity; it never adjusts a coordinate. Normalize
 * before evaluating the determinant to avoid overflow/underflow from units.
 * For scalar-multiple edges assembled as frame*extent, two component products,
 * four normalizations, two determinant products and subtraction contribute at
 * most gamma(9) roundoff: gamma(n)=n*u/(1-n*u), u=Number.EPSILON/2. This is an
 * operation-error bound, not a geometric epsilon or a replacement scale ratio.
 */
function collinear(value: readonly number[], reference: readonly number[], index: number): boolean {
  const magnitude = Math.max(Math.abs(value[index]), Math.abs(value[index + 1]))

  if (magnitude === 0) {
    return true
  }

  // fixedEdge established that the reference edge is nonzero.
  const basis = Math.max(Math.abs(reference[index]), Math.abs(reference[index + 1]))
  const left = (value[index] / magnitude) * (reference[index + 1] / basis)
  const right = (value[index + 1] / magnitude) * (reference[index] / basis)
  const unitRoundoff = Number.EPSILON / 2
  const roundoff = (9 * unitRoundoff) / (1 - 9 * unitRoundoff)

  return Math.abs(left - right) <= roundoff * (Math.abs(left) + Math.abs(right))
}

/** A fixed directed basis gives an unambiguous signed size, even when reflected. */
function fixedEdge(
  initial: readonly number[],
  end: readonly number[],
  velocity: readonly number[],
  index: number,
): FixedEdge | undefined {
  if (end[index] === 0 && end[index + 1] === 0) {
    return undefined
  }

  const component = Math.abs(end[index]) >= Math.abs(end[index + 1]) ? index : index + 1
  const sign = Math.sign(end[component])

  if (
    Math.sign(initial[component]) !== sign ||
    !collinear(initial, end, index) ||
    !collinear(velocity, end, index)
  ) {
    return undefined
  }

  return { component, sign }
}

/**
 * Plans physical origin/edge-vector motion without DOM reads or writes. x/y select
 * reference-plane origin components; width selects both xEdge components and height
 * selects both yEdge components. Inactive components snap to destination/rest.
 * Retained direction/shear is geometry, not an authored rotation option or preserved
 * target CSS transform. Springs inherit all six derivatives; tweens follow the same
 * supplied-browser-easing policy as box motion. Inputs are copied. Missing/invalid
 * shapes and required zero-to-nonzero/nonzero-to-zero edges settle explicitly;
 * unchanged zero edges can move. Timing, solver and sample errors propagate.
 * For an edge whose endpoints and incoming velocity share one directed basis,
 * zero/negative sampled extent is marked invalidSize and settles at rendering,
 * matching box motion. Direction-changing affine edges keep their six-component
 * trajectory; no independent spring of magnitudes or determinant-sign restriction
 * is imposed. Static reflected frames remain supported. Caller owns cancellation,
 * reduced motion, the common clock and intermediate singular-shape settlement.
 */
export function planProjectionVector(
  start: ProjectionVectorState | undefined,
  destination: ProjectionVector | undefined,
  selection: LayoutAxes,
  timing: Timing | undefined,
  tween?: ProjectionTweenSampler,
  spring?: Parameters<typeof projectionTrajectory>[5],
): ProjectionMotionResultFor<ProjectionVectorState> {
  if (!start || !destination) {
    return { kind: 'settle', reason: 'missing' }
  }

  if (
    !usableShape(start.shape) ||
    !start.velocity.every(Number.isFinite) ||
    !usableShape(destination)
  ) {
    return { kind: 'settle', reason: 'geometry' }
  }

  const selected = [
    selection.width,
    selection.width,
    selection.height,
    selection.height,
    selection.x,
    selection.y,
  ]

  if (!timing || !selected.some(Boolean)) {
    return { kind: 'settle', reason: 'inactive' }
  }

  const end = [...destination.points]
  const observed = start.shape.points
  const observedVelocity = start.velocity
  const initial = selected.map((active, index) => (active ? observed[index] : end[index]))
  const velocity = selected.map((active, index) => (active ? observedVelocity[index] : 0))

  if (!usableEdge(initial, end, velocity, 0) || !usableEdge(initial, end, velocity, 2)) {
    return { kind: 'settle', reason: 'geometry' }
  }

  const fixed = [fixedEdge(initial, end, velocity, 0), fixedEdge(initial, end, velocity, 2)]
  const trajectory = projectionTrajectory(initial, end, velocity, timing, tween, spring)

  if (!trajectory) {
    return { kind: 'settle', reason: 'inactive' }
  }

  return {
    kind: 'motion',
    durationMs: trajectory.durationMs,
    sample(elapsedMs) {
      const current = trajectory.sample(elapsedMs)

      const invalidSize = fixed.some(
        (edge) => edge !== undefined && Math.sign(current.value[edge.component]) !== edge.sign,
      )
      return {
        shape: { points: current.value, invalidSize: invalidSize ? true : undefined },
        velocity: current.velocity,
      }
    },
  }
}

export function planProjectionShapeMotion(
  start: ProjectionShapeState | undefined,
  destination: ProjectionShape | undefined,
  selection: LayoutAxes,
  timing: Timing | undefined,
  tween?: ProjectionTweenSampler,
  spring?: Parameters<typeof projectionTrajectory>[5],
): ProjectionShapeMotionResult {
  const result = planProjectionVector(
    start && {
      shape: projectionVector(start.shape),
      velocity: projectionVector(start.velocity).points,
    },
    destination && projectionVector(destination),
    selection,
    timing,
    tween,
    spring,
  )

  if (result.kind === 'settle') {
    return result
  }

  return {
    ...result,
    sample(elapsedMs) {
      const { shape, velocity } = result.sample(elapsedMs)
      return { shape: vectorShape(shape), velocity: vectorShape({ points: velocity }) }
    },
  }
}

/**
 * Computes one transform for a retained shape against the current rendering frame
 * and local dimensions. Origins/edges use the shared reference plane, dimensions
 * use local CSS px; ancestor and origin conventions match projectionTransform.
 * Supply the actual identity-installed frame when projection changes a containing
 * block. Reframing the renderer does not change retained shape or its derivatives.
 *
 * Full edges divide by current local dimensions to preserve every corner. A zero
 * edge with zero dimension uses its natural frame column as an unobservable identity;
 * if parallel to the visible edge, a perpendicular canonical column avoids singular
 * output while preserving that line. Required undefined scaling, singular visible
 * shapes, invalidSize samples, negative/nonfinite dimensions/origin or unrepresentable output settle
 * explicitly. The caller owns styles, explicit-transform suppression and cleanup.
 */
export function projectionVectorTransform(
  displayed: ProjectionVector,
  destination: ProjectionBox,
  localToReference: ProjectionMatrix = {
    ...identityProjection,
    e: destination.x,
    f: destination.y,
  },
  ancestorCorrection: ProjectionMatrix = identityProjection,
  origin: Readonly<{ x: number; y: number }> = { x: 0, y: 0 },
): ProjectionTransformResult {
  if (
    displayed.invalidSize ||
    !displayed.points.every(Number.isFinite) ||
    ![
      destination.x,
      destination.y,
      destination.width,
      destination.height,
      origin.x,
      origin.y,
    ].every(Number.isFinite) ||
    destination.width < 0 ||
    destination.height < 0
  ) {
    return { kind: 'settle', reason: 'geometry' }
  }

  const [a, b, c, d, e, f] = displayed.points

  if (
    (destination.width === 0 && (a !== 0 || b !== 0)) ||
    (destination.height === 0 && (c !== 0 || d !== 0))
  ) {
    return { kind: 'settle', reason: 'geometry' }
  }

  const desired = {
    a: destination.width === 0 ? localToReference.a : a / destination.width,
    b: destination.width === 0 ? localToReference.b : b / destination.width,
    c: destination.height === 0 ? localToReference.c : c / destination.height,
    d: destination.height === 0 ? localToReference.d : d / destination.height,
    e: e,
    f: f,
  }

  if (desired.a * desired.d - desired.b * desired.c === 0) {
    const sign =
      localToReference.a * localToReference.d - localToReference.b * localToReference.c < 0 ? -1 : 1

    if (destination.width === 0 && destination.height > 0) {
      desired.a = desired.d * sign
      desired.b = -desired.c * sign
    } else if (destination.height === 0 && destination.width > 0) {
      desired.c = -desired.b * sign
      desired.d = desired.a * sign
    }
  }

  if (!inverseProjection(desired)) {
    return { kind: 'settle', reason: 'geometry' }
  }

  return projectionFrameTransform(desired, localToReference, ancestorCorrection, origin)
}

export function projectionShapeTransform(
  displayed: ProjectionShape,
  ...args: Parameters<typeof projectionVectorTransform> extends [ProjectionVector, ...infer Args]
    ? Args
    : never
) {
  return projectionVectorTransform(projectionVector(displayed), ...args)
}

export function projectionShapeMotion(
  ...[start, destination, selection, timing, tween]: Parameters<typeof planProjectionShapeMotion>
) {
  return planProjectionShapeMotion(start, destination, selection, timing, tween, springMotion)
}
