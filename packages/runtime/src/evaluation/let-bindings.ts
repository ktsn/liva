import { compiledLetProgram } from '../composition/compiled-layers.ts'
import { definitionTargetNames } from '../model/targets.ts'
import type {
  Definition,
  Expression,
  MotionParameter,
  LetBinding,
  CallExpression,
} from '../model/definition.ts'
import type { EvaluationBuiltins, FunctionArguments, RuntimeValue } from './reactive-value.ts'
import { isRecord } from '../model/validation.ts'
import { evaluate, evaluatedArguments, namedEntries } from './expression.ts'
import { attachEvaluationScope, type EvaluationMode, type VariableValues } from './scope.ts'

export function targetValues(definition: Definition): VariableValues {
  const names = definitionTargetNames(definition)

  return Object.fromEntries([...names].map((name) => [name, Object.freeze({ name })]))
}

export interface OrderedLetBinding {
  readonly definition: LetBinding
}

export interface LetBindingNode extends OrderedLetBinding {
  readonly callSites: ReadonlyMap<CallExpression, CallExpression>
}

/** Reads calls within one synchronous evaluation. Each binding and site ID identifies one expression. */
export interface CallEvaluation {
  invokeAt(call: CallExpression, args: FunctionArguments): RuntimeValue
}

/**
 * Owns motion-local dependencies and call-site identities. Construction rejects
 * cycles before evaluation creates call instances. Evaluation uses the supplied
 * operations only for that synchronous evaluation.
 */
export class LetBindingGraph {
  readonly #bindings: readonly LetBinding[]
  readonly #ordered: readonly (OrderedLetBinding & Partial<LetBindingNode>)[]
  readonly #builtins: EvaluationBuiltins
  readonly #mode: EvaluationMode
  #nodes?: readonly LetBindingNode[]

  constructor(
    letBindings: readonly LetBinding[],
    builtins: EvaluationBuiltins = {},
    mode: EvaluationMode = 'generated',
  ) {
    this.#bindings = letBindings
    this.#builtins = builtins
    this.#mode = mode
    this.#ordered = compiledLetProgram(letBindings) ?? this.nodes
  }

  /** Dependency-ordered bindings with call identities for candidate matching. */
  get nodes(): readonly LetBindingNode[] {
    return (this.#nodes ??= prepareLetBindingNodes(this.#bindings))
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
    const values = attachEvaluationScope({ ...variables }, this.#mode, this.#builtins)

    for (const node of this.#ordered) {
      // The graph resolves argument expressions, including nested calls; the store
      // decides whether to reuse a result, prepare an update, or create an instance.
      const invoke = operations
        ? (call: CallExpression, scope: VariableValues): RuntimeValue => {
            const args = evaluatedArguments(call, scope, invoke)

            // Serialized expressions have unique identities. Typed input can reuse
            // an expression, so its graph supplies the identity for this binding.
            return operations.invokeAt(node.callSites ? node.callSites.get(call)! : call, args)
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
  const seenCalls = new Set<CallExpression>()

  // Resolve forward references before their consumers. The visiting set detects
  // cycles before any call instances are created or borrowed.
  const visit = (name: string) => {
    const definition = pending.get(name)

    if (!definition) {
      return
    }

    if (visiting.has(name)) {
      throw new Error(`Cyclic let binding dependency: ${name}`)
    }

    visiting.add(name)

    const callSites = new Map<CallExpression, CallExpression>()

    visitDependencies(definition.initializer, visit, (call) => {
      // A manually assembled definition can reuse one object across bindings.
      callSites.set(call, seenCalls.has(call) ? { ...call } : call)
      seenCalls.add(call)
    })

    visiting.delete(name)
    pending.delete(name)
    nodes.push({ definition, callSites })
  }

  for (const binding of letBindings) {
    visit(binding.name)
  }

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
    case 'object':
    case 'call':
      if (expression.kind === 'call') {
        call(expression)
        visit(expression.function)
      }

      for (const entry of namedEntries(expression)) {
        walk(entry.value)
      }
  }
}

/**
 * Read each declared key once. Copy nested values before publication so later
 * mutations by the caller cannot change a committed or queued snapshot.
 */
function parameterValue(
  { name, type }: MotionParameter,
  inputs: Readonly<Record<string, unknown>>,
  path: string,
): RuntimeValue {
  // A reactive proxy can track a missing key through its has trap.
  if (!(name in inputs) || !Object.hasOwn(inputs, name)) {
    throw new Error(`Missing motion parameter: ${path}`)
  }

  const value = inputs[name]

  if (typeof type === 'object') {
    if (type.kind === 'objectType') {
      if (!isRecord(value)) {
        throw new Error(`Motion parameter ${path} requires object`)
      }

      return Object.fromEntries(
        type.properties.map((property) => [
          property.name,
          parameterValue(property, value, `${path}.${property.name}`),
        ]),
      )
    }

    if (typeof value !== 'string' || !type.values.includes(value)) {
      const expected = type.values.map((member) => JSON.stringify(member)).join(' | ')

      throw new Error(`Motion parameter ${path} requires ${expected}`)
    }

    return value
  }

  if (
    (type === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
    (type === 'boolean' && typeof value === 'boolean') ||
    (type === 'string' && typeof value === 'string')
  ) {
    return value
  }

  throw new Error(`Motion parameter ${path} requires ${type}`)
}

/** Copy and validate declared inputs over an existing variable snapshot.
 * Throws on missing, unknown or invalid parameters. Nested extras are ignored.
 */
export function parameterValues(
  parameters: readonly MotionParameter[],
  values: VariableValues,
  inputs: Readonly<Record<string, unknown>>,
): VariableValues {
  if (!isRecord(inputs)) {
    throw new Error('Motion inputs must be a parameter object')
  }

  const next = { ...values }

  for (const name of Object.keys(inputs)) {
    if (!parameters.some((parameter) => parameter.name === name)) {
      throw new Error(`Unknown motion parameter: ${name}`)
    }
  }

  for (const parameter of parameters) {
    Object.defineProperty(next, parameter.name, {
      value: parameterValue(parameter, inputs, parameter.name),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }

  return next
}
