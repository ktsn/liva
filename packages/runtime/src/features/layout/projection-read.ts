import { LayoutReadBatch, layoutAncestors, type Box } from '../../layout/layout-bounds.ts'
import { layoutConstraintSources, type LayoutAbsoluteBox } from './layout-constraints.ts'
import type { ProjectionMatrix } from '../../layout/projection-matrix.ts'
import type { ProjectionBox } from './projection.ts'

/** Source test access to the same observation used by production layout. */
export class ProjectionReadBatch extends LayoutReadBatch {
  projection(target: HTMLElement): LayoutProjectionSnapshot | undefined {
    return readProjection(this, target)
  }
}

/** Projects into the document root's scroll-neutral physical coordinate plane. */
function readProjection(
  batch: LayoutReadBatch,
  target: HTMLElement,
  transforms?: ReadonlyMap<HTMLElement, TransformSnapshot>,
): LayoutProjectionSnapshot | undefined {
  if (!target.isConnected) {
    return undefined
  }

  const boxes = batch.chain(target)

  if (!boxes) {
    return undefined
  }

  const links = batch.links(boxes, 0, target.ownerDocument.scrollingElement).toReversed()
  const measured = boxes[boxes.length - 1]
  // Comparison metadata: eight float32 ulps per recovered ancestor center,
  // amplified by its cumulative affine condition number. Returned coordinates
  // are never rounded. Callers compare positions with both snapshots' budgets.
  const positionPrecision = boxes.reduce((precision, entry) => {
    const { a, b, c, d } = entry.linear
    const determinant = Math.abs(a * d - b * c)
    const norm = Math.max(Math.abs(a) + Math.abs(c), Math.abs(b) + Math.abs(d))
    const inverseNorm = Math.max(Math.abs(d) + Math.abs(c), Math.abs(b) + Math.abs(a)) / determinant
    const magnitude = Math.max(
      1,
      Math.abs(entry.center.x),
      Math.abs(entry.center.y),
      entry.width,
      entry.height,
    )

    return precision + magnitude * norm * inverseNorm * 2 ** -20
  }, 0)
  const absolute =
    measured.position === 'absolute'
      ? {
          containingBlock: measured.offsetParent,
          lengths: layoutConstraintSources.map((name) => measured.style.getPropertyValue(name)),
        }
      : undefined
  const insets = frameInsets.map((property) => measured.style.getPropertyValue(property))
  const snapshot = (excluded: ReadonlySet<HTMLElement>): LayoutProjectionSnapshot => {
    let frame = new DOMMatrix()

    for (const link of links) {
      const element = link.parent.element
      const { origin, independent, own: transform } = transforms?.get(element) ?? link.parent
      const own = new DOMMatrix()
        .translate(origin.x, origin.y)
        .multiply(excluded.has(element) ? independent : transform)
        .translate(-origin.x, -origin.y)
      frame = frame.multiply(own).translate(link.x, link.y)
    }

    return {
      box: { x: frame.e, y: frame.f, width: measured.width, height: measured.height },
      frame,
      origin: { x: measured.origin.x, y: measured.origin.y },
      positionPrecision,
      insets,
      cssTransform: measured.cssTransform,
      absolute,
      withoutTransforms: snapshot,
    }
  }

  return snapshot(new Set())
}

export interface LayoutProjectionSnapshot {
  readonly box: ProjectionBox
  readonly frame: ProjectionMatrix
  readonly origin: Readonly<{ x: number; y: number }>
  /** Position comparison noise in reference CSS px, including chain conditioning. */
  readonly positionPrecision: number
  /** Used physical border widths, then padding, in top/right/bottom/left order. */
  readonly insets: readonly string[]
  /** A non-none CSS transform already establishes the target's containing block. */
  readonly cssTransform: boolean
  /** Used logical CSS sizes (respecting box-sizing/writing-mode), before generated containing blocks. */
  readonly absolute?: LayoutAbsoluteBox
  /** Replays retained numeric links with selected ancestor CSS transform properties overridden. No DOM reads. */
  readonly withoutTransforms: (ancestors: ReadonlySet<HTMLElement>) => LayoutProjectionSnapshot
}

