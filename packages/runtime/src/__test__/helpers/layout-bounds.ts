import { LayoutReadBatch } from '../../layout/layout-bounds.ts'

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

export function readLayoutBounds(
  target: HTMLElement | undefined,
  reference: HTMLElement | undefined,
  batch = new LayoutReadBatch(),
): LayoutBounds {
  if (!target?.isConnected || !reference?.contains(target)) {
    return missingBounds
  }

  const boxes = batch.chain(target)

  if (!boxes) {
    return missingBounds
  }

  // Walk from target back to reference, accumulating untransformed parent/child offsets.
  // The validated chain includes both elements; self-measurement skips the loop.
  const measured = boxes[boxes.length - 1]
  const referenceIndex = boxes.findIndex((entry) => entry.element === reference)
  let x = 0
  let y = 0
  for (const link of batch.links(boxes, referenceIndex)) {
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
