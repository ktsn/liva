import type { ExpressionEvaluator } from '../evaluation/expression.ts'
import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import type { DefinitionFacts } from '../model/targets.ts'
import type { OrderedLetBinding } from '../evaluation/let-bindings.ts'
import type {
  CallExpression,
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

// The bundle's IR nodes carry their playback data outside the serialized shape.
const layerProgram = /* @__PURE__ */ Symbol('layer program')
const letProgram = /* @__PURE__ */ Symbol('let program')
const definitionFacts = /* @__PURE__ */ Symbol('definition facts')
const expressionProgram = /* @__PURE__ */ Symbol('expression program')
const expressionKinds = /* @__PURE__ */ new Set<unknown>([
  'number',
  'string',
  'boolean',
  'reference',
  'call',
  'object',
  'unary',
  'binary',
])

export interface PreparedLetProgram {
  readonly nodes: readonly OrderedLetBinding[]
  readonly calls: readonly CallExpression[]
}

type ExpressionProgram = ExpressionEvaluator | RuntimeValue

/** Record addresses for a lexical owner, its dependency order and any calls
 * to retire together when the scope ends. */
export type LetTable = readonly [
  scope: number,
  bindings: readonly number[],
  calls?: readonly number[],
]

export type DefinitionTable = readonly [
  definition: number,
  names: readonly string[],
  required: readonly string[],
  projected: readonly string[],
  controllers: readonly (readonly [target: string, declaration: number])[],
]

export type PlaybackTables = readonly [
  layers: readonly LayerTable[],
  bindings: readonly LetTable[],
  facts: readonly DefinitionTable[],
  constants?: readonly (readonly [record: number, value: RuntimeValue])[],
  expressions?: readonly (readonly [evaluate: ExpressionEvaluator, records: readonly number[]])[],
]

/** Table addresses count IR records in their serialized depth-first order. */
export function definitionRecords(root: unknown): object[] {
  const records: object[] = []

  function visit(value: unknown) {
    if (value === null || typeof value !== 'object') {
      return
    }

    if (!Array.isArray(value)) {
      records.push(value)
    }

    for (const child of Object.values(value)) {
      visit(child)
    }
  }

  visit(root)

  return records
}

/**
 * Attaches the emitted tables to a freshly parsed, unfrozen bundle. Row addresses
 * refer to its depth-first IR records. The loader only publishes a complete bundle.
 */
export function attachPlaybackTables(
  bundle: DefinitionBundle,
  ...[program, bindings, definitions, constants = [], expressions = []]: PlaybackTables
) {
  const records = definitionRecords(bundle.definitions)

  function recordAt(index: number): object {
    const record = records[index]

    if (!record) {
      throw new Error(`Invalid compiled Liva record address: ${index}`)
    }

    return record
  }

  for (const [operation, sites] of expressions) {
    for (const site of sites) {
      Object.defineProperty(recordAt(site), expressionProgram, { value: operation })
    }
  }

  for (const [index, value] of constants) {
    Object.defineProperty(recordAt(index), expressionProgram, {
      value: typeof value === 'object' ? Object.freeze(value) : value,
    })
  }

  for (const [id, names, required, projected, controllers] of definitions) {
    const value: DefinitionFacts = {
      names,
      required,
      projected,
      controllers: controllers.map(([target, declaration]) => ({
        target,
        // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index addresses a controller declaration in the validated IR.
        property: recordAt(declaration) as DefinitionFacts['controllers'][number]['property'],
      })),
    }

    Object.defineProperty(recordAt(id), definitionFacts, { value })
  }

  const targets = (groups: readonly TargetRows[]): readonly PreparedTarget[] =>
    groups.map(([name, rows]) => [
      name,
      rows.map(([declaration, timing, order]) => [
        // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index selects a known column type from the validated, immutable definition records.
        recordAt(declaration) as Declaration,
        timing === -1 ? undefined : recordAt(timing),
        order,
      ]),
    ])
  for (const [selector, normal, fallback, layout] of program) {
    const prepared = targets(normal)
    const value: PreparedLayer = {
      normal: prepared,
      fallback: fallback ? targets(fallback) : prepared,
      layout: targets(layout),
    }

    Object.defineProperty(recordAt(selector), layerProgram, { value })
  }

  for (const [scope, rows, calls = []] of bindings) {
    const letBindings = scopeBindings(recordAt(scope))

    if (!letBindings) {
      throw new Error('Invalid compiled Liva let program')
    }

    const nodes = rows.map((binding) => ({
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted index addresses a let binding in the validated IR.
      definition: recordAt(binding) as LetBinding,
    }))

    const value: PreparedLetProgram = {
      nodes,
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The emitted indices address initializer calls in this scope.
      calls: calls.map(recordAt) as CallExpression[],
    }

    Object.defineProperty(letBindings, letProgram, { value })
  }
}

export function selectedLayerProgram(layer: Layer, state?: State) {
  const selector: (Layer | State) & { readonly [layerProgram]?: PreparedLayer } = state ?? layer
  const program = selector[layerProgram]

  if (!program) {
    throw new Error('Missing compiled Liva layer program')
  }

  return program
}

export function compiledLetProgram(
  bindings: readonly LetBinding[] & { readonly [letProgram]?: PreparedLetProgram },
) {
  return bindings[letProgram]
}

export function compiledDefinitionFacts(
  definition: Definition & { readonly [definitionFacts]?: DefinitionFacts },
) {
  return definition[definitionFacts]
}

export function compiledExpression(
  expression: Expression & { readonly [expressionProgram]?: ExpressionProgram },
) {
  return expression[expressionProgram]
}

/** Identifies expression nodes while walking a validated IR tree. */
export function isExpressionRecord(record: object): record is Expression {
  return 'kind' in record && expressionKinds.has(record.kind)
}

export function scopeBindings(owner: object) {
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- Only lexical owners have these fields in validated IR.
  return (owner as { readonly letBindings?: readonly LetBinding[] }).letBindings
}

function checkExpressions(value: unknown) {
  if (value === null || typeof value !== 'object') {
    return
  }

  const bindings = scopeBindings(value)
  if (bindings?.length && compiledLetProgram(bindings)?.nodes.length !== bindings.length) {
    throw new Error('Missing compiled Liva let program')
  }

  if (isExpressionRecord(value)) {
    const program = compiledExpression(value)

    if (program === undefined) {
      throw new Error('Missing generated Liva expression')
    }

    // Descendants of a folded expression retain record addresses but are never evaluated.
    if (typeof program !== 'function') {
      return
    }
  }

  for (const child of Object.values(value)) {
    checkExpressions(child)
  }
}

/** Rejects missing rows before any generated definition can reach playback. */
export function validatePlaybackTables(bundle: DefinitionBundle) {
  for (const definition of bundle.definitions) {
    if (!compiledDefinitionFacts(definition)) {
      throw new Error('Missing compiled Liva definition facts')
    }

    for (const layer of definition.layers) {
      for (const state of layer.states?.length ? layer.states : [undefined]) {
        selectedLayerProgram(layer, state)
      }
    }

    checkExpressions(definition)
  }
}
