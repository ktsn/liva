import { documentLayout } from './document-layout.ts'
import { registerPaintAnimation, trackLayoutStyleSource } from './style-observation.ts'
import { isLayoutStyleProperty } from './style-properties.ts'

const visualProperties: ReadonlySet<string> = new Set([
  'transform',
  'translate',
  'rotate',
  'scale',
  'opacity',
])

/** Only Liva-managed layout effects opt into per-frame invalidation. */
export function registerLayoutAnimation(
  element: HTMLElement,
  property: string,
  animation: Animation,
) {
  if (isLayoutStyleProperty(property)) {
    return registerPaintAnimation(element, animation)
  }

  if (visualProperties.has(property)) {
    return undefined
  }

  const layout = documentLayout(element.ownerDocument)
  const active = layout.geometryAnimations

  if (active.has(animation)) {
    return undefined
  }

  active.add(animation)
  layout.scheduler?.invalidate()

  return () => {
    if (active.delete(animation)) {
      layout.scheduler?.invalidate()
    }
  }
}

/** Native observation for callers without a presentation completion owner. */
export function trackLayoutAnimation(element: HTMLElement, property: string, animation: Animation) {
  if (isLayoutStyleProperty(property)) {
    trackLayoutStyleSource(element, animation)
    return
  }

  const release = registerLayoutAnimation(element, property, animation)

  if (!release) {
    return
  }

  const remove = () => {
    animation.removeEventListener('finish', remove)
    animation.removeEventListener('cancel', remove)
    release()
  }
  animation.addEventListener('finish', remove, { once: true })
  animation.addEventListener('cancel', remove, { once: true })
}
