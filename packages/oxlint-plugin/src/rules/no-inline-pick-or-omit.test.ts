import { describe, it } from 'vite-plus/test'
import { RuleTester } from 'vite-plus/lint/plugins-dev'
import { noInlinePickOrOmit } from './no-inline-pick-or-omit.ts'

RuleTester.describe = describe
RuleTester.it = it

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'ts' } } })

for (const utility of ['Pick', 'Omit']) {
  tester.run(`liva/no-inline-pick-or-omit (${utility})`, noInlinePickOrOmit, {
    valid: [
      `export type Input = ${utility}<Source, 'id'>`,
      `type Input = (${utility}<Source, 'id'>)`,
      `type Input = ${utility}<Source, 'id'>; type Result = Input[]`,
      `type ${utility}<T, K> = T; type Result = ${utility}<Source, 'id'>[]`,
      `type ${utility}<T, K> = T

      function load(${utility}: number): ${utility}<Source, 'id'>[] {
        return []
      }`,
      `type Result<${utility}> = ${utility}[]`,
      `import type { ${utility} } from './types'; type Result = ${utility}<Source, 'id'>[]`,
      `type Result = Utility.${utility}<Source, 'id'>[]`,
      `import type * as globalThis from './types'; type Result = globalThis.${utility}<Source, 'id'>[]`,
    ],
    invalid: [
      `declare function save(input: ${utility}<Source, 'id'>): void`,
      `declare function load(): ${utility}<Source, 'id'>`,
      `type Result = ${utility}<Source, 'id'> & { active: boolean }`,
      `type Result = ${utility}<Source, 'id'>[]`,
      `type Result = Promise<${utility}<Source, 'id'>>`,
      `interface Input extends ${utility}<Source, 'id'> {}`,
      `class Input implements ${utility}<Source, 'id'> {}`,
      `type Result<T = ${utility}<Source, 'id'>> = T`,
      `const ${utility} = 0; type Result = ${utility}<Source, 'id'>[]`,
      `function load(${utility}: number): ${utility}<Source, 'id'>[] {
        return []
      }`,
      `type Result = globalThis.${utility}<Source, 'id'>[]`,
      `interface Input extends globalThis.${utility}<Source, 'id'> {}`,
    ].map((code) => ({
      code,
      errors: [{ messageId: 'nameType', data: { utility } }],
      output: null,
    })),
  })
}
