import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vite-plus/test'
import {
  decodeBundle,
  definitionRecords,
  evaluateBuiltinReference,
  evaluateLocal,
  evaluatedArguments,
  evaluateReactive,
  evaluateScalar,
  finite,
  loadGeneratedBundle,
  registerLayerProgram,
  selectStatefulLayer,
  type Definition,
  type Expression,
} from '@liva/runtime'
import { standardFeatures } from '@liva/runtime/internal'
import { compile } from './compiler.ts'
import { expressionTable } from './generated-expressions.ts'
import { emitLayerProgram } from './layer-program.ts'
import { staticTiming } from './static-timing.ts'

describe('generated playback program', () => {
  it('omits a program when there are no definitions', () => {
    expect(emitLayerProgram([], new Map())).toBeUndefined()
  })

  it('registers stateless playback without importing a state selector', () => {
    const { definitions, diagnostics } = compile('motion fade { layer base { opacity: 1 } }', false)
    expect(diagnostics).toEqual([])

    const emitted = emitLayerProgram(definitions, staticTiming(definitions))!
    const bundle = loadGeneratedBundle(JSON.stringify({ schemaVersion: 3, definitions }))

    runInNewContext(emitted.register, { bundle, registerLayerProgram })

    expect(emitted.imports).not.toContain('selectStatefulLayer')
    expect(emitted.register).not.toContain('selectStatefulLayer')
  })

  it('registers frozen declaration, expression and let records after serialization', () => {
    const authored = `motion fade(enabled: boolean, duration: number) {
      let visible = !waiting
      let waiting = timeout(when: enabled, duration: 10)
      @tween(duration: duration, easing: linear)
      layer base {
        $layout: position
        opacity: 1
      }
      layer active {
        state off initial { opacity: 0 }
        state on { opacity: 1 }
        transition off -> on when visible
      }
    }`
    const { definitions, diagnostics } = compile(authored, false)
    expect(diagnostics).toEqual([])
    const folded = staticTiming(definitions)
    const emitted = emitLayerProgram(definitions, folded)!
    const json = JSON.stringify({ schemaVersion: 3, definitions })
    decodeBundle(json)
    const bundle = loadGeneratedBundle(json)
    const globals = Object.fromEntries(
      standardFeatures.map((feature) => [`${feature.id}Feature`, feature]),
    )
    runInNewContext(emitted.register, {
      ...globals,
      bundle,
      registerLayerProgram,
      evaluateLocal,
      evaluateBuiltinReference,
      evaluatedArguments,
      evaluateReactive,
      evaluateScalar,
      finite,
      selectStatefulLayer,
    })
    const records = definitionRecords(bundle.definitions)
    expect(records).toContain(bundle.definitions[0].layers[1].states![1])
    expect(emitted.register).toContain('selectStatefulLayer')
    expect(emitted.register).toContain('evaluateLocal')
    expect(emitted.register).toContain('evaluateReactive')
    expect(emitted.register).toContain('evaluateBuiltinReference')
    expect(emitted.register).toContain('tweenFeature.scope()')
    expect(Object.isFrozen(records.at(-1))).toBe(true)
  })

  it('omits evaluator bodies below folded timing expressions', () => {
    const { definitions, diagnostics } = compile(
      `motion fade {
      @tween(duration: 20 * 5, easing: linear)
      layer base { opacity: 1 }
    }`,
      false,
    )
    expect(diagnostics).toEqual([])
    const program = emitLayerProgram(definitions, staticTiming(definitions))!
    expect(program.register).toContain('"durationMs":100')
    expect(program.register).not.toMatch(
      /tweenFeature|Number\(evaluateScalar|evaluateBuiltinReference/,
    )
  })
  it('emits live operators without folding motion inputs', () => {
    const left = { kind: 'reference', path: ['input'] } as const
    const right = { kind: 'number', value: 2 } as const
    const binary = [
      '&&',
      '||',
      '==',
      '===',
      '!=',
      '!==',
      '<',
      '<=',
      '>',
      '>=',
      '+',
      '-',
      '*',
      '/',
      '%',
    ]
    const expressions: Expression[] = [
      ...binary.map((operator): Expression => ({ kind: 'binary', operator, left, right })),
      ...['+', '-'].map((operator): Expression => ({ kind: 'unary', operator, operand: left })),
    ]
    const definition: Definition = {
      name: 'operators',
      parameters: [{ name: 'input', type: 'number' }],
      letBindings: expressions.map((initializer, index) => ({
        name: `value${index}`,
        initializer,
      })),
      layers: [],
    }
    const program = expressionTable([definition], new Map())
    expect(program).toContain('finite(-evaluateScalar')
    expect(program).toContain('finite(+evaluateScalar')
    expect(program).toContain('!==evaluateScalar')
    expect(program).toContain('&&evaluateScalar')
    expect(program).toContain('%Number')
    expect(() =>
      expressionTable(
        [
          {
            ...definition,
            letBindings: [
              { name: 'unsupported', initializer: { kind: 'binary', operator: '**', left, right } },
            ],
          },
        ],
        new Map(),
      ),
    ).toThrow('Unsupported generated expression operator: **')
  })

  it('folds signed constant timing and retains timings that depend on local names', () => {
    const { definitions, diagnostics } = compile(
      `motion signed(input: number) {
      @tween(duration: -(-120))
      layer fixed { opacity: 1 }
      @tween(duration: input * 2)
      layer dynamic { scale: 1 }
      @tween(duration: 2 * input)
      layer dynamicRight { scale: 2 }
    }`,
      false,
    )
    expect(diagnostics).toEqual([])
    const folded = staticTiming(definitions)
    expect(folded.get(definitions[0].layers[0].timingExpression!)).toMatchObject({
      durationMs: 120,
    })
    expect(folded.has(definitions[0].layers[1].timingExpression!)).toBe(false)
    expect(folded.has(definitions[0].layers[2].timingExpression!)).toBe(false)
    const nonTiming: Definition = {
      name: 'nonTiming',
      layers: [{ name: 'base', timingExpression: { kind: 'number', value: 42 }, targets: [] }],
    }
    expect(staticTiming([nonTiming]).size).toBe(0)
  })
})
