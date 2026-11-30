/**
 * Standard 2D affine map: (x,y) -> (a*x+c*y+e,b*x+d*y+f). Translation uses CSS px;
 * linear coefficients are unitless. Include ordinary transform-origin translations.
 * Coefficients may be inherited/getter-backed, including a 2D DOMMatrix; unrelated
 * properties are ignored. Caller guarantees the snapshot represents a 2D map.
 * Snapshots from different times must use the same scroll-neutral reference plane.
 */
export interface ProjectionMatrix {
  readonly a: number
  readonly b: number
  readonly c: number
  readonly d: number
  readonly e: number
  readonly f: number
}
