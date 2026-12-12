import { documentLayout } from './document-layout.ts'
import { LayoutReadBatch } from './layout-bounds.ts'
import { releaseResources } from '../evaluation/resource-cleanup.ts'

/** Shared per-document geometry reads. Publication never interleaves with the read phase. */
type Registration = {
  /**
   * Reads geometry and returns a callback that publishes the captured snapshot.
   * The scheduler completes every read before invoking any publication callback
   * so projection updates cannot affect subsequent reads in the same batch.
   */
  readonly read: (batch: LayoutReadBatch) => () => void
  readonly options: LayoutReadOptions
  active: boolean
}

/** Browser owner hooks for a shared observation phase. Initialization failures still throw. */
export interface LayoutReadOptions {
  /** Skip synchronous initialization when the caller already captured the current geometry. */
  readonly initial?: false
  /** Remove temporary output before any reader; restore only after all reads/publications. */
  readonly prepare?: () => (() => void) | undefined
  /** Owns asynchronous read/publication/restoration failure cleanup and monitoring. */
  readonly onError?: (error: unknown) => void
}

export class LayoutScheduler {
  readonly #registrations = new Set<Registration>()
  readonly #observed = new Map<HTMLElement, number>()
  private readonly resize: ResizeObserver
  #frame: number | undefined
  readonly #view: Window
  private disposed = false

  readonly #document: Document
  readonly #layout: ReturnType<typeof documentLayout>

  constructor(document: Document, layout: ReturnType<typeof documentLayout>) {
    this.#document = document
    this.#layout = layout
    const view = document.defaultView

    if (!view) {
      throw new Error('Layout measurement requires a browsing context')
    }

    this.#view = view
    this.resize = new ResizeObserver(this.invalidate)
    view.addEventListener('resize', this.invalidate)
    document.addEventListener('load', this.invalidate, true)
    document.fonts.addEventListener('loadingdone', this.invalidate)
    document.fonts.addEventListener('loadingerror', this.invalidate)
  }

  invalidate = () => {
    if (this.disposed || this.#registrations.size === 0 || this.#frame !== undefined) {
      return
    }

    this.#frame = this.#view.requestAnimationFrame(this.#flush)
  }

  #flush = () => {
    this.#frame = undefined

    if (this.disposed) {
      return
    }

    this.batch([...this.#registrations])

    if (
      [...this.#layout.geometryAnimations].some((animation) => animation.playState === 'running')
    ) {
      this.invalidate()
    }
  }

  /** Every owner restores even when another reader/publication failed. */
  private batch(readers: readonly Registration[], initializing?: Registration) {
    const failed = new Set<Registration>()
    const errors: unknown[] = []
    const restorations: { registration: Registration; restore: () => void }[] = []
    const publications: { registration: Registration; publish: () => void }[] = []
    const run = <T>(registration: Registration, action: () => T): T | undefined => {
      try {
        return action()
      } catch (error) {
        failed.add(registration)

        if (registration === initializing || !registration.options.onError) {
          errors.push(error)
        } else {
          try {
            registration.options.onError(error)
          } catch (handlingError) {
            errors.push(
              new AggregateError([error, handlingError], 'Layout failure handling failed', {
                cause: error,
              }),
            )
          }
        }

        return undefined
      }
    }

    for (const registration of this.#registrations) {
      const restore = run(registration, () => registration.options.prepare?.())

      if (restore) {
        restorations.push({ registration, restore })
      }
    }

    // prepare may remove an ancestor correction and change a containing block.
    // Construct the shared cache only after every owner has completed that phase.
    const batch = new LayoutReadBatch()

    for (const registration of readers) {
      if (!registration.active || failed.has(registration)) {
        continue
      }

      const publish = run(registration, () => registration.read(batch))

      if (publish) {
        publications.push({ registration, publish })
      }
    }

    for (const { registration, publish } of publications) {
      if (registration.active) {
        run(registration, publish)
      }
    }

    for (const { registration, restore } of restorations) {
      run(registration, restore)
    }

    // Shared cleanup preserves original identities, and combines independent
    // unhandled failures only after all owners have had their restoration attempt.
    releaseResources(
      errors.map((error) => () => {
        throw error
      }),
    )
  }

  register(
    read: Registration['read'],
    elements: readonly HTMLElement[],
    options: LayoutReadOptions,
  ): () => void {
    const registration = { read, options, active: true }
    this.#registrations.add(registration)

    // Initial binding is synchronous so the owning Motion settles before first paint.
    try {
      if (options.initial !== false) {
        this.batch([registration], registration)
      }
    } catch (error) {
      this.#registrations.delete(registration)

      if (this.#registrations.size === 0) {
        this.dispose()
      }

      throw new Error('Initial layout measurement failed', { cause: error })
    }

    for (const element of elements) {
      this.#observed.set(element, (this.#observed.get(element) ?? 0) + 1)
      this.resize.observe(element)
    }

    return () => {
      if (!registration.active) {
        return
      }

      registration.active = false
      this.#registrations.delete(registration)

      for (const element of elements) {
        // Each registration increments these counts before exposing its cleanup.
        const count = this.#observed.get(element)! - 1

        if (count === 0) {
          this.#observed.delete(element)
          this.resize.unobserve(element)
        } else {
          this.#observed.set(element, count)
        }
      }

      if (this.#registrations.size === 0) {
        this.dispose()
      }
    }
  }

  private dispose() {
    this.disposed = true

    if (this.#frame !== undefined) {
      this.#view.cancelAnimationFrame(this.#frame)
    }

    this.resize.disconnect()
    this.#view.removeEventListener('resize', this.invalidate)
    this.#document.removeEventListener('load', this.invalidate, true)
    this.#document.fonts.removeEventListener('loadingdone', this.invalidate)
    this.#document.fonts.removeEventListener('loadingerror', this.invalidate)
    this.#layout.scheduler = undefined
  }
}

export function registerLayoutRead(
  document: Document,
  read: Registration['read'],
  elements: readonly HTMLElement[],
  options: LayoutReadOptions = {},
): () => void {
  const layout = documentLayout(document)
  const scheduler = (layout.scheduler ??= new LayoutScheduler(document, layout))

  const cleanup = scheduler.register(read, elements, options)

  if (layout.geometryAnimations.size > 0) {
    scheduler.invalidate()
  }

  return cleanup
}

export { trackLayoutAnimation } from './geometry-animations.ts'
