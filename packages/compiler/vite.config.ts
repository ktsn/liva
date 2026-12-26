import { defineConfig } from '@vizejs/vite-plugin/vite-plus'

export default defineConfig(
  {
    pack: {
      entry: ['src/index.ts', 'src/compiler.ts', 'src/presence.ts'],
      unbundle: true,
      tsconfig: 'tsconfig.build.json',
      format: 'esm',
      sourcemap: true,
      fixedExtension: false,
      deps: { neverBundle: ['../wasm/liva_wasm.js'] },
      vue: { tsconfig: 'tsconfig.build.json' },
    },
  },
  { tasks: false },
)
