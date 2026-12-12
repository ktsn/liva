/** Reads a numeric physical box dimension in CSS px, retaining NaN for unsupported CSS values. */
export function boxSize(
  style: CSSStyleDeclaration,
  axis: 'width' | 'height',
  box: 'border-box' | 'content-box' = 'border-box',
) {
  const size = parseFloat(style[axis])

  if (style.boxSizing === box) {
    return size
  }

  const sides = axis === 'width' ? ['left', 'right'] : ['top', 'bottom']
  const inset = sides.reduce(
    (total, side) =>
      total +
      parseFloat(style.getPropertyValue(`padding-${side}`)) +
      parseFloat(style.getPropertyValue(`border-${side}-width`)),
    0,
  )

  return box === 'border-box' ? size + inset : size - inset
}
