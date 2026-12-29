import { defineConfig } from '@vizejs/vite-plugin/vite-plus'
import { defineConfig as defineViteConfig } from 'vite-plus'
import { playwright } from 'vite-plus/test/browser-playwright'
import { sourceAliases } from './scripts/source-aliases.ts'

const config = defineViteConfig({
  // Source tests assemble the preview plugin directly, without the Vite integration.
  define: { 'import.meta.env.LIVA_PREVIEW': true },
  optimizeDeps: {
    entries: ['tests/browser/index.html'],
    include: ['vite-plus/test/browser'],
  },

  run: {
    tasks: {
      lint: {
        command: 'stylelint --ignore-path .gitignore "**/*.{css,vue}" && vize-vp-task lint',
        cache: false,
      },
    },
  },

  lint: {
    jsPlugins: ['@liva-ui/oxlint-plugin'],

    overrides: [
      {
        files: [
          'tests/browser/**/*.ts',
          'scripts/test-production*.ts',
          'fixtures/consumer/check.ts',
          '**/*.test.ts',
          '**/{__test__,__tests__}/**/*.ts',
        ],
        rules: { 'liva/require-role-name': 'error', 'liva/no-css-class-in-ui-tests': 'error' },
      },
      {
        files: ['packages/runtime/src/**/*.ts'],
        excludeFiles: [
          '**/*.{test,spec}.ts',
          '**/{__test__,__tests__,fixture,fixtures,__fixtures__,generated,__generated__}/**',
          '**/*.{d,generated}.ts',
        ],
        rules: { 'liva/no-module-mutable-state': 'error' },
      },
    ],

    plugins: [
      'oxc',
      'eslint',
      'typescript',
      'unicorn',
      'import',
      'jsdoc',
      'promise',
      'vitest',
      'vue',
    ],

    categories: {
      correctness: 'error',
      suspicious: 'error',
    },

    rules: {
      'eslint/curly': 'error',
      'eslint/no-underscore-dangle': ['error', { allow: ['__LIVA_EDITOR__'] }],
      'liva/no-inline-pick-or-omit': 'error',
      'liva/no-vue-dom-mutation': 'error',
      'liva/no-vue-dom-query': 'error',
      'liva/prefer-native-private': 'error',
    },

    options: {
      denyWarnings: true,
      typeAware: true,
      typeCheck: true,
    },
  },

  fmt: {
    semi: false,
    singleQuote: true,
    ignorePatterns: ['Cargo.lock'],
  },

  test: {
    // Unit and component coverage follows authored modules.
    alias: sourceAliases,
    maxWorkers: process.env.CI ? 2 : undefined,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['packages/**/*.test.ts'],
          exclude: [
            '**/node_modules/**',
            'packages/**/*.browser.test.ts',
            'packages/**/*.cross-browser.test.ts',
          ],
        },
      },
      {
        extends: true,
        plugins: [
          {
            name: 'liva-test-editor-events',
            configureServer(server) {
              server.ws.on('liva:test:events', () => {
                server.ws.send({
                  type: 'custom',
                  event: 'liva:source-changed',
                  data: { sourceId: 'source' },
                })
                server.ws.send({
                  type: 'custom',
                  event: 'liva:diagnostics',
                  data: { diagnostics: [] },
                })
                server.ws.send({
                  type: 'custom',
                  event: 'liva:diagnostics',
                  data: {
                    sourceId: 'source',
                    diagnostics: [{ message: 'First' }, { message: 'Second' }],
                  },
                })
              })
            },
          },
        ],
        test: {
          name: 'browser',
          fileParallelism: true,
          include: ['packages/**/*.browser.test.ts'],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
      {
        extends: true,
        test: {
          name: 'cross-browser',
          fileParallelism: true,
          include: ['packages/**/*.cross-browser.test.ts'],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [
              { browser: 'chromium', name: 'cross-browser-chromium' },
              { browser: 'firefox', name: 'cross-browser-firefox' },
              { browser: 'webkit', name: 'cross-browser-webkit' },
            ],
          },
        },
      },
    ],
    coverage: {
      enabled: true,
      provider: 'v8',
      include: ['packages/**/*.{ts,vue}'],
      exclude: [
        // Package build settings are exercised by the package builds in CI.
        'packages/*/vite.config.ts',
        // These files are measurement inputs compiled by each target revision, not tooling modules.
        'packages/bundle-size/fixture/**',
        // Oxlint tooling has its own rule tests and sits outside application coverage.
        'packages/oxlint-plugin/**',
        'packages/**/*.test.ts',
        'packages/**/__test__/**',
        'packages/**/*.d.ts',
        'packages/**/wasm/**',
      ],
      thresholds: { 100: true, perFile: true },
    },
  },
})

export default defineConfig({
  ...config,
  vue: {
    linter: {
      maxWarnings: 0,
      reportUnusedDisableDirectives: true,
      rules: {
        // Props objects and template-only declarations are supported alongside destructuring.
        'script/define-props-destructuring': 'off',
      },
      categories: {
        correctness: 'error',
        suspicious: 'error',
        style: 'error',
        perf: 'error',
        a11y: 'error',
        security: 'error',
      },
    },
  },
})
