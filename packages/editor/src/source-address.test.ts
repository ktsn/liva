import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vite-plus/test'
import { compile } from '@liva-ui/compiler/internal'
import * as address from './source-address.ts'

type Input = (
  | { phase: 'enter' | 'leave' }
  | { layer: string; state?: string; transition?: number }
) & {
  target?: string
  property?: string
  offset?: string
  field?: Parameters<typeof address.field>[1]
}

const fixtures: {
  source: string
  motion: string
  cases: { input: Input; expected: string; text?: string }[]
}[] = JSON.parse(
  readFileSync(new URL('../../../fixtures/source-addresses.json', import.meta.url), 'utf8'),
)

function pathFor(motion: string, input: Input) {
  let path: string

  if ('phase' in input) {
    path = address.lifecycle(motion, input.phase)
  } else {
    path = address.layer(motion, input.layer)

    if (input.state) {
      path = address.state(path, input.state)
    }

    if (input.transition !== undefined) {
      path = address.transition(path, input.transition)
    }
  }

  if (input.target) {
    path = address.target(path, input.target)
  }

  if (input.property) {
    path = address.property(path, input.property)
  }

  if (input.offset !== undefined) {
    path = address.frame(path, Number(input.offset))
  }

  return input.field ? address.field(path, input.field) : path
}

describe.each(fixtures)('$motion source addresses', ({ motion, source, cases }) => {
  const result = compile(source, true)
  const bytes = Buffer.from(source)

  it.each(cases)('$expected', ({ input, expected, text }) => {
    const path = pathFor(motion, input)

    expect(result.diagnostics).toEqual([])
    expect(path).toBe(expected)

    const mapping = result.mappings?.[path]

    assert(mapping)

    expect(mapping.kind).toBe(text === undefined ? 'block' : 'value')

    const mappedText =
      mapping.kind === 'value'
        ? bytes.subarray(mapping.range.start, mapping.range.end).toString().trim()
        : undefined

    expect(mappedText).toBe(text)
  })
})

it('matches the compiler when two shortest decimal spellings are equally close', () => {
  const source = 'motion a { layer b { scale ~> { 0.0007867813110351562%: 1; 100%: 2 } } }'
  const result = compile(source, true)
  const path = address.frame(
    'a/layer/b/target/self/property/scale',
    Number('0.000007867813110351562'),
  )

  expect(path).toContain('/frame/0.000007867813110351563')
  expect(result.mappings?.[path]).toBeDefined()
})

it('keeps a round-tripping digit at a power-of-two boundary', () => {
  expect(address.frame('track', 2 ** -44)).toBe('track/frame/0.00000000000005684341886080802')
})
