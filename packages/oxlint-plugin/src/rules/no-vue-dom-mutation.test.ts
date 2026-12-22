import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vite-plus/test'

it('reports DOM writes in both Vue script blocks only', () => {
  // RuleTester treats .vue as JavaScript and cannot exercise SFC extraction.
  using dir = mkdtempDisposableSync(join(tmpdir(), 'liva-lint-'))
  const component = join(dir.path, 'Component.vue')
  const helper = join(dir.path, 'helper.ts')
  const writes = [
    'graph.value!.style[key] = value',
    'const el = graph.value!; el.style = css',
    'document.body["style"].setProperty(name, value)',
    'document.body.style?.removeProperty(name)',
    'const style = document.body.style; style.color = color',
    'Object.assign(document.body.style, { color })',
    'document.body.parentElement!.style.color = color',
    '(event.target as HTMLElement).classList.value = classes',
    'document.body.classList = classes',
    ...['add', 'remove', 'replace', 'toggle'].map(
      (method) => 'document.body.classList.' + method + '(name)',
    ),
    'delete document.body.dataset.id',
    'document.body.dataset.count++',
    'document.body.setAttribute("STYLE", value)',
    'document.body?.removeAttribute(`class`)',
    'document.body.toggleAttribute("data-active")',
    'const button = ref<HTMLButtonElement | null>(null); button.value!.className += name',
  ]
  const allowed = [
    'document.body.style.getPropertyValue(name)',
    'document.body.classList.contains(name)',
    'document.body.dataset.key',
    'document.body.setAttribute("aria-label", label)',
    'document.body.removeAttribute(name)',
    'document.body.getBoundingClientRect()',
    'document.body.focus()',
    'document.body.scrollTo(0, 0)',
    'const model = { target: { style: {} } }; model.target.style.color = color',
    'function update(item: Row) { item.className = name; delete item.dataset.id }',
    'const state = ref({ style: {} }); state.value.style.color = color',
  ]
  const header = [
    '<script lang="ts">',
    'function paint(el: HTMLElement) { el.style.color = "red" }',
    '</script>',
    '<script setup lang="ts">',
    'import { ref, useTemplateRef } from "vue"',
    'const graph = useTemplateRef<HTMLElement>("graph")',
  ]
  writeFileSync(
    component,
    [
      ...header,
      ...[...writes, ...allowed].map((line) => line + ';'),
      '</script>',
      '<template><button ref="graph" @click="graph.style.color = color" /></template>',
    ].join('\n'),
  )
  writeFileSync(helper, 'document.body.style.color = "red"')

  const result = spawnSync('vp', ['lint', '--format', 'json', component, helper], {
    encoding: 'utf8',
  })
  if (result.error) {
    throw result.error
  }
  expect(result.status).toBe(1)

  const { diagnostics } = JSON.parse(result.stdout)
  const lines = diagnostics
    .filter((d: { code: string }) => d.code === 'liva(no-vue-dom-mutation)')
    .map((d: { labels: { span: { line: number } }[] }) => d.labels[0].span.line)
  expect(lines).toEqual([2, ...writes.map((_, i) => header.length + i + 1)])
})
