import assert from 'node:assert/strict'
import { defineRule } from 'vite-plus/lint/plugins'
import { RuleTester } from 'vite-plus/lint/plugins-dev'
import { describe, it } from 'vite-plus/test'
import { noVueDomMutation } from './no-vue-dom-mutation.ts'

RuleTester.describe = describe
RuleTester.it = it

const tester = new RuleTester()
const filename = 'Component.vue.ts'

// RuleTester uses the filename to select its parser. Oxlint parses Vue script
// blocks as TypeScript but gives the rule the original component filename.
const rule = defineRule({
  ...noVueDomMutation,
  create(context) {
    const component = context.filename.endsWith('.vue.ts')
    assert(noVueDomMutation.create)

    return noVueDomMutation.create(
      component
        ? Object.create(context, { filename: { value: context.filename.slice(0, -3) } })
        : context,
    )
  },
})

tester.run('liva/no-vue-dom-mutation', rule, {
  valid: [
    { code: 'document.body.style.color = "red"', filename: 'helper.ts' },
    ...[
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
    ].map((code) => ({ code, filename })),
  ],
  invalid: [
    'function paint(el: HTMLElement) { el.style.color = "red" }',
    'const graph = useTemplateRef<HTMLElement>("graph"); graph.value!.style[key] = value',
    'const graph = useTemplateRef<HTMLElement>("graph"); const el = graph.value!; el.style = css',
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
  ].map((code) => ({ code, filename, errors: [{ messageId: 'mutation' }], output: null })),
})
