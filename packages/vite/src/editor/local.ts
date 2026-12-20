import type { IncomingMessage } from 'node:http'
import type { ViteDevServer } from 'vite'

const loopback = new Set<string | undefined>(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export function localPort(server: ViteDevServer) {
  const address = server.httpServer?.address()
  /* v8 ignore next -- @preserve: Vite normally serves editor requests over TCP. */
  if (!address || typeof address === 'string') {
    return undefined
  }
  return loopback.has(address.address) ? address.port : undefined
}

/** Require both a loopback listener and a local client with the actual server port. */
export function isLocalRequest(request: IncomingMessage, server: ViteDevServer) {
  const port = localPort(server)
  return (
    port !== undefined &&
    loopback.has(request.socket.remoteAddress) &&
    [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(request.headers.host ?? '')
  )
}
