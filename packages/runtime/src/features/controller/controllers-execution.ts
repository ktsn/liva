import type { ControllerBinding } from './controller-planning.ts'
import { layerPropertyKey } from '../../model/presentation.ts'
import { propertyController, type PropertyController } from '../../motion/controllers.ts'
import { layerTargets } from '../../composition/layers.ts'
import { evaluate, type VariableValues } from '../../evaluation/expression.ts'
import type { Definition } from '../../model/definition.ts'
import type { BrowserExecutor } from '../../execution/browser-executor.ts'
/** Configured instances remain registered while another controller/declaration owns their address. */
export type ControllerState = {
  /** Logical target/property identity used to compare selected owners. */
  readonly key: string

  /** Selected for live control, including controllers currently using an unreadable-value fallback. */
  active: boolean
}

export class ControllersExecution {
  private readonly host: Pick<BrowserExecutor, 'write' | 'propertyMotion' | 'report'>

  constructor(host: Pick<BrowserExecutor, 'write' | 'propertyMotion' | 'report'>) {
    this.host = host
  }

  private readonly controllers = new Map<PropertyController, ControllerState>()

  clear() {
    this.controllers.clear()
  }

  setPreview(enabled: boolean) {
    for (const controller of this.controllers.keys()) controller.setPreview(enabled)
  }

  terminalControls() {
    const controlled = [...this.controllers]
      .filter(([, state]) => state.active)
      .map(([controller]) => controller.control())

    for (const value of controlled) {
      if (value) this.host.write(value.element, value.property, value.value)
    }
  }

  configureControllers(definition: Definition, values: VariableValues) {
    this.controllers.clear()

    for (const target of layerTargets(definition)) {
      for (const property of target.properties) {
        if (property.value.kind !== 'binding') continue

        const controller = propertyController(evaluate(property.value.expression, values))
        this.controllers.set(controller, {
          key: layerPropertyKey(target.name, property.name),
          active: false,
        })
        controller.configure({
          target: target.name,
          property: property.name,
          motion: this.host.propertyMotion,
          report: (message) => this.host.report({ code: 'runtime.controller', message }),
        })
      }
    }
  }

  optionalControllerTargets(definition: Definition): ReadonlySet<string> {
    return new Set(
      layerTargets(definition)
        .filter((target) => target.properties.some((property) => property.value.kind === 'binding'))
        .map((target) => target.name),
    )
  }

  releaseControllers(time = performance.now()) {
    for (const [controller, state] of this.controllers) {
      if (!state.active) continue

      controller.release(time)
      state.active = false
    }
  }

  /** Runtime passes only selected bindings; capability objects remain within existing controller APIs. */
  applyControllers(
    bindings: readonly ControllerBinding[],
    values: VariableValues,
    time: number,
  ): ReadonlyMap<string, string | undefined> {
    const nextOwners = new Map<string, PropertyController>()
    const outputs = new Map<string, string | undefined>()

    for (const binding of bindings) {
      const snapshot = evaluate(binding.expression, values)
      const controller = propertyController(snapshot)
      const key = layerPropertyKey(binding.target, binding.property)
      nextOwners.set(key, controller)

      controller.acquire(time)

      outputs.set(key, controller.control()?.value)
    }

    for (const [controller, state] of this.controllers) {
      const selected = nextOwners.get(state.key) === controller

      if (state.active && !selected) controller.release(time)

      state.active = selected
    }

    return outputs
  }
}
