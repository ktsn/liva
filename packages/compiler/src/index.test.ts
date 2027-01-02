import { expect, it } from 'vite-plus/test'
import { check, compile } from './index.ts'

it('returns standalone diagnostics without development mappings', () => {
  const source = 'motion a {}'
  expect(compile(source).mappings).toBeUndefined()
  expect(check(source)).toMatchObject([{ code: 'semantic.layers', range: { start: 0, end: 8 } }])
})

it('reports primary and related diagnostics in the original UTF-8 component', () => {
  const source = '<template>日本😀</template>\r\n<liva>motion a {} motion a {}</liva>'
  const diagnostics = check(source, 'vue')
  const duplicate = diagnostics?.find((item) => item.code === 'semantic.duplicate')
  const bytes = Buffer.from(source)

  expect(duplicate?.range.start).toBe(bytes.lastIndexOf('a {}'))
  expect(duplicate?.related?.[0].start).toBe(bytes.indexOf('a {}'))
})

it('skips unrelated components and accepts empty paired bodies', () => {
  expect(check('<template><div></template>', 'vue')).toBeNull()
  expect(check('<template/><liva></liva>', 'vue')).toEqual([])
})

it('refuses ambiguous ranges even when only one parser sees a block', () => {
  for (const source of [
    '<script>//</script x><!-- </script><liva>body</liva> -->',
    '<script>1</script x><liva>body</liva></script>',
    '<template/><liva>body</liva x><docs>example </liva></docs>',
  ]) {
    expect(check(source, 'vue')).toMatchObject([{ code: 'sfc.boundary', severity: 'error' }])
  }
})

it('reports lifecycle ownership at the original Vue element and accepts its keyed form', () => {
  const source =
    '<template>日本😀\r\n<button v-for="x in xs" v-liva:fade /></template>' +
    '<liva>motion fade { layer base { opacity: 1 } leave { @tween(); opacity: 0 } }</liva>'
  const start = Buffer.from(source).indexOf('<button')

  expect(check(source, 'vue')).toMatchObject([
    {
      code: 'vue.presence',
      message: expect.stringContaining('explicit :key'),
      range: { start, end: start },
    },
  ])

  expect(check(source.replace('<button', '<button :key="x"'), 'vue')).toEqual([])
})

it('validates ownership of named targets without a lifecycle', () => {
  const source =
    '<template><span v-liva-target:orphan /></template><liva>motion a {layer b {opacity:1}}</liva>'
  expect(check(source, 'vue')).toMatchObject([
    { code: 'vue.presence', message: expect.stringContaining('Motion root') },
  ])
})

it.each(['v-else', 'v-else-if="ready"'])('rejects a repeated %s lifecycle branch', (branch) => {
  const source =
    `<template><i v-if="ok"/><button ${branch} v-for="x in xs" :key="x" v-liva:fade /></template>` +
    '<liva>motion fade { layer base { opacity: 1 } leave { @tween(); opacity: 0 } }</liva>'

  expect(check(source, 'vue')).toMatchObject([
    { code: 'vue.presence', message: expect.stringContaining('Separate combined') },
  ])
})
