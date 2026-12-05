import type { Plugin } from 'vite-plus'

/** Compile fixture blocks with the production custom-block hook inside Vite's source test server. */
export function generatedFixture(): Plugin {
  return {
    name: 'liva-generated-fixture',
    async transform(source, id) {
      if (!id.endsWith('.liv?generated-playback')) return undefined
      // Vite reads this config before any packages are built. Load the finished
      // compiler only when the test server actually requests the fixture.
      const compilerUrl = new URL('../../dist/index.js', import.meta.url).href
      const compilerModule: typeof import('../index.ts') = await import(
        /* @vite-ignore */ compilerUrl
      )
      const { default: liva } = compilerModule
      const [compiler] = liva()
      const hook = compiler.transform!
      const transform = typeof hook === 'function' ? hook : hook.handler
      const compiled = await transform.call(
        this,
        source,
        id.replace(/\.liv\?.*$/, '.vue?vue&type=liva'),
      )
      if (!compiled || typeof compiled === 'string' || typeof compiled.code !== 'string')
        throw new Error(`Expected a compiled Liva fixture: ${id}`)
      return compiled.code.replaceAll('liva:runtime', '@liva/runtime')
    },
  }
}
