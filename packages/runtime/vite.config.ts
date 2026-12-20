import { defineConfig } from '@vizejs/vite-plugin/vite-plus'

export default defineConfig(
  {
    compiler: false,
    pack: {
      entry: ['src/index.ts', 'src/internal.ts', 'src/features/preview/index.ts'],
      unbundle: true,
      tsconfig: 'tsconfig.build.json',
      format: 'esm',
      sourcemap: true,
      platform: 'neutral',
      vue: { tsconfig: 'tsconfig.build.json' },
    },
  },
  { tasks: false },
)
