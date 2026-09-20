/**
 * An HTTPS CONNECT proxy for the box's package installs, run on this machine for the length of a deploy.
 *
 * The box cannot reach registry.npmjs.org: metadata and tarballs alike time out there. This machine can, and the
 * deploy's own ssh session carries a reverse tunnel (`ssh -R`) from the box's loopback back to this port. With
 * `https_proxy` pointed at that tunnel, pnpm on the box opens a CONNECT to here and talks TLS to the registry
 * end to end — nothing is rewritten and nothing is trusted that was not trusted before. Only the registry hosts
 * are allowed through; a CONNECT to anything else is refused.
 *
 * Shipping the store instead was measured and rejected: 910 MB over a link that moves about 40 KB/s.
 *
 * Usage: node scripts/registry-proxy.mjs [port]   (default 3128; prints `ready` once listening)
 */
import { createServer } from 'node:http'
import { connect } from 'node:net'

const PORT = Number(process.argv[2] ?? 3128)
const ALLOWED = /^(registry\.npmjs\.org|registry\.yarnpkg\.com|[a-z0-9-]+\.npmjs\.org)$/i

const server = createServer((req, res) => {
  res.writeHead(405, { 'content-type': 'text/plain' })
  res.end('CONNECT only\n')
})

server.on('connect', (req, client, head) => {
  const [host, port = '443'] = (req.url ?? '').split(':')
  if (!ALLOWED.test(host)) {
    client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    return
  }
  const upstream = connect(Number(port), host, () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) upstream.write(head)
    upstream.pipe(client)
    client.pipe(upstream)
  })
  const drop = () => { client.destroy(); upstream.destroy() }
  upstream.on('error', drop)
  client.on('error', drop)
})

server.listen(PORT, '127.0.0.1', () => console.log('ready'))
process.on('SIGTERM', () => server.close(() => process.exit(0)))
