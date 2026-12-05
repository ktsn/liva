import { getOrAdd } from '../evaluation/map.ts'
import { boxSize } from '../motion/box-size.ts'

export type LayoutBounds = Readonly<{
  x: number
  y: number
  width: number
  height: number
  attached: boolean
}>

export const missingBounds: LayoutBounds = Object.freeze({
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  attached: false,
})

export type Box = BoxModel & { linear: DOMMatrix; center: DOMPoint }

type BoxModel = {
  element: HTMLElement
  style: CSSStyleDeclaration
  width: number
  height: number
  own: DOMMatrix
  independent: DOMMatrix
  cssTransform: boolean
  position: string
  offsetParent: Element | null
  scrollX: number
  scrollY: number
  origin: DOMPoint
}

export function layoutAncestors(target: HTMLElement): HTMLElement[] {
  const chain: HTMLElement[] = []
  let current: HTMLElement | null = target

  while (current) {
    chain.unshift(current)
    current = current.parentElement
  }

  return chain
}

function length(value: string, reference: number): number {
  if (value.endsWith('%')) return (parseFloat(value) * reference) / 100
  // CSSOM serializes supported computed lengths as pixels or percentages.
  return parseFloat(value)
}

function box(element: HTMLElement, unsupported: (reason: string) => void): BoxModel | undefined {
  const style = getComputedStyle(element)

  const boxes = element.getClientRects().length
  if (boxes === 0) return undefined

  if (
    boxes !== 1 ||
    element.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
    style.display === 'inline' ||
    style.position === 'fixed' ||
    style.position === 'sticky' ||
    style.perspective !== 'none' ||
    (style.zoom !== '1' && style.zoom !== 'normal')
  ) {
    unsupported(
      'measure requires single-box HTML layout without fixed/sticky positioning, zoom, or perspective',
    )
    return undefined
  }

  const width = boxSize(style, 'width')
  const height = boxSize(style, 'height')

  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    unsupported('measure cannot resolve numeric border-box dimensions')
    return undefined
  }

  // Engines disagree on percentage transforms for stroke-box on HTML elements.
  // Reject it explicitly rather than silently choosing one engine's reference size.
  if (style.transformBox === 'stroke-box') {
    unsupported('measure does not support stroke-box transforms on HTML elements')
    return undefined
  }

  // For HTML layout boxes, fill-box uses the content box and view-box uses the
  // border box. Percentage translations resolve against this reference box.
  // https://www.w3.org/TR/css-transforms-1/#transform-box
  const contentBox = style.transformBox === 'content-box' || style.transformBox === 'fill-box'
  const referenceWidth = contentBox ? boxSize(style, 'width', 'content-box') : width
  const referenceHeight = contentBox ? boxSize(style, 'height', 'content-box') : height
  const own = new DOMMatrix()

  if (style.translate !== 'none') {
    const parts = style.translate.split(/\s+/)
    if (parts.length > 2) {
      unsupported('measure supports two-dimensional numeric transforms')
      return undefined
    }
    own.translateSelf(length(parts[0], referenceWidth), length(parts[1] ?? '0', referenceHeight))
  }

  if (style.rotate !== 'none') {
    if (!/^[+-]?[\d.]+deg$/.test(style.rotate)) {
      unsupported('measure supports two-dimensional rotation')
      return undefined
    }
    // CSSOM normalizes computed angles (including authored rad/grad/turn) to degrees.
    const degrees = parseFloat(style.rotate)
    own.rotateSelf(degrees)
  }

  if (style.scale !== 'none') {
    const parts = style.scale.split(/\s+/).map(Number)
    if (parts.length > 2) {
      unsupported('measure supports two-dimensional numeric transforms')
      return undefined
    }
    own.scaleSelf(parts[0], parts[1] ?? parts[0])
  }

  const independent = DOMMatrix.fromMatrix(own)
  if (style.transform !== 'none') own.multiplySelf(new DOMMatrix(style.transform))
  if (!own.is2D) {
    unsupported('measure does not support three-dimensional transforms')
    return undefined
  }

  // Engines can resolve percentage origins against border-box dimensions even when
  // content-box is used for rendering, discarding whether the authored value was
  // a percentage or a length. Without DOM writes the used pivot is ambiguous.
  // Translation-only matrices do not depend on the pivot and remain measurable.
  if (
    contentBox &&
    (referenceWidth !== width || referenceHeight !== height) &&
    (own.a !== 1 || own.b !== 0 || own.c !== 0 || own.d !== 1)
  ) {
    unsupported('measure cannot resolve content-box transform origins for rotation, scale, or skew')
    return undefined
  }

  const parts = style.transformOrigin.split(/\s+/)
  const origin = new DOMPoint(length(parts[0], width), length(parts[1], height))

  return {
    element,
    style,
    width,
    height,
    own,
    independent,
    cssTransform: style.transform !== 'none',
    origin,
    position: style.position,
    offsetParent: style.position === 'absolute' ? element.offsetParent : null,
    scrollX: element.scrollLeft,
    scrollY: element.scrollTop,
  }
}

