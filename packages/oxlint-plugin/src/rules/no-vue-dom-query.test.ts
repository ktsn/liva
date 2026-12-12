import { RuleTester } from 'vite-plus/lint/plugins-dev'
import { describe, it } from 'vite-plus/test'
import { noVueDomQuery } from './no-vue-dom-query.ts'

RuleTester.describe = describe
RuleTester.it = it

const tester = new RuleTester()
const filename = 'component.vue'

tester.run('liva/no-vue-dom-query', noVueDomQuery, {
  valid: [
    { code: 'document.querySelector(selector)', filename: 'helper.ts' },
    ...[
      'button.value?.focus()',
      'event.target.matches("button")',
      'target[querySelector](selector)',
      'const methods = { querySelector: search }',
      'function check(document) { return document.evaluate(xpath) }',
      'function check(window) { return window.document.createExpression(xpath) }',
      'function check(XPathEvaluator) { return new XPathEvaluator() }',
    ].map((code) => ({ code, filename })),
  ],
  invalid: [
    'document.querySelector(selector)',
    'element?.["querySelectorAll"](".local")',
    'element[`getElementsByTagName`]("button")',
    'event.target.closest("button")',
    'const { querySelector } = document',
    'const { "querySelector": search } = document',
    '({ querySelector } = document)',
    'const { evaluate } = window.document',
    'document.createExpression(xpath)',
    'new globalThis.XPathEvaluator().evaluate(xpath, document)',
  ].map((code) => ({ code, filename, errors: [{ messageId: 'domQuery' }], output: null })),
})
