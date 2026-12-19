import { assert, describe, expect, it } from 'vite-plus/test'
import { definitionJson, sizes } from './measure.ts'
import { difference, formatComment, validateResult } from './model.ts'

import type { Comparison } from './types.ts'
import { example, readField, replaceField } from './__test__/test-fixture.ts'

function stringFields(value: object, path: string[] = []): string[][] {
  return Object.entries(value).flatMap(([name, item]: [string, unknown]) => {
    const field = [...path, name]

    if (typeof item === 'string') {
      return [field]
    }

    return item && typeof item === 'object' ? stringFields(item, field) : []
  })
}

describe('measurement results', () => {
  it('comparison keeps increases, decreases, unchanged metrics and zero-base semantics', () => {
    for (const [base, head, bytes, percent] of [
      [100, 120, 20, 20],
      [100, 75, -25, -25],
      [100, 100, 0, 0],
      [0, 10, 10, null],
    ] as const) {
      expect(difference(base, head)).toStrictEqual({ bytes, percent })
    }
  })

  it('definition metrics use decoded UTF-8 JSON and compress the whole JS deterministically', () => {
    const json = JSON.stringify({ definitions: [{ label: 'é\u2028\\"' }] })
    const ast = {
      body: [
        {
          type: 'VariableDeclaration',
          declarations: [
            { id: { name: 'bundle' }, init: { arguments: [{ type: 'Literal', value: json }] } },
          ],
        },
      ],
    }
    const extracted = definitionJson(ast)
    const bytes = Buffer.from(`const data=${JSON.stringify(json)};`)
    const result = sizes(bytes, extracted)

    expect(result.definitions).toBe(Buffer.byteLength(json))
    expect(result.definitions).not.toBe(Buffer.byteLength(JSON.stringify(json)))
    expect(result.minified).toBe(bytes.length)
    expect(sizes(bytes, extracted)).toStrictEqual(result)
  })

  it('unsupported/missing loader fails instead of reporting zero definition bytes', () => {
    for (const ast of [
      { body: [] },
      { body: [{ type: 'VariableDeclaration', declarations: [] }] },
    ]) {
      expect(() => definitionJson(ast)).toThrow(/Unsupported production definition loader/)
    }
  })

  it('valid success and side failures retain SHAs and report failure in the same format', () => {
    const original = example()

    expect(validateResult(original)).toStrictEqual(original)

    const result: Comparison = {
      ...original,
      status: 'failure',
      base: { sha: original.base.sha, error: 'compiler error' },
    }

    validateResult(result)

    const comment = formatComment(result, {
      repository: 'ktsn/liva',
      run: original.context.run,
      attempt: 1,
      headSha: result.head.sha,
    })

    expect(comment).toMatch(/Measurement failed/)
    expect(comment).toMatch(/base `aaaaaaaa/)
    expect(comment).not.toContain('| Feature |')
  })

  it('result validation rejects unsafe numbers, metadata injection, unsupported settings and unknown fields', () => {
    const cases: [string[], unknown][] = [
      [['head', 'bytes', 'minified'], NaN],
      [['head', 'bytes', 'gzip'], -1],
      [['head', 'bytes', 'brotli'], 1.5],
      [['head', 'bytes', 'definitions'], 0],
      [['head', 'features', 'spring', 'bytes', 'gzip'], -1],
      [['head', 'features', 'presence', 'bundle'], 'invalid'],
      [['head', 'features'], {}],
      [['head', 'metadata', 'dependencies', 'vue'], '```<img>'],
      [['head', 'metadata', 'node'], '26.13.1'],
      [['specification', 'node'], '0.0.0'],
      [['specification', 'target'], 'esnext'],
      [
        ['specification', 'external'],
        ['vue', 'other'],
      ],
      [['context', 'run'], '100'],
      [['head', 'sha'], 'bad'],
      [['extra'], true],
      [['head', 'metadata', 'extra'], 'bad'],
      [['status'], 'failure'],
      [['head'], { sha: '1'.repeat(40), error: 'failure' }],
    ]

    for (const [path, invalid] of cases) {
      const result: unknown = example()

      replaceField(result, path, invalid)
      expect(() => validateResult(result)).toThrow(Error)
    }
  })

  it('accepts a comparison measured with the previous Node pin', () => {
    const node = '26.13.1'
    const current = example()
    const result = {
      ...current,
      specification: { ...current.specification, node },
      base: { ...current.base, metadata: { ...current.base.metadata, node } },
      head: { ...current.head, metadata: { ...current.head.metadata, node } },
    }

    expect(validateResult(result)).toStrictEqual(result)
  })

  it.each([
    ['rustc', '1.100.0'],
    ['wasmBindgen', '0.2.130\n'],
    ['packageManager', 'pnpm@12 21'],
    ['zlib', '1.3`'],
    ['brotli', ''],
    ['vite', '<img>'],
    ['rolldown', 'x'.repeat(201)],
    ['oxc', '0.157.0#'],
    ['lockfile', 'a'.repeat(63)],
    ['cargoLockfile', 'A'.repeat(64)],
    ['wasm', 'e'.repeat(65)],
  ])('rejects malformed %s metadata even when it is a string', (name, value) => {
    const result = example()

    replaceField(result, ['head', 'metadata', name], value)

    expect(() => validateResult(result)).toThrow(Error)
  })

  it('all artifact string fields reject coercible arrays and other JSON types', () => {
    for (const field of stringFields(example())) {
      for (const invalid of [null, true, 123, {}, 'array']) {
        const result: unknown = example()

        replaceField(result, field, invalid === 'array' ? [readField(result, field)] : invalid)
        expect(() => validateResult(result), `Accepted invalid type at ${field.join('.')}`).toThrow(
          Error,
        )
      }
    }
  })

  it('decoding preserves every validated dependency key and remains valid when decoded again', () => {
    const input = example()
    const dependencies: unknown = JSON.parse('{"__proto__":"1.0.0"}')

    replaceField(input, ['head', 'metadata', 'dependencies'], dependencies)

    const decoded = validateResult(input)

    assert('metadata' in decoded.head)
    expect(Object.keys(decoded.head.metadata.dependencies)).toStrictEqual(['__proto__'])
    expect(Object.getPrototypeOf(decoded.head.metadata.dependencies)).toBe(Object.prototype)
    expect(validateResult(decoded)).toStrictEqual(decoded)
  })

  it('comment lists all six features with base and PR sizes in KB, byte-based changes and provenance', () => {
    const result = example()

    result.base.bytes.minified = 142_669
    result.head.bytes.minified = 62_415
    result.base.bytes.gzip = 84
    result.head.bytes.gzip = 56

    const comment = formatComment(result, {
      repository: 'ktsn/liva',
      run: result.context.run,
      attempt: 1,
      headSha: result.head.sha,
    })

    const table = comment.split('\n').filter((line) => line.startsWith('|'))

    expect(table).toStrictEqual([
      '| Feature | Minified | gzip | brotli |',
      '| --- | ---: | ---: | ---: |',
      '| Core | 142.67 / 62.42 KB (-56.25%) | 0.08 / 0.06 KB (-33.33%) | 0.07 / 0.07 KB (+0.00%) |',
      ...['Spring', 'Controller', 'Layout', 'Presence', 'Full'].map(
        (name) =>
          `| ${name} | 0.10 / 0.10 KB (+0.00%) | 0.08 / 0.08 KB (+0.00%) | 0.07 / 0.07 KB (+0.00%) |`,
      ),
    ])
    expect(comment).toMatch(/actions\/runs\/10000000001\/attempts\/1/)
    expect(comment).toMatch(/<details>/)
    expect(comment).toMatch(new RegExp(result.base.sha))
    expect(comment).toMatch(new RegExp(result.head.sha))
  })
  it('formats a zero-reference comparison without an undefined percentage', () => {
    const result = example()
    result.base.bytes.minified = 0
    result.head.bytes.minified = 10
    const comment = formatComment(result, {
      repository: 'ktsn/liva',
      run: 1,
      attempt: 1,
      headSha: result.head.sha,
    })
    expect(comment).toContain('| Core | 0.00 / 0.01 KB (n/a) |')
  })

  it('reports Core from existing schema 1 artifacts', () => {
    const result = example()
    result.schema = 1
    delete result.base.features
    delete result.head.features

    const comment = formatComment(validateResult(result), {
      repository: 'ktsn/liva',
      run: 1,
      attempt: 1,
      headSha: result.head.sha,
    })

    expect(comment).toContain('| Core |')
    expect(comment).not.toContain('| Spring |')
  })
})
