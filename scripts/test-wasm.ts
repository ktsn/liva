import { resolveLayers } from '../packages/runtime/src/full-resolution.ts'
import { createEventValue } from '../packages/runtime/src/evaluation/events.ts'
import { isCssProperty } from '../packages/runtime/src/model/definition.ts'
import { EvaluationFixture } from '../packages/runtime/src/features/reactive/__test__/evaluation.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compile } from '../packages/vite/wasm/liva_wasm.js'
import type { Compilation } from '../packages/vite/src/compiler.ts'
import { decodeBundle } from '../packages/runtime/src/model/definition.ts'
import { parameterValues, targetValues } from '../packages/runtime/src/evaluation/let-bindings.ts'
import {
  renderProperty,
  type VariableValues,
} from '../packages/runtime/src/evaluation/expression.ts'

for (const name of [
  'layout-config',
  'constrained',
  'toggle',
  'self-target',
  'reactive-toggle',
  'card',
  'derived',
  'presence',
  'lifecycle',
  'interaction',
  'controller',
]) {
  const source = readFileSync(new URL(`../fixtures/${name}.liv`, import.meta.url), 'utf8')
  const expected = JSON.parse(
    readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'),
  )
  const result = JSON.parse(compile(source, false))
  assert.deepEqual(result, expected)
  const bundle = decodeBundle(JSON.stringify(result))
  assert.equal(Object.isFrozen(bundle.definitions[0].layers), true)
  assert.equal('mappings' in bundle, false)
}
assert.throws(() => decodeBundle('{"schemaVersion":1,"definitions":[]}'), /Unsupported/)

// A release competes with ordinary transitions in the same source order.
const release = createEventValue()
const pointer = { release }
const local = `state idle initial {
  let enabled = ready
  on pointer.release {
    let canMove = enabled
    transition -> moving when canMove
    event released
    event accepted when canMove
  }
}`
const shared = 'transition idle, moving -> resting when true'

for (const [declarations, expected] of [
  [[shared, local], 'moving'],
  [[local, shared], 'resting'],
] as const) {
  const source = `motion walk(ready: boolean) {
    let pointer = drag(target: self)
    layer step {
      ${declarations.join('\n')}
      state moving {}
      state resting {}
    }
  }`
  const definition = decodeBundle(compile(source, false)).definitions[0]

  const matched = resolveLayers(definition, { pointer, ready: true }, undefined, true, release)
  const blocked = resolveLayers(definition, { pointer, ready: false }, undefined, true, release)
  const ordinary = resolveLayers(definition, { pointer, ready: true })

  assert.equal(matched.states.get('step'), expected)
  assert.equal(blocked.states.get('step'), 'resting')
  assert.equal(ordinary.states.get('step'), 'resting')

  assert.deepEqual(matched.outgoing, ['released', 'accepted'])
  assert.deepEqual(blocked.outgoing, ['released'])
  assert.equal(ordinary.outgoing, undefined)
}

const constrained = decodeBundle(
  compile(readFileSync(new URL('../fixtures/constrained.liv', import.meta.url), 'utf8'), false),
).definitions[0]

assert(constrained.parameters && constrained.letBindings)

const constrainedParameters = constrained.parameters
const constrainedInputs = parameterValues(constrainedParameters, targetValues(constrained), {
  position: 'start',
  axis: 'x',
})
const constrainedGraph = new EvaluationFixture(constrained.letBindings, constrainedInputs)
const constrainedValues = constrainedGraph.evaluate(constrainedInputs)

assert.equal(constrainedValues.selected, 'start')
assert.equal(constrainedValues.fixedAxis, 'x')

for (const inputs of [
  { position: 'middle', axis: 'x' },
  { position: false, axis: 'x' },
  { position: 'end', axis: 'y' },
  { position: 'end' },
  { position: 'end', axis: 'x', other: true },
]) {
  assert.throws(
    () => parameterValues(constrainedParameters, constrainedValues, inputs),
    /parameter/,
  )
  assert.equal(constrainedValues.selected, 'start')
}

