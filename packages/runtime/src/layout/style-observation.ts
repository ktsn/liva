import { getOrAdd } from '../evaluation/map.ts'
import type { ProjectionMatrix } from './projection-matrix.ts'
import { releaseResources } from '../evaluation/resource-cleanup.ts'

/** Natural destination border-box CSS px and cumulative generated local distortion. */
export interface LayoutStyleProjection {
  readonly width: number
  readonly height: number
  readonly distortion: ProjectionMatrix
}

/** One fresh, uncorrected paint snapshot in the current natural destination basis. */
export interface LayoutStyleObservation {
  readonly element: HTMLElement
  read(): void
}

// Paint source inheritance crosses Motion roots. Weak receiver keys retain no
// detached tree after both the native/Executor owners have released it.
type StyleOwner = {
  readonly prepare: () => () => void
  readonly batch?: (write: () => void) => void
}

const owners = new WeakMap<HTMLElement, StyleOwner>()
const animations = new WeakMap<HTMLElement, Set<Animation>>()
// Final/removed sources must invalidate inherited caches even after their last
// native handle disappears. Unchanged paused clocks otherwise retain their cache.
const revisions = new WeakMap<Document, number>()

/** Invalidates retained paint sources without starting work or touching geometry. */
export function changeLayoutStyleSource(element: HTMLElement) {
  const document = element.ownerDocument
  revisions.set(document, (revisions.get(document) ?? 0) + 1)
}

/** Current known Liva paint-source epoch, shared where CSS inheritance crosses applications. */
export function layoutStyleSourceRevision(document: Document): number {
  return revisions.get(document) ?? 0
}

/** Registers the existing temporary owner; stale cleanup cannot unregister a replacement. */
export function ownLayoutStyleSource(
  element: HTMLElement,
  prepare: StyleOwner['prepare'],
  batch?: StyleOwner['batch'],
): () => void {
  const owner = { prepare, batch }
  owners.set(element, owner)

  return () => {
    if (owners.get(element) === owner) owners.delete(element)
  }
}

/** Registers live paint without a second completion listener on the browser effect. */
export function registerPaintAnimation(element: HTMLElement, animation: Animation) {
  const active = getOrAdd(animations, element, () => new Set())

  const existed = active.has(animation)
  if (!existed) {
    active.add(animation)
    changeLayoutStyleSource(element)
  }
  return () => {
    if (active.delete(animation)) changeLayoutStyleSource(element)
  }
}

/** Native observation also supports independent paint effects with no playback owner. */
export function trackLayoutStyleSource(element: HTMLElement, animation: Animation) {
  if (animations.get(element)?.has(animation)) return
  const release = registerPaintAnimation(element, animation)
  const remove = () => {
    release()
    releaseResources([
      () => animation.removeEventListener('finish', remove),
      () => animation.removeEventListener('cancel', remove),
    ])
  }

  try {
    animation.addEventListener('finish', remove, { once: true })
    animation.addEventListener('cancel', remove, { once: true })
  } catch (error) {
    releaseResources([
      () => {
        throw error
      },
      remove,
    ])
  }
}

/** One owned document-timeline source sample; clocks are native effect-local milliseconds. */
export interface LayoutStyleSourceTime {
  readonly animation: Animation
  readonly time: Animation['currentTime']
}

/** Metadata-only source clocks, including ancestors. No style/geometry read or polling loop. */
export function layoutStyleSourceTimes(element: HTMLElement): readonly LayoutStyleSourceTime[] {
  const times: LayoutStyleSourceTime[] = []
  let current: HTMLElement | null = element

  while (current) {
    for (const animation of animations.get(current) ?? [])
      if (animation.playState !== 'idle') times.push({ animation, time: animation.currentTime })
    current = current.parentElement
  }

  return times
}

/**
 * Excludes every relevant temporary paint owner before reading any source and
 * restores all owners before returning. Ancestors are included across runtimes,
 * so CSS inherit never turns generated parent output into a child baseline.
 * Geometry transforms/constraints remain installed. Failed preparation/read still
 * attempts every acquired cleanup and preserves original failure identities.
 */
export function observeLayoutStyles<T>(elements: readonly HTMLElement[], read: () => T): T {
  const sources = new Set<StyleOwner>()

  for (const element of elements) {
    const path: HTMLElement[] = []
    let current: HTMLElement | null = element

    while (current) {
      path.push(current)
      current = current.parentElement
    }

    for (const ancestor of path.toReversed()) {
      const owner = owners.get(ancestor)
      if (owner) sources.add(owner)
    }
  }

  if (!sources.size) return read()

  const batch = [...sources].find((source) => source.batch !== undefined)?.batch ?? run
  const restorations: (() => void)[] = []
  let result: T

  releaseResources([
    () => {
      batch(() => {
        for (const source of sources) restorations.push(source.prepare())
      })

      result = read()
    },
    () => batch(() => releaseResources(restorations.toReversed())),
  ])

  // A failed read propagates above; a successful callback assigns result once.
  return result!
}

/** Prepare one set of paint owners and sample every requested correction baseline. */
export function readLayoutStyleObservations<T>(
  entries: readonly T[],
  select: (entry: T) => LayoutStyleObservation | undefined,
) {
  const observations = entries.flatMap((entry) => select(entry) ?? [])
  observeLayoutStyles(
    observations.map((observation) => observation.element),
    () => {
      for (const observation of observations) observation.read()
    },
  )
}

function run(action: () => void) {
  action()
}
