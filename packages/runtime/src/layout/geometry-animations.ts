import { getOrAdd } from '../evaluation/map.ts'
import { registerPaintAnimation, trackLayoutStyleSource } from './style-observation.ts'
import { isLayoutStyleProperty } from './style-properties.ts'

// Track Liva animation lifetimes independently of whether any Motion is measuring.
// When observation starts later it can see already-running effects in the document.
export const managedAnimations = new WeakMap<Document, Set<Animation>>()
export const visualProperties = new Set(['transform', 'translate', 'rotate', 'scale', 'opacity'])
const observers = new WeakMap<Document, () => void>()

/** Connects the document's shared geometry scheduler to changes in the active set. */
export function observeGeometryAnimations(document: Document, invalidate: () => void) {
  observers.set(document, invalidate)

  return () => {
    observers.delete(document)
  }
}

/** Only Liva-managed layout effects opt into per-frame invalidation. */
export function registerLayoutAnimation(
  element: HTMLElement,
  property: string,
  animation: Animation,
) {
  if (isLayoutStyleProperty(property)) return registerPaintAnimation(element, animation)
  if (visualProperties.has(property)) return undefined

  const document = element.ownerDocument
  const active = getOrAdd(managedAnimations, document, () => new Set())

  if (active.has(animation)) return undefined

  active.add(animation)
  observers.get(document)?.()

  return () => {
    if (active.delete(animation)) observers.get(document)?.()
  }
}

/** Native observation for callers without a presentation completion owner. */
export function trackLayoutAnimation(element: HTMLElement, property: string, animation: Animation) {
  if (isLayoutStyleProperty(property)) {
    trackLayoutStyleSource(element, animation)
    return
  }

  const release = registerLayoutAnimation(element, property, animation)
  if (!release) return

  const remove = () => {
    animation.removeEventListener('finish', remove)
    animation.removeEventListener('cancel', remove)
    release()
  }
  animation.addEventListener('finish', remove, { once: true })
  animation.addEventListener('cancel', remove, { once: true })
}
