import { RuleTester } from 'vite-plus/lint/plugins-dev'
import { describe, it } from 'vite-plus/test'
import { preferNativePrivate } from './prefer-native-private.ts'

RuleTester.describe = describe
RuleTester.it = it

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'ts' } } })

tester.run('liva/prefer-native-private', preferNativePrivate, {
  valid: [
    'class Example { #value = 0; #increment() { this.#value++ } }',
    'class Example { public value = 0; protected run() {} }',
    'class Example { private constructor(readonly id: string, protected value: number) {} }',
    'declare class Example { private value: number; private run(): void }',
    'class Example { declare private value: number }',
  ],
  invalid: [
    ...[
      'class Example { private readonly value = 0 }',
      'const Example = class { private static run() {} }',
      'class Example { private get value() { return 0 } }',
      'class Example { private set value(input: number) {} }',
      'class Example { private accessor value = 0 }',
    ].map((code) => ({ code, errors: [{ messageId: 'nativePrivate' }], output: null })),
    {
      code: 'class Example { private constructor(private readonly value = 0) {} }',
      errors: [{ messageId: 'parameterProperty' }],
      output: null,
    },
  ],
})
