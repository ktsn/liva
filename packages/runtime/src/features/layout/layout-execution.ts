import { getOrAdd } from '../../evaluation/map.ts'
import { isLayoutStyleProperty } from '../../layout/style-properties.ts'
import { observeLayoutStyles } from '../../layout/style-observation.ts'
import type { ActiveTrack } from '../../execution/browser-executor.ts'
import { LayoutStyleBaseline } from './layout-style-baseline.ts'
import {
  changeLayoutStyleSource,
  ownLayoutStyleSource,
  readLayoutStyleObservations,
  layoutStyleSourceTimes,
  layoutStyleSourceRevision,
  type LayoutStyleObservation,
  type LayoutStyleProjection,
} from '../../layout/style-observation.ts'
import type { LayoutBoxConstraints } from './layout-constraints.ts'
import { batchLayoutWrites } from './layout-write-phase.ts'
import { waapiProperty } from '../../motion/animation.ts'
import { compositionLayerSelection } from '../../composition/layer-cascade.ts'
import { resolveSelectedLayout } from './layout-resolution.ts'
import type { LayoutCandidate } from './layout-participant.ts'
import { releaseResources } from '../../evaluation/resource-cleanup.ts'
import { definitionFacts } from '../../model/targets.ts'
import type { BrowserExecutor } from '../../execution/browser-executor.ts'
import { writeOwnedStyle, type OwnedElement } from '../../execution/style-ownership.ts'

export class LayoutExecution {
  onLayoutChange?: () => void

  readonly #host: Pick<
    BrowserExecutor,
    | 'disposed'
    | 'bindingInterrupted'
    | 'definition'
    | 'values'
    | 'layerResolution'
    | 'targetReceivers'
    | 'lifecycleOwns'
    | 'active'
    | 'suspended'
    | 'presentationMode'
    | 'motion'
    | 'playback'
  >

  constructor(
    host: Pick<
      BrowserExecutor,
      | 'disposed'
      | 'bindingInterrupted'
      | 'definition'
      | 'values'
      | 'layerResolution'
      | 'targetReceivers'
      | 'lifecycleOwns'
      | 'active'
      | 'suspended'
      | 'presentationMode'
      | 'motion'
      | 'playback'
    >,
  ) {
    this.#host = host
  }

  advanceRevision() {
    this.#layoutGeneration++
  }

  acceptedPresentation() {
    this.advanceRevision()
    this.onLayoutChange?.()
  }

  presentationChanged() {
    // Physical aliases, preview and retained Presence can suppress projection.
    for (const candidate of this.layoutCandidates()) {
      if (candidate.blocked) this.layoutTransform(candidate.element, undefined)
    }

    this.onLayoutChange?.()
  }

