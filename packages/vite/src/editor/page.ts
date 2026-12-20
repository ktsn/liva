import { isLocalRequest, localPort } from './local.ts'
import type { ViteDevServer } from 'vite'

/** Serve a dedicated document without running the application's entry scripts. */
export function installEditorPage(server: ViteDevServer) {
  const path = '/__liva/'
  const print = server.printUrls.bind(server)
  server.printUrls = () => {
    print()
    const local = server.resolvedUrls?.local[0]

    if (local && localPort(server) !== undefined) {
      server.config.logger.info(`  ➜  Liva editor:  ${new URL(path, local).href}`)
    }
  }

  server.middlewares.use((request, response, next) => {
    if (request.url!.split('?')[0] !== path) {
      next()

      return
    }

    if (!isLocalRequest(request, server)) {
      response.statusCode = 403
      response.end()
      return
    }

    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.setHeader('Content-Security-Policy', "frame-ancestors 'none'")
    response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Liva editor</title>
      <div id="liva"></div><script type="module" src="${server.config.base}@id/virtual:liva-workspace"></script></html>`)
  })
}
