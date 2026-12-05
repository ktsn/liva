import { selectedLetProgram } from '../composition/compiled-layers.ts'
import { editorRuntime } from '../execution/editor-runtime.ts'
import { definitionTargetNames } from '../model/targets.ts'
import type {
  Definition,
  Expression,
  MotionParameter,
  LetBinding,
  CallExpression,
} from '../model/definition.ts'
import type { EvaluationBuiltins, FunctionArguments, RuntimeValue } from './reactive-value.ts'
import { evaluate, withBuiltins, type VariableValues } from './expression.ts'

export function targetValues(definition: Definition): VariableValues {
  const names = definitionTargetNames(definition)

  return Object.fromEntries([...names].map((name) => [name, Object.freeze({ name })]))
}

export type LetBindingNode = {
  readonly definition: LetBinding
  readonly callIds: ReadonlyMap<CallExpression, number>
}

/** Reads calls within one synchronous evaluation. Each binding and site ID identifies one expression. */
export interface CallEvaluation {
  invoke(binding: string, id: number, name: string, args: FunctionArguments): RuntimeValue
  invokeAt?(call: CallExpression, args: FunctionArguments): RuntimeValue
}

/**
 * Evaluates motion-local let bindings and validates their candidate environment.
 * Owns expression dependencies and call-site identities.
 *
 * Construction only analyzes dependencies and throws on cycles. Evaluation uses
 * operations supplied for that synchronous evaluation. The caller can compare
 * graphs to determine if they describe compatible call sites.
 */
export class LetBindingGraph {
  readonly #nodes: readonly (Pick<LetBindingNode, 'definition'> & Partial<LetBindingNode>)[]
  /** Sorted authored [target, property] receiving addresses by binding, including aliases and inactive states. */
  readonly addresses: ReadonlyMap<string, string>

  readonly #builtins: EvaluationBuiltins

  /**
   * The optional address resolver runs after dependency ordering and describes
   * controller call ownership, including attachments in inactive states.
   */
  constructor(
    letBindings: readonly LetBinding[],
    addresses?: (nodes: readonly LetBindingNode[]) => ReadonlyMap<string, string>,
    builtins: EvaluationBuiltins = {},
  ) {
    this.#builtins = builtins

    const prepared = editorRuntime ? prepareLetBindingNodes(letBindings) : undefined
    this.#nodes = prepared ?? selectedLetProgram(letBindings)

    // Resolve property references only after dependency sorting has rejected cycles.
    // Address changes must replace the call even when its authored arguments match.
    this.addresses = (prepared && addresses?.(prepared)) || new Map()
  }

