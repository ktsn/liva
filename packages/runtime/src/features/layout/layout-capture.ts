import type { ProjectionMatrix } from '../../layout/projection-matrix.ts'
import { inverseProjection, multiplyProjection, type ProjectionBox } from './projection.ts'
import {
  projectVector,
  projectionVectorTransform,
  projectionVector,
  vectorShape,
  type ProjectionVectorState,
  type ProjectionShapeState,
} from './projection-shape.ts'

type PhysicalFrame = Readonly<{ box: ProjectionBox; frame: ProjectionMatrix }>

interface InheritedProjectionFrame {
  readonly cumulative: ProjectionMatrix
  readonly frame: PhysicalFrame
}

/**
 * Converts a fresh displayed child's frame into retained physical edge state when
 * it first participates under a projected parent. Frames share one scroll-neutral
 * reference plane in CSS px; sample uses the absolute performance clock in ms and
 * returns derivatives in px/ms. The parent's cumulative map is its current output.
 *
 * No DOM observation or style ownership occurs here. A noninvertible cumulative
 * map, invalid parent sample or undefined neighboring sample returns undefined:
 * callers settle rather than inventing a handoff velocity at a geometry boundary.
 */
export function captureInheritedVector(
  visual: PhysicalFrame,
  parent: InheritedProjectionFrame & {
    readonly sample: (timeMs: number) => ProjectionVectorState
  },
  timeMs: number,
): ProjectionVectorState | undefined {
  const inverse = inverseProjection(parent.cumulative)

  if (!inverse) {
    return undefined
  }

  const base = multiplyProjection(inverse, visual.frame)
  const at = (milliseconds: number) => {
    const output = projectionVectorTransform(
      parent.sample(milliseconds).shape,
      parent.frame.box,
      parent.frame.frame,
    )

    if (output.kind === 'settle') {
      return undefined
    }

    const frame = multiplyProjection(output.cumulative, base)
    return projectVector({ ...visual.box, x: frame.e, y: frame.f }, frame)
  }
  const shape = at(timeMs)
  const before = at(timeMs - 0.01)
  const after = at(timeMs + 0.01)

  if (!shape || !before || !after) {
    return undefined
  }

  return {
    shape,
    velocity: after.points.map((value, index) => (value - before.points[index]) / 0.02),
  }
}

export function captureInheritedProjection(
  visual: PhysicalFrame,
  parent: InheritedProjectionFrame & {
    sample(timeMs: number): ProjectionShapeState
  },
  timeMs: number,
) {
  const captured = captureInheritedVector(
    visual,
    {
      ...parent,
      sample(time) {
        const state = parent.sample(time)
        return {
          shape: projectionVector(state.shape),
          velocity: projectionVector(state.velocity).points,
        }
      },
    },
    timeMs,
  )
  return (
    captured && {
      shape: vectorShape(captured.shape),
      velocity: vectorShape({ points: captured.velocity }),
    }
  )
}