const frameInsets = [
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
] as const

type TransformSnapshot = Pick<Box, 'own' | 'independent' | 'origin'>

/**
 * Captures transform models before an observation-only suspension. Identity keeps
 * existing containing blocks; independent transforms are neutralized together.
 * A fresh LayoutReadBatch then recovers natural offsets without transformed-AABB
 * rounding. Replaying retained matrices reconstructs the original physical frame.
 * The caller owns batched writes/restoration and must complete them before paint.
 */
export class ProjectionReadPhase {
  readonly suspensions: {
    readonly element: HTMLElement
    readonly properties: ReadonlyMap<string, string>
  }[] = []
  readonly #transforms = new Map<HTMLElement, TransformSnapshot>()
  readonly #viewports = new Map<HTMLElement, { width: number; height: number }>()

  readonly #initial: LayoutReadBatch

  constructor(targets: readonly HTMLElement[], initial: LayoutReadBatch) {
    this.#initial = initial
    let observationSafe = true
    const ancestors = new Set(targets.flatMap(layoutAncestors))

    for (const element of ancestors) {
      const dimensions = initial.inspect(element).model

      if (!dimensions) {
        continue
      }

      this.#transforms.set(element, dimensions)
      const style = dimensions.style
      const properties = new Map<string, string>()

      if (
        [style.transform, style.translate, style.rotate, style.scale].some(
          (value) => value !== 'none',
        )
      ) {
        properties.set('transform', 'matrix(1, 0, 0, 1, 0, 0)')
        properties.set('translate', 'none')
        properties.set('rotate', 'none')
        properties.set('scale', 'none')
      }

      this.#viewports.set(element, {
        width: element.clientWidth,
        height: element.clientHeight,
      })
      const scrolling = element.ownerDocument.scrollingElement === element
      // A temporary generic effect can suppress a CSS transition before
      // its first presentation. Keep native transition creation/timing in
      // the read-only path, including idle declarations with a delay.
      const transformTransition =
        style.transitionProperty
          .split(',')
          .some((property) => ['all', 'transform'].includes(property.trim())) &&
        [style.transitionDuration, style.transitionDelay].some((times) =>
          times.split(',').some((time) => parseFloat(time) !== 0),
        )

      if (transformTransition) {
        observationSafe = false
      }

      if (
        [style.overflowX, style.overflowY].some((value) =>
          ['auto', 'scroll', 'hidden'].includes(value),
        ) ||
        (scrolling &&
          (dimensions.scrollX !== 0 ||
            dimensions.scrollY !== 0 ||
            element.clientWidth !== element.ownerDocument.defaultView?.innerWidth ||
            element.clientHeight !== element.ownerDocument.defaultView?.innerHeight))
      ) {
        observationSafe = false
      }

      if (properties.size > 0) {
        this.suspensions.push({ element, properties })
      }
    }

    // An identity effect can shrink visual overflow and clamp scroll positions.
    // Restoring the numbers cannot cancel already queued native scroll events.
    // Keep the existing read-only recovery for the whole scene in that case.
    if (!observationSafe) {
      this.suspensions.length = 0
    }
  }

  /** The observation must retain every ancestor's layout viewport, including scrollbar reservations. */
  preservesViewports(): boolean {
    return [...this.#viewports].every(
      ([element, viewport]) =>
        element.clientWidth === viewport.width && element.clientHeight === viewport.height,
    )
  }

  /** Checks the browser's winning values; composite order alone cannot defeat important CSS. */
  neutral(element: HTMLElement): boolean {
    const style = getComputedStyle(element)
    const matrix = style.transform === 'none' ? new DOMMatrix() : new DOMMatrix(style.transform)

    return (
      matrix.is2D &&
      matrix.isIdentity &&
      [style.translate, style.rotate, style.scale].every((value) => value === 'none')
    )
  }

  read(target: HTMLElement, batch: LayoutReadBatch): LayoutProjectionSnapshot | undefined {
    return this.#initial.inspect(target).linear
      ? readProjection(batch, target, this.#transforms)
      : undefined
  }
}
