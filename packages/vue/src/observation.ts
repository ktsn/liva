import type { Definition, MotionFeature, MotionRuntime } from '@liva-ui/runtime'
import type { ComponentCustomOptions } from 'vue'
import type { InstanceBinding, LivaOptions } from './compiled.ts'

export interface RootObservation {
  mounted(): void
  updated(): void
  unmounted(): void
}

export type PrepareObservation<Runtime> = (
  component: ComponentCustomOptions,
) => (
  runtime: Runtime,
  hooks: readonly MotionFeature[],
  element: HTMLElement,
  definition: Definition,
  registered: () => boolean,
) => RootObservation | undefined

/** Connects optional source identities and observers to the manual Vue entry. */
export function prepareObservation(options: LivaOptions): PrepareObservation<MotionRuntime> {
  return (component) => {
    const source = options.source?.(component)

    return (runtime, hooks, element, definition, registered) => {
      const inspection = hooks
        .find((hook) => typeof hook.inspect === 'function')
        ?.inspect?.(runtime)

      if (!options.observe) {
        return undefined
      }

      const binding = {
        label: definition.name,
        source,
        runtime,
        ...(inspection && { inspection }),
        get definition() {
          return runtime.definition
        },
        bounds() {
          if (!registered()) {
            return undefined
          }

          const { top, bottom, left, right, width, height } = element.getBoundingClientRect()

          return { top, bottom, left, right, width, height }
        },
      } satisfies InstanceBinding

      return {
        mounted() {
          binding.label =
            element.getAttribute('aria-label') ??
            `${definition.name} ${element.textContent.trim().slice(0, 30)}`
          options.observe?.('mount', binding)
        },
        updated: () => options.observe?.('update', binding),
        unmounted: () => options.observe?.('unmount', binding),
      }
    }
  }
}