  /** Names whose initializer and complete receiving-address set match a previous graph. */
  compatibleBindings(previous: LetBindingGraph): readonly string[] {
    if (!editorRuntime) return []

    return this.#nodes
      .filter((node) =>
        previous.#nodes.some(
          (candidate) =>
            candidate.definition.name === node.definition.name &&
            JSON.stringify(candidate.definition.initializer) ===
              JSON.stringify(node.definition.initializer) &&
            previous.addresses.get(node.definition.name) ===
              this.addresses.get(node.definition.name),
        ),
      )
      .map((node) => node.definition.name)
  }

  /**
   * Returns a new environment containing the inputs and evaluated let values.
   * afterEvaluate runs synchronously and must not publish candidate state; it may
   * reject values needed by presentation or other consumers by throwing.
   * The caller runs this method and afterEvaluate inside the same transaction
   * before accepting call results. Errors propagate to the caller.
   */
  evaluate(variables: VariableValues, operations: CallEvaluation): VariableValues
  evaluate<T>(
    variables: VariableValues,
    operations: CallEvaluation | undefined,
    afterEvaluate: (values: VariableValues) => T,
  ): T
  evaluate<T>(
    variables: VariableValues,
    operations: CallEvaluation | undefined,
    afterEvaluate?: (values: VariableValues) => T,
  ): T | VariableValues {
    // Keep candidate variables local so a later failure cannot publish a partial
    // environment. Dependency order makes each completed value available below.
    const values = withBuiltins({ ...variables }, this.#builtins)

    for (const node of this.#nodes) {
      // The graph resolves argument expressions, including nested calls; the store
      // decides whether to reuse a result, prepare an update, or create an instance.
      const invoke = operations
        ? (call: CallExpression, scope: VariableValues): RuntimeValue => {
            const args = Object.fromEntries(
              call.arguments.map((argument) => [
                argument.name,
                evaluate(argument.value, scope, invoke),
              ]),
            )
            // Generated expressions are stable, unique frozen call addresses.
            if (!editorRuntime) return operations.invokeAt!(call, args)

            const id = node.callIds!.get(call)!

            return operations.invoke(node.definition.name, id, call.function, args)
          }
        : undefined

      const value = evaluate(node.definition.initializer, values, invoke)
      Object.defineProperty(values, node.definition.name, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }

    // Presentation and other consumers must accept the complete environment before
    // returning control to the store, which then activates and commits call state.
    return afterEvaluate ? afterEvaluate(values) : values
  }
}

export function prepareLetBindingNodes(
  letBindings: readonly LetBinding[],
): readonly LetBindingNode[] {
  const nodes: LetBindingNode[] = []
  const pending = new Map(letBindings.map((binding) => [binding.name, binding]))
  const visiting = new Set<string>()

  // Resolve forward references before their consumers. The visiting set detects
  // cycles before any call instances are created or borrowed.
  const visit = (name: string) => {
    const definition = pending.get(name)
    if (!definition) return
    if (visiting.has(name)) throw new Error(`Cyclic let binding dependency: ${name}`)
    visiting.add(name)

    const callIds = new Map<CallExpression, number>()
    let nextCallId = 0
    visitDependencies(definition.initializer, visit, (call) => {
      callIds.set(call, nextCallId++)
    })

    visiting.delete(name)
    pending.delete(name)
    nodes.push({ definition, callIds })
  }

  for (const binding of letBindings) visit(binding.name)

  return nodes
}

function visitDependencies(
  expression: Expression,
  visit: (name: string) => void,
  call: (expression: CallExpression) => void,
): void {
  const walk = (child: Expression) => visitDependencies(child, visit, call)
  switch (expression.kind) {
    case 'reference':
      visit(expression.path[0])
      break
    case 'unary':
      walk(expression.operand)
      break
    case 'binary':
      walk(expression.left)
      walk(expression.right)
      break
    case 'call':
      call(expression)
      visit(expression.function)
      for (const argument of expression.arguments) walk(argument.value)
  }
}

function validateParameterValue(parameter: MotionParameter, value: unknown): void {
  const type = parameter.type

  if (typeof type === 'object') {
    if (typeof value !== 'string' || !type.values.includes(value)) {
      const expected = type.values.map((member) => JSON.stringify(member)).join(' | ')

      throw new Error(`Motion parameter ${parameter.name} requires ${expected}`)
    }

    return
  }

  if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Motion parameter ${parameter.name} requires ${type}`)
    }

    return
  }

  if (typeof value !== type) {
    throw new Error(`Motion parameter ${parameter.name} requires ${type}`)
  }
}

export function parameterValues(
  parameters: readonly MotionParameter[],
  values: VariableValues,
  inputs: Readonly<Record<string, unknown>>,
): VariableValues {
  if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs)) {
    throw new Error('Motion inputs must be a parameter object')
  }

  const next = { ...values }

  for (const name of Object.keys(inputs)) {
    if (!parameters.some((parameter) => parameter.name === name)) {
      throw new Error(`Unknown motion parameter: ${name}`)
    }
  }

  for (const parameter of parameters) {
    if (!Object.hasOwn(inputs, parameter.name)) {
      throw new Error(`Missing motion parameter: ${parameter.name}`)
    }

    const value = inputs[parameter.name]

    validateParameterValue(parameter, value)

    Object.defineProperty(next, parameter.name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }

  return next
}
