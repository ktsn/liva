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
      outDir: 'dist/browser',
      lib: {
        entry: { client: 'src/client.ts', workspace: 'src/workspace.ts' },
        formats: ['es'],
        fileName: (_, name) => name + '.js',
        cssFileName: 'workspace',
      },
      rolldownOptions: {
        external: ['vue', /^@liva-ui\/(runtime|vue)(\/|$)/],
      },
    },
  },
  { tasks: false },
)
