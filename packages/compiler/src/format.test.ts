import { expect, it } from 'vite-plus/test'
import { format } from './index.ts'
import { format as formatBody } from '../wasm/liva_wasm.js'

const compact = 'motion a{layer b{opacity:1}}'
const expanded = 'motion a {\n  layer b {\n    opacity: 1\n  }\n}'

it('formats standalone source idempotently and preserves its final newline', () => {
  expect(format(compact)).toEqual({ status: 'formatted', source: expanded })
  expect(format(expanded)).toEqual({ status: 'formatted', source: expanded })
  expect(format(compact + '\r\n')?.source).toBe(expanded.replaceAll('\n', '\r\n') + '\r\n')
})

it.each(['\n', '\r\n', '\r'])('replaces only the inline body using %j', (newline) => {
  const prefix = '<template>日本😀</template>' + newline + '<liva lang="liva"  >'
  const suffix = '</liva >' + newline + '<style>/* untouched */</style>'
  const expected = prefix + newline + expanded.replaceAll('\n', newline) + newline + suffix

  const result = format(prefix + compact + suffix, 'vue')

  expect(result).toEqual({ status: 'formatted', source: expected })
  expect(format(expected, 'vue')).toEqual(result)
})

it('distinguishes empty and unrelated components', () => {
  expect(format('<template/>', 'vue')).toBeNull()
  expect(format('<template/><liva> </liva>', 'vue')?.source).toBe('<template/><liva></liva>')
  expect(format('<template/><liva>' + compact + '</liva>', 'vue')?.source).toBe(
    '<template/><liva>\n' + expanded + '\n</liva>',
  )
})

it.each([
  ['motion a {layer b{opacity:1 /*c*/}}', 'comment'],
  ['motion a {layer b{opacity:1\n}}\r\n', 'Mixed line endings'],
  ['motion a {layer b{opacity:1 @tween()}}', 'Decorator'],
])('keeps unsupported source intact for %s', (body, reason) => {
  const source = '<template/><liva>' + body + '</liva>'
  expect(format(source, 'vue')).toEqual({
    status: 'unsupported',
    source,
    reason: expect.stringContaining(reason),
  })
})

it('returns parser diagnostics and verbatim input at the Wasm boundary', () => {
  const source = 'motion {'
  expect(JSON.parse(formatBody(source))).toMatchObject({
    source,
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'syntax.expected' })]),
  })
})

it.each([
  ['motion {', 'liv'],
  ['motion a {}', 'liv'],
  ['<template/><liva src="external.liv"/>', 'vue'],
  ['<template><div v-liva-target:x/></template><liva>' + compact + '</liva>', 'vue'],
] as const)('preserves invalid input %s', (source, kind) => {
  expect(format(source, kind)).toMatchObject({
    status: 'invalid',
    source,
    diagnostics: expect.arrayContaining([expect.objectContaining({ severity: 'error' })]),
  })
})
