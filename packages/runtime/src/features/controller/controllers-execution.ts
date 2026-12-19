import { controllerDeclarations } from './controller-declarations.ts'
import type { ControllerBinding } from './controller-planning.ts'
import { layerPropertyKey } from '../../model/presentation.ts'
import { propertyController, type PropertyController } from '../../motion/controllers.ts'
import { definitionFacts } from '../../model/targets.ts'
import { evaluate, type VariableValues } from '../../evaluation/expression.ts'
import type { RuntimeValue } from '../../evaluation/reactive-value.ts'
import type { Definition } from '../../model/definition.ts'
import type { BrowserExecutor } from '../../execution/browser-executor.ts'
type ControllerHost = Pick<BrowserExecutor, 'write' | 'propertyMotion' | 'report'>

export class ControllersExecution {
  readonly #host: ControllerHost

  constructor(host: ControllerHost) {
    this.#host = host
  }

  // Only selected controllers are strongly held. Scope retirement is owned
  // by the call store, including calls discarded after validation.
  #controllers = new Map<string, PropertyController>()
  readonly localSources = new Map<string, (value: RuntimeValue) => void>()

  clear() {
    this.#controllers.clear()
  }

  terminalControls() {
    const controlled = [...this.#controllers.values()].map((controller) => controller.control())

    for (const value of controlled) {
      if (value) {
        this.#host.write(value.element, value.property, value.value)
      }
    }
  }

  configureControllers(definition: Definition, values: VariableValues) {
    for (const { target, property, expression } of controllerDeclarations(definition, values)) {
      const configure = (value: RuntimeValue) =>
        propertyController(value).configure({
          target,
          property,
          motion: this.#host.propertyMotion,
          report: (message) => this.#host.report({ code: 'runtime.controller', message }),
        })

      if (expression.kind === 'reference') {
        const [name] = expression.path
        this.localSources.set(name, configure)

        if (!Object.hasOwn(values, name)) {
          continue
        }
      }

      configure(evaluate(expression, values))
    }
  }

  optionalControllerTargets(definition: Definition): ReadonlySet<string> {
    return new Set(definitionFacts(definition).controllers.map(({ target }) => target))
  }

  releaseControllers(time = performance.now()) {
    for (const controller of this.#controllers.values()) {
      controller.release(time)
    }

    this.#controllers.clear()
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

    for (const [key, controller] of this.#controllers) {
      if (nextOwners.get(key) !== controller) {
        controller.release(time)
      }
    }

    this.#controllers = nextOwners

    return outputs
  }
}
