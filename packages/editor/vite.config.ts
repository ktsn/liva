import { defineConfig } from '@vizejs/vite-plugin/vite-plus'

export default defineConfig(
  {
    pack: {
      entry: ['src/communication/protocol.ts'],
      tsconfig: 'tsconfig.build.json',
      format: 'esm',
      fixedExtension: false,

      vue: { tsconfig: 'tsconfig.build.json' },
    },
    publicDir: false,
    build: {
      // The Vite Vue transform embeds custom-element styles in the shadow root.
      outDir: 'dist/browser',
      lib: {
        entry: 'src/client.ts',
        formats: ['es'],
        fileName: () => 'editor.js',
      },
      rolldownOptions: {
        external: ['vue', /^@liva\/(runtime|vue)(\/|$)/],
      },
    },
  },
  { tasks: false },
)