/** Border-origin displacement in the parent's untransformed, scrolled local axes. */
function relativeOffset(child: Box, parent: Box): { x: number; y: number } {
  // Center differences cancel viewport translation. Undo cumulative ancestor
  // rotation/scale, then undo the child's local transform about its used pivot.
  const inverse = new DOMMatrix([
    parent.linear.a,
    parent.linear.b,
    parent.linear.c,
    parent.linear.d,
    0,
    0,
  ]).inverse()
  const delta = inverse.transformPoint(
    new DOMPoint(child.center.x - parent.center.x, child.center.y - parent.center.y),
  )
  const pivot = child.own.transformPoint(
    new DOMPoint(child.width / 2 - child.origin.x, child.height / 2 - child.origin.y),
  )

  return {
    x: delta.x + parent.width / 2 - pivot.x - child.origin.x,
    y: delta.y + parent.height / 2 - pivot.y - child.origin.y,
  }
}

/**
 * Reads fractional, physical CSS-pixel bounds before transforms and scrolling.
 * Dimensions include the target's padding and border; x/y are measured from the
 * reference's padding-box origin. The reference must be the target or an ancestor.
 * Measuring the target relative to itself returns x=y=0.
 *
 * The target and its full ancestor chain must use supported single-box HTML layout.
 * Unsupported conditions are:
 * - Non-HTML elements (including SVG), inline display, or multiple box fragments.
 * - Fixed/sticky positioning, perspective, 3D transforms, or non-default CSS zoom.
 * - Singular or numerically collapsed cumulative transforms.
 * - HTML transform-box: stroke-box.
 * - Content/fill-box rotation, scaling, or skew when content and border dimensions
 *   differ, because the rendered transform-origin cannot be determined reliably.
 *   Translation-only content/fill-box transforms remain supported.
 * - Unresolvable numeric dimensions or transform expressions, such as a translate
 *   value that retains calc() instead of resolving to supported numeric components.
 * - A reference that is neither the target nor an ancestor.
 *
 * Missing, disconnected, boxless (including display:none), or unsupported geometry
 * returns missingBounds: zero coordinates/dimensions and attached=false. Unsupported
 * conditions additionally call unsupported with their reason; normal absence does
 * not. Visibility:hidden and zero-size boxes remain measurable when otherwise
 * supported. Very small invertible scales can amplify browser rounding errors.
 * This function only reads geometry; observation and publication belong to the caller.
 */
export function readLayoutBounds(
  target: HTMLElement | undefined,
  reference: HTMLElement | undefined,
  unsupported: (reason: string) => void = () => {},
): LayoutBounds {
  if (!target || !reference) return missingBounds

  return new LayoutReadBatch(unsupported).bounds(target, reference)
}

/** One read-only phase. Discard this cache before any DOM/style mutation. */
export class LayoutReadBatch {
  readonly #boxes = new Map<
    HTMLElement,
    {
      model?: BoxModel
      linear?: DOMMatrix
      value?: Box
      reason?: string
    }
  >()
  readonly #offsets = new Map<HTMLElement, { x: number; y: number }>()

  readonly #unsupported: (reason: string) => void

