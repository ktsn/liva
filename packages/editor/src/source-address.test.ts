import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vite-plus/test'
import { compile } from '../../vite/src/compiler.ts'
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
    // Characterize the two existing JS spellings before changing frame formatting.
    if (input.offset === '-0' || input.offset === '1.0000000000000001e-7') {
      expect(path).not.toBe(expected)
      expect(path).toContain(`/frame/${Number(input.offset)}/`)
    } else {
      expect(path).toBe(expected)
    }

    const mapping = result.mappings?.[expected]

    expect.assert.isDefined(mapping)

    expect(mapping.kind).toBe(text === undefined ? 'block' : 'value')

    if (text !== undefined) {
      expect(bytes.subarray(mapping.range.start, mapping.range.end).toString().trim()).toBe(text)
    }
  })
})
