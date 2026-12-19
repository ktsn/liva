import { defineMetadata } from '../model/metadata.ts'
import type { LetBindingNode } from './let-bindings.ts'
import type {
  LetBinding,
  CallExpression,
  Definition,
  Expression,
  Timing,
} from '../model/definition.ts'
import type { EvaluationBuiltins, RuntimeValue } from './reactive-value.ts'

const scopeKey = /* @__PURE__ */ Symbol('evaluation scope')
const definitionMode = /* @__PURE__ */ Symbol('definition evaluation mode')

export type VariableValues = Readonly<Record<string, RuntimeValue>> & {
  readonly [scopeKey]?: EvaluationScope
}

export type InvokeCall = (call: CallExpression, values: VariableValues) => RuntimeValue

export type PrepareBindings = (bindings: readonly LetBinding[]) => {
  readonly nodes: readonly LetBindingNode[]
  readonly calls: readonly CallExpression[]
}

/** Interprets and validates standalone sources using the current motion's builtins. */
export interface StandaloneEvaluation {
  readonly prepare: PrepareBindings
  readonly createPrograms: () => PrepareBindings
  readonly evaluate: (
    expression: Expression,
    values: VariableValues,
    builtins: EvaluationBuiltins,
    invoke?: InvokeCall,
  ) => RuntimeValue
  readonly timing: (value: RuntimeValue) => Timing
  readonly easing: (value: RuntimeValue) => string
}

export type EvaluationMode = 'generated' | StandaloneEvaluation

interface EvaluationScope {
  readonly evaluation: StandaloneEvaluation
  readonly builtins: EvaluationBuiltins
}

/** Attaches standalone metadata to a fresh value record outside its authored name space. */
export function attachEvaluationScope(
  values: VariableValues,
  mode: EvaluationMode,
  builtins: EvaluationBuiltins,
): VariableValues {
  if (mode !== 'generated') {
    const scope: EvaluationScope = { evaluation: mode, builtins }
    defineMetadata(values, scopeKey, scope)
  }

  return values
}

/** Keeps caller-provided accessors lazy when selecting a standalone scope. */
export function copyWithEvaluationScope(
  values: VariableValues,
  mode: StandaloneEvaluation,
  builtins: EvaluationBuiltins,
): VariableValues {
  const descriptors = Object.getOwnPropertyDescriptors(values)
  Reflect.deleteProperty(descriptors, scopeKey)

  return attachEvaluationScope(Object.defineProperties({}, descriptors), mode, builtins)
}

export function evaluationScope(values: VariableValues) {
  return values[scopeKey]
}

/** Selects the mode of a newly loaded definition before the IR is frozen. */
export function setDefinitionEvaluation(definition: Definition, mode: EvaluationMode) {
  defineMetadata(definition, definitionMode, mode)
}

export function definitionEvaluation(
  definition: Definition & { readonly [definitionMode]?: EvaluationMode },
) {
  return definition[definitionMode]
}
