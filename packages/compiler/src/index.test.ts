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
