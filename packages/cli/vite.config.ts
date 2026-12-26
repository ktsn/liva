import { defineConfig } from 'vite-plus'

export default defineConfig({
  pack: {
    entry: ['src/index.ts'],
    format: 'esm',
    sourcemap: true,
    fixedExtension: false,
    dts: false,
  },
})