  private write(element: HTMLElement, property: string, value: string) {
    writeOwnedStyle(this.#layoutOwned, element, property, value, 'important', {
      exclusive: true,
      reorder: property !== 'transform',
    })
  }

  layoutTemplateStyle(element: HTMLElement, patch: (source: string) => string) {
    const owned = this.#layoutOwned.get(element)
    const output = this.#layoutEffects.get(element)

    if (!owned || output?.transform === undefined) return

    if (owned.history.updateTemplate(patch)) changeLayoutStyleSource(element)

    // Vue may have replaced the inline correction during its patch. Reapply
    // the current sample, leaving the trajectory and geometry scheduler alone.
    this.write(element, 'transform', output.transform)

    for (const [property, value] of output.constraints ?? []) this.write(element, property, value)
    for (const [property, value] of output.correction) this.write(element, property, value)
  }

  writeOrdinary(element: HTMLElement, property: string, write: () => void) {
    const projection = this.#layoutEffects.get(element)?.styles

    if (projection && isLayoutStyleProperty(property)) {
      observeLayoutStyles([element], () => {
        const owned = this.#layoutOwned.get(element)
        const before = element.style.cssText
        write()
        owned?.history.updateAuthored(before, element.style.cssText)
        this.#readPaintSource(element, projection)
      })

      return
    }

    write()
  }

  #readPaintSource(element: HTMLElement, projection: LayoutStyleProjection) {
    this.#layoutStyleSources
      .get(element)
      ?.read(
        element,
        projection.width,
        projection.height,
        layoutStyleSourceRevision(element.ownerDocument),
        layoutStyleSourceTimes(element),
      )
  }

  refreshPaintSources(prepared: readonly ActiveTrack[]) {
    const elements = [
      ...new Set(
        prepared
          .filter((entry) => isLayoutStyleProperty(entry.track.property))
          .map((entry) => entry.element),
      ),
    ]

    observeLayoutStyles(elements, () => {
      for (const element of elements) {
        const projection = this.#layoutEffects.get(element)?.styles

        if (projection) this.#readPaintSource(element, projection)
      }
    })
  }

  /** Restores natural CSS for these receivers until the returned cleanup reapplies their output. */
  suspendLayout(elements?: ReadonlySet<HTMLElement>) {
    const projections = (this.#host.disposed ? [] : [...this.#layoutEffects]).flatMap(
      ([element, { transform, constraints, styles }]) =>
        transform !== undefined && (!elements || elements.has(element))
          ? [{ element, transform, constraints, styles }]
          : [],
    )

    for (const { element } of projections) this.layoutTransform(element, undefined)

    return () => {
      readLayoutStyleObservations(
        projections,
        ({ element, styles }) =>
          styles && this.layoutStyleObservation(element, styles.width, styles.height),
      )
      batchLayoutWrites(() => {
        for (const { element, transform, constraints, styles } of projections)
          this.layoutTransform(element, transform, constraints, styles)
      })
    }
  }

  #layoutGeneration = 0

  readonly #layoutOwned = new Map<HTMLElement, OwnedElement>()

  readonly #layoutStyleSources = new Map<HTMLElement, LayoutStyleBaseline>()

  readonly #layoutEffects = new Map<
    HTMLElement,
    {
      animation: Animation
      effect: KeyframeEffect
      transform?: string
      constraints?: LayoutBoxConstraints
      styles?: LayoutStyleProjection
      correction: ReadonlyMap<string, string>
      releaseStyleSource: () => void
      addresses: Set<string>
    }
  >()

  readonly #layoutMeasurements = new Map<Animation, 'active' | 'releasing'>()

  get layoutRevision() {
    return this.#layoutGeneration
  }

  /** Potential targets include inactive declarations, so enablement captures a fresh shape. */
  layoutCandidates(transactionRevision?: number): readonly LayoutCandidate[] {
    if (this.#host.disposed || this.#host.bindingInterrupted) return []

    const { definition, values, layerResolution } = this.#host
    const configurations =
      transactionRevision === undefined || transactionRevision !== this.layoutRevision
        ? (layerResolution.layout ?? [])
        : resolveSelectedLayout(
            layerResolution.selection ?? [
              ...compositionLayerSelection(definition, layerResolution.composition),
            ],
            values,
            new Map(),
            layerResolution.prepared,
          )
    const candidates = new Map<HTMLElement, LayoutCandidate>()

    for (const target of definitionFacts(this.#host.definition).projected) {
      for (const receiver of this.#host.targetReceivers.get(target) ?? []) {
        const element = receiver.element
        const explicit = this.#host.layerResolution.presentation.targets.some(
          (selected) =>
            this.#host.targetReceivers
              .get(selected.name)
              ?.some((binding) => binding.element === element) &&
            selected.properties.some((property) => property.name === 'transform'),
        )
        const scoped =
          this.#host.lifecycleOwns(element, 'transform') ||
          this.#host.active.some(
            (entry) => entry.element === element && entry.track.property === 'transform',
          )
        candidates.set(element, {
          element,
          spring: this.#host.playback?.trajectory,
          configuration:
            configurations.find((configuration) => configuration.target === target) ??
            candidates.get(element)?.configuration,
          blocked:
            this.#host.suspended ||
            this.#host.presentationMode !== 'live' ||
            this.#host.motion.matches ||
            explicit ||
            scoped,
        })
      }
    }

    return [...candidates.values()]
  }

  /**
   * Temporary projection overrides CSS at important priority. Ordinary style writes
   * and generated output use the same ownership implementation. For generated
   * declarations, Vue updates the restoration value through the template hook.
   * Optional constraints are fixed used CSS lengths captured from the natural box:
   * they retain destination padding/text layout when an absolute containing block
   * changes. Undefined transform releases all temporary properties and native output.
   */
  #restoreInline(element: HTMLElement) {
    const owned = this.#layoutOwned.get(element)
    if (owned) {
      element.style.cssText = owned.history.current().cssText
      owned.history.didWrite()
    }

    return owned
  }

  #dropInline(element: HTMLElement, owned = this.#layoutOwned.get(element)) {
    if (this.#layoutOwned.get(element) === owned) this.#layoutOwned.delete(element)
  }

  layoutTransform(
    element: HTMLElement,
    transform: string | undefined,
    constraints?: LayoutBoxConstraints,
    styles?: LayoutStyleProjection,
  ) {
    batchLayoutWrites((finishLayoutWrites) => {
      if (transform === undefined) {
        const output = this.#layoutEffects.get(element)
        this.#restoreInline(element)

        if (output) {
          output.animation.cancel()
          // Discard transform transitions created from generated values, so release
          // cannot continue a size interpolation after projection has ended. This
          // target's transform and optional stabilization properties were owned;
          // unrelated properties/elements stay intact.
          finishLayoutWrites(
            element,
            [...output.addresses, ...(output.constraints?.keys() ?? [])],
            () => {
              // A later write in the same phase may have reacquired this output.
              if (this.#layoutEffects.get(element) === output && output.transform === undefined) {
                this.#dropInline(element)
                output.releaseStyleSource()
                this.#layoutEffects.delete(element)
                this.#layoutStyleSources.delete(element)
              }
            },
          )
        }

        // Retain ownership until restoration succeeds, so failed cleanup remains
        // retryable by the executor's later teardown rather than becoming orphaned.
        if (output) output.transform = undefined
        else this.#layoutStyleSources.delete(element)
        return
      }

      let output = this.#layoutEffects.get(element)
      const created = output === undefined
      const projection = styles ?? output?.styles
      const correction = projection
        ? this.#layoutStyleSource(element).correct(projection.distortion)
        : new Map<string, string>()
      const previousCorrection = output?.correction
      const correctionChanged =
        previousCorrection !== undefined &&
        (previousCorrection.size !== correction.size ||
          [...correction.keys()].some((property) => !previousCorrection.has(property)))
      const sizingChanged =
        correctionChanged ||
        (output?.constraints?.size ?? 0) !== (constraints?.size ?? 0) ||
        [...(constraints ?? [])].some(
          ([property, value]) => output?.constraints?.get(property) !== value,
        )
      if (sizingChanged) {
        const owned = this.#restoreInline(element)
        if (owned) this.#dropInline(element, owned)
        finishLayoutWrites(element, [
          'transform',
          ...(output?.addresses ?? []),
          ...(output?.constraints?.keys() ?? []),
          ...(constraints?.keys() ?? []),
        ])
      }
      if (!output) {
        finishLayoutWrites(element, [
          'transform',
          ...(constraints?.keys() ?? []),
          ...correction.keys(),
        ])
        const { effect, animation } = layoutAnimation(element, undefined, transform)
        output = {
          animation,
          effect,
          correction: new Map(),
          addresses: new Set(['transform']),
          releaseStyleSource: ownLayoutStyleSource(
            element,
            () => this.#prepareStyleSource(element),
            batchLayoutWrites,
          ),
        }
        this.#layoutEffects.set(element, output)
      }

      if (sizingChanged || created) {
        const owner = output
        finishLayoutWrites(
          element,
          ['transform', ...(constraints?.keys() ?? []), ...correction.keys()],
          (addresses) => {
            for (const address of addresses) owner.addresses.add(address)
          },
        )
      }

      if (output.animation.playState === 'idle') {
        output.animation.pause()
        output.animation.currentTime = 0
      }

      // CSS transitions can interpolate even an important inline transform. A
      // generic effect gives this same owned value later animation composite order;
      // the inline path still overrides author-important declarations. Both paths
      // carry the identical numeric output and have one Executor-owned lifetime.
      output.effect.setKeyframes(projectionFrames(transform, constraints, correction))
      this.write(element, 'transform', transform)
      if (sizingChanged)
        for (const [property, value] of constraints ?? []) this.write(element, property, value)
      for (const [property, value] of correction) this.write(element, property, value)
      if (sizingChanged) output.constraints = constraints ? new Map(constraints) : undefined
      output.correction = correction
      output.styles = projection
      output.transform = transform
    })
  }

  /** Supplies fresh CSS/Liva paint values without reading geometry or restarting authored effects. */
  layoutStyleObservation(
    element: HTMLElement,
    width: number,
    height: number,
  ): LayoutStyleObservation | undefined {
    const baseline = this.#layoutStyleSource(element)
    const times = layoutStyleSourceTimes(element)
    if (baseline.matches(width, height, layoutStyleSourceRevision(element.ownerDocument), times))
      return undefined

    return {
      element,
      read: () =>
        baseline.read(
          element,
          width,
          height,
          layoutStyleSourceRevision(element.ownerDocument),
          times,
        ),
    }
  }

  #layoutStyleSource(element: HTMLElement): LayoutStyleBaseline {
    const baseline = getOrAdd(this.#layoutStyleSources, element, () => new LayoutStyleBaseline())

    return baseline
  }

  /** Only paint output is excluded; transform and fixed layout stabilization remain installed. */
  #prepareStyleSource(element: HTMLElement): () => void {
    const output = this.#layoutEffects.get(element)
    const owned = this.#layoutOwned.get(element)
    const transform = output?.transform
    if (!output || !owned || output.correction.size === 0 || transform === undefined)
      return () => {}
    const restore = () => {
      if (
        !this.#host.disposed &&
        this.#layoutEffects.get(element) === output &&
        output.transform !== undefined
      )
        this.layoutTransform(element, output.transform, output.constraints, output.styles)
    }

    try {
      const source = owned.history.current()
      output.effect.setKeyframes(projectionFrames(transform, output.constraints))
      element.style.cssText = source.cssText

      // Preserve all geometry declarations with their existing important priority.
      for (const [property, value] of [['transform', transform], ...(output.constraints ?? [])])
        element.style.setProperty(property, value, 'important')
    } catch (error) {
      releaseResources([
        () => {
          throw error
        },
        restore,
      ])
    } finally {
      owned.history.didWrite()
    }

    return restore
  }

  /**
   * Excludes visual transforms for one synchronous read while preserving unrelated
   * authored declarations and native effect objects. A generic replacement has later effect
   * order than CSS transitions/animations. The collector verifies actual cascade
   * effectiveness; author important declarations may still defeat this overlay.
   */
  layoutMeasure(element: HTMLElement, properties: ReadonlyMap<string, string>): () => void {
    this.#retryLayoutMeasurements()
    const animation = layoutAnimation(element, properties).animation
    this.#layoutMeasurements.set(animation, 'active')
    const { transform: projection, constraints } = this.#layoutEffects.get(element) ?? {}

    try {
      animation.pause()
      animation.currentTime = 0
      // Neutralize only generated visual projection. Keep its fixed logical size
      // constraints/padding during this collector read so destination text/containing-block
      // layout stays stable. The shared natural-measurement prepare phase releases
      // all output instead. Unrelated authored effects keep their own clocks.
      if (projection !== undefined)
        this.layoutTransform(element, 'matrix(1, 0, 0, 1, 0, 0)', constraints)
    } catch (error) {
      releaseResources([
        () => {
          throw error
        },
        () => this.#cancelLayoutMeasurement(animation),
      ])
    }

    return () => {
      if (this.#layoutMeasurements.get(animation) !== 'active') {
        this.#cancelLayoutMeasurement(animation)
        return
      }

      try {
        if (projection !== undefined && !this.#host.disposed)
          this.layoutTransform(element, projection, constraints)
      } finally {
        this.#cancelLayoutMeasurement(animation)
      }
    }
  }

  /** Releases temporary output and retries retained observation cleanup. Failed resources stay owned. */
  layoutCleanup() {
    this.releaseLayout()
  }

  #cancelLayoutMeasurement(animation: Animation) {
    if (!this.#layoutMeasurements.has(animation)) return

    this.#layoutMeasurements.set(animation, 'releasing')
    animation.cancel()
    this.#layoutMeasurements.delete(animation)
  }

  #retryLayoutMeasurements() {
    releaseResources(
      [...this.#layoutMeasurements]
        .filter(([, state]) => state === 'releasing')
        .map(
          ([animation]) =>
            () =>
              this.#cancelLayoutMeasurement(animation),
        ),
    )
  }

  releaseLayout() {
    batchLayoutWrites(() =>
      releaseResources([
        ...[...new Set([...this.#layoutEffects.keys(), ...this.#layoutStyleSources.keys()])].map(
          (element) => () => this.layoutTransform(element, undefined),
        ),
        ...[...this.#layoutMeasurements.keys()].map(
          (animation) => () => this.#cancelLayoutMeasurement(animation),
        ),
      ]),
    )
  }
}

/** The same native frame and effect clock serve projection and observation ownership. */
function projectionFrames(
  transform?: string,
  constraints?: ReadonlyMap<string, string>,
  correction?: ReadonlyMap<string, string>,
): Keyframe[] {
  const frame = Object.fromEntries(
    [...(constraints ?? []), ...(correction ?? [])].map(([property, value]) => [
      waapiProperty(property),
      value,
    ]),
  )
  if (transform !== undefined) frame.transform = transform

  return [frame, frame]
}

function layoutAnimation(
  element: HTMLElement,
  properties?: ReadonlyMap<string, string>,
  transform?: string,
) {
  const effect = new KeyframeEffect(element, projectionFrames(transform, properties), {
    duration: 1,
    fill: 'both',
  })

  return { effect, animation: new Animation(effect, element.ownerDocument.timeline) }
}