const malformedChoices = structuredClone(constrained)

assert(malformedChoices.parameters)

Object.assign(malformedChoices.parameters[0], { type: { kind: 'stringUnion', values: [] } })

assert.throws(
  () => decodeBundle(JSON.stringify({ schemaVersion: 3, definitions: [malformedChoices] })),
  /schema/,
)

constrainedGraph.dispose()

const unicode = '// 😀\r\nmotion a { @tween(duration: 1000) layer on {} }'
const development: Compilation = JSON.parse(compile(unicode, true))
assert.deepEqual(development.diagnostics, [])
assert(development.mappings)
const range = development.mappings['a/layer/on/timing'].range
assert.equal(
  Buffer.from(unicode).subarray(range.start, range.end).toString(),
  'tween(duration: 1000)',
)

const shadowed = decodeBundle(
  compile(
    `motion shadowed(easeOut: number) {
  let result = tween + easeOut
  let tween = 2
  let linear = 3
  layer base { z-index: \${result}; order: \${linear} }
}`,
    false,
  ),
).definitions[0]
assert(shadowed.parameters && shadowed.letBindings)
const shadowInputs = parameterValues(shadowed.parameters, targetValues(shadowed), { easeOut: 4 })

const shadowValues = new EvaluationFixture(shadowed.letBindings, shadowInputs).evaluate(
  shadowInputs,
)

assert.deepEqual(
  shadowed.layers[0].targets[0].properties
    .filter(isCssProperty)
    .map((property) => renderProperty(property, shadowValues).value),
  ['6', '3'],
)

const componentDefinition = decodeBundle(
  compile(
    `motion mapped(axis: "x" | "y", input: number) {
  let selected = axis
  let movement = link(input: input, component: (selected))
  layer base { translate := movement }
}`,
    false,
  ),
).definitions[0]
const componentBindings = componentDefinition?.letBindings
assert(componentBindings)

function controllerValue(values: VariableValues) {
  const movement = values.movement
  assert(typeof movement === 'object')

  return movement.value
}

// Direct graph callers bypass host descriptors; invalid components still fail at runtime.
assert.throws(
  () => new EvaluationFixture(componentBindings, { axis: 'z', input: 10 }),
  /link component must be x or y/,
)

for (const sample of [
  { axis: 'x', other: 'y', initial: { x: 10, y: 0, z: 0 }, updated: { x: 20, y: 0, z: 0 } },
  { axis: 'y', other: 'x', initial: { x: 0, y: 10, z: 0 }, updated: { x: 0, y: 20, z: 0 } },
]) {
  const inputs = { axis: sample.axis, input: 10 }
  const graph = new EvaluationFixture(componentBindings, inputs)

  try {
    assert.deepEqual(controllerValue(graph.evaluate(inputs)), sample.initial)

    for (const rejected of [
      { axis: sample.other, message: /link component and input shape are fixed/ },
      { axis: 'z', message: /link component must be x or y/ },
    ]) {
      assert.throws(() => graph.evaluate({ axis: rejected.axis, input: 20 }), rejected.message)

      assert.deepEqual(controllerValue(graph.evaluate(inputs)), sample.initial)
    }

    assert.deepEqual(controllerValue(graph.evaluate({ ...inputs, input: 20 })), sample.updated)
  } finally {
    graph.dispose()
  }
}

const rejectedRoot: Compilation = JSON.parse(
  compile(
    'motion rejected { let self = 1; let ui = interaction(target: self); layer base {} }',
    true,
  ),
)

assert.deepEqual(rejectedRoot.definitions, [])
assert(
  rejectedRoot.diagnostics.some(
    (diagnostic) => diagnostic.message === 'self is a reserved built-in target',
  ),
)

console.log(
  'Node WASM goldens, immutable TS view, schema rejection, UTF-8 mappings, lexical shadowing, and runtime component validation passed',
)
