import type { selectStatefulLayer } from './layers.ts'
import {
  registerExpression,
  registerStaticValue,
  type ExpressionEvaluator,
} from '../evaluation/expression.ts'
import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import { retainDefinitionFacts, type DefinitionFacts } from '../model/targets.ts'
import type { LetBindingNode } from '../evaluation/let-bindings.ts'
import type {
  Declaration,
  Definition,
  DefinitionBundle,
  Expression,
  Layer,
  LetBinding,
  State,
} from '../model/definition.ts'
import type { TimingDeclaration } from './layer-cascade.ts'

export type DeclarationRow = readonly [declaration: number, timing: number, order?: number]
export type TargetRows = readonly [target: string, rows: readonly DeclarationRow[]]
export type LayerTable = readonly [
  selector: number,
  normal: readonly TargetRows[],
  fallback: readonly TargetRows[] | null,
  layout: readonly TargetRows[],
]
type PreparedRow = readonly [
  declaration: Declaration,
  timing: TimingDeclaration | undefined,
  order?: number,
]
type PreparedTarget = readonly [target: string, rows: readonly PreparedRow[]]
type PreparedLayer = {
  readonly normal: readonly PreparedTarget[]
  readonly fallback: readonly PreparedTarget[]
  readonly layout: readonly PreparedTarget[]
}

const statePrograms = new WeakMap<Definition, typeof selectStatefulLayer>()

export function compiledStateSelector(definition: Definition) {
  return statePrograms.get(definition)
}

const layerPrograms = new WeakMap<Layer | State, PreparedLayer>()
const letPrograms = new WeakMap<
  readonly LetBinding[],
  readonly Pick<LetBindingNode, 'definition'>[]
>()

export type LetTable = readonly [definition: number, bindings: readonly number[]]

export type DefinitionTable = readonly [
  definition: number,
  names: readonly string[],
  required: readonly string[],
  projected: readonly string[],
  controllers: readonly (readonly [target: string, declaration: number])[],
]

/** Table addresses count frozen IR records in their serialized depth-first order. */
export function definitionRecords(root: unknown): object[] {
  const records: object[] = []

  function visit(value: unknown) {
    if (value === null || typeof value !== 'object') return
    if (!Array.isArray(value)) records.push(value)
    for (const child of Object.values(value)) visit(child)
  }

  visit(root)

  return records
}

export function registerLayerProgram(
  bundle: DefinitionBundle,
  program: readonly LayerTable[],
  bindings: readonly LetTable[],
  definitions: readonly DefinitionTable[],
  constants: readonly (readonly [number, RuntimeValue])[] = [],
  expressions: readonly (readonly [ExpressionEvaluator, readonly number[]])[] = [],
  selectState?: typeof selectStatefulLayer,
) {
  const records = definitionRecords(bundle.definitions)
  if (selectState)
    for (const definition of bundle.definitions) statePrograms.set(definition, selectState)
  for (const [operation, sites] of expressions)
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index selects a known column type from the validated, immutable definition records.
    for (const site of sites) registerExpression(records[site] as Expression, operation)
  for (const [index, value] of constants)
    registerStaticValue(
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index selects a known column type from the validated, immutable definition records.
      records[index] as Expression,
      typeof value === 'object' ? Object.freeze(value) : value,
    )
  for (const [id, names, required, projected, controllers] of definitions)
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index selects a known column type from the validated, immutable definition records.
    retainDefinitionFacts(records[id] as Definition, {
      names,
      required,
      projected,
      controllers: controllers.map(([target, declaration]) => ({
        target,
        // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index selects a known column type from the validated, immutable definition records.
        property: records[declaration] as DefinitionFacts['controllers'][number]['property'],
      })),
    })

  const targets = (groups: readonly TargetRows[]): readonly PreparedTarget[] =>
    groups.map(([name, rows]) => [
      name,
      rows.map(([declaration, timing, order]) => [
        // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index selects a known column type from the validated, immutable definition records.
        records[declaration] as Declaration,
        records[timing] as TimingDeclaration | undefined,
        order,
      ]),
    ])
  for (const [selector, normal, fallback, layout] of program) {
    const prepared = targets(normal)
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index selects a known column type from the validated, immutable definition records.
    layerPrograms.set(records[selector] as Layer | State, {
      normal: prepared,
      fallback: fallback ? targets(fallback) : prepared,
      layout: targets(layout),
    })
  }
  for (const [definition, rows] of bindings) {
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index selects a known column type from the validated, immutable definition records.
    const { letBindings } = records[definition] as Definition
    letPrograms.set(
      letBindings!,
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index selects a known column type from the validated, immutable definition records.
      rows.map((binding) => ({ definition: records[binding] as LetBinding })),
    )
  }
}

export function selectedLayerProgram(layer: Layer, state?: State) {
  const program = layerPrograms.get(state ?? layer)
  if (!program) throw new Error('Missing compiled Liva layer program')
  return program
}

export function selectedLetProgram(bindings: readonly LetBinding[]) {
  if (bindings.length === 0) return []
  const program = letPrograms.get(bindings)
  if (!program) throw new Error('Missing compiled Liva let program')
  return program
}
