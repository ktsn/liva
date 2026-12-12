import { defineConfig } from '@vizejs/vite-plugin/vite-plus'

export default defineConfig(
  {
    pack: {
      entry: ['src/index.ts'],
      tsconfig: 'tsconfig.build.json',
      format: 'esm',
      fixedExtension: false,
      deps: { alwaysBundle: [/^@liva\/editor/], neverBundle: ['../wasm/liva_wasm.js'] },
      vue: { tsconfig: 'tsconfig.build.json' },
    },
  },
  { tasks: false },
)