  constructor(unsupported: (reason: string) => void = () => {}) {
    this.#unsupported = unsupported
  }

  /** Later readers must start fresh after an observation-owned DOM/style write. */
  invalidate() {
    this.#boxes.clear()
    this.#offsets.clear()
  }

  private offset(child: Box, parent: Box) {
    const offset = getOrAdd(this.#offsets, child.element, () => relativeOffset(child, parent))

    return offset
  }

  /** Caches the model and cumulative transform before rects are required. */
  inspect(element: HTMLElement) {
    return getOrAdd(this.#boxes, element, () => {
      let reason: string | undefined
      const model = box(element, (diagnostic) => {
        reason = diagnostic
      })
      if (!model) return { reason }

      const parent = element.parentElement
      const parentLinear = parent ? this.#boxes.get(parent)?.linear : new DOMMatrix()
      const linear = parentLinear?.multiply(model.own)
      if (!linear) return { model }
      if (Math.abs(linear.a * linear.d - linear.b * linear.c) < 1e-10)
        return { model, reason: 'measure cannot resolve a singular transform' }
      return { model, linear }
    })
  }

  chain(target: HTMLElement, unsupported = this.#unsupported): Box[] | undefined {
    const boxes: Box[] = []
    for (const element of layoutAncestors(target)) {
      const entry = this.inspect(element)
      if (!entry.linear) {
        if (entry.reason) unsupported(entry.reason)
        return undefined
      }
      if (!entry.value) {
        const rect = element.getBoundingClientRect()
        entry.value = {
          ...entry.model!,
          linear: entry.linear,
          center: new DOMPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
        }
      }
      boxes.push(entry.value)
    }
    return boxes
  }

  /** Scroll-neutral border-origin links, in target-to-root order. */
  links(boxes: readonly Box[], referenceIndex: number, scrollingRoot?: Element | null) {
    const links: { parent: Box; x: number; y: number }[] = []
    let containing: Element | null = null

    for (let index = boxes.length - 1; index > referenceIndex; index--) {
      const child = boxes[index]
      const parent = boxes[index - 1]
      const offset = this.offset(child, parent)
      if (child.position === 'absolute') containing = child.offsetParent

      // Absolute descendants can skip scrollers before their containing block.
      // A document projection excludes root scroll, which already cancels in
      // the viewport-center difference used to recover the local displacement.
      const scroll =
        (containing === null || containing === parent.element) && parent.element !== scrollingRoot
      if (containing === parent.element) containing = null

      links.push({
        parent,
        x: offset.x + (scroll ? parent.scrollX : 0),
        y: offset.y + (scroll ? parent.scrollY : 0),
      })
    }

    return links
  }

  bounds(
    target: HTMLElement,
    reference: HTMLElement,
    unsupported = this.#unsupported,
  ): LayoutBounds {
    if (!target.isConnected || !reference.isConnected) return missingBounds

    if (!reference.contains(target)) {
      unsupported('measure relativeTo must be the target or an ancestor')
      return missingBounds
    }

    const boxes = this.chain(target, unsupported)
    if (!boxes) return missingBounds

    // Walk from target back to reference, accumulating untransformed parent/child offsets.
    // The validated chain includes both elements; self-measurement skips the loop.
    const measured = boxes[boxes.length - 1]
    const referenceIndex = boxes.findIndex((entry) => entry.element === reference)
    let x = 0
    let y = 0
    for (const link of this.links(boxes, referenceIndex)) {
      x += link.x
      y += link.y
    }

    // The accumulated offsets use border origins. Shift into the reference's padding
    // box by removing its border, except when self-measurement must remain at zero.
    if (target !== reference) {
      const origin = boxes[referenceIndex]
      x -= parseFloat(origin.style.borderLeftWidth)
      y -= parseFloat(origin.style.borderTopWidth)
    }

    // Publish a value snapshot; dimensions come directly from the untransformed target
    // box rather than from its potentially rotated or scaled viewport rectangle. No
    // integer rounding is applied; browser geometry and transform precision can still
    // introduce small numeric errors.
    return Object.freeze({ x, y, width: measured.width, height: measured.height, attached: true })
  }
}
