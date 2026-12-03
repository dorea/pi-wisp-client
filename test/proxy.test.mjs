import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { createProxyRouter, installProxy } from '../src/proxy.ts'

const deadline = () => ({ signal: AbortSignal.timeout(3_000) })
const endpoint = (hostname, port, path = '/') => `http://${hostname}:${port}${path}`

async function listen(t, server) {
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
  })
  server.listen(0, 'localhost')
  await once(server, 'listening')
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    return new Promise(resolve => server.close(resolve))
  })
  return server.address().port
}

function tunnel(socket, port, reply, head) {
  const upstream = connect(port, 'localhost', () => {
    socket.write(reply)
    if (head?.length) upstream.write(head)
    socket.pipe(upstream).pipe(socket)
  })
  upstream.on('error', () => socket.destroy())
  socket.on('close', () => upstream.destroy())
}

test('native fetch: HTTP CONNECT / SOCKS5 authentication, routing, streaming and failure without direct fallback', async t => {
  let requests = 0
  let httpAttempts = 0
  let socksAttempts = 0
  const origin = createServer((req, res) => {
    requests++
    assert.equal(req.headers['proxy-authorization'], undefined)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    setTimeout(() => res.end('data: last\n\n'), 60)
  })
  origin.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  })
  const originPort = await listen(t, origin)
  const httpProxy = createServer()
  httpProxy.on('connect', (req, socket, head) => {
    httpAttempts++
    if (req.headers['proxy-authorization'] !== `Basic ${Buffer.from('fixture:sample@pw').toString('base64')}`) {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    assert.equal(req.url, `api.http.example.com:${originPort}`)
    tunnel(socket, originPort, 'HTTP/1.1 200 Connection Established\r\n\r\n', head)
  })
  const httpPort = await listen(t, httpProxy)
  const socksPort = await listen(t, createTcpServer(socket => {
    socket.once('data', greeting => {
      assert.equal(greeting[0], 5)
      assert.ok(greeting.subarray(2).includes(2))
      socket.write(Buffer.from([5, 2]))
      socket.once('data', auth => {
        socksAttempts++
        const name = auth.subarray(2, 2 + auth[1]).toString()
        const pw = auth.subarray(3 + auth[1]).toString()
        if (name !== 'fixture' || pw !== 'sample@pw') {
          socket.end(Buffer.from([1, 1]))
          return
        }
        socket.write(Buffer.from([1, 0]))
        socket.once('data', req => {
          assert.deepEqual([...req.subarray(0, 4)], [5, 1, 0, 3])
          assert.equal(req.subarray(5, 5 + req[4]).toString(), 'api.socks.example.com')
          assert.equal(req.readUInt16BE(req.length - 2), originPort)
          tunnel(socket, originPort, Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
        })
      })
    })
  }))
  const fallback = getGlobalDispatcher()
  t.after(() => setGlobalDispatcher(fallback))
  const { dispatcher } = createProxyRouter(`
[proxies.http]
url = "http://fixture:sample%40pw@localhost:${httpPort}"
[proxies.socks]
url_env = "WISP_TEST_SOCKS"
[proxies.bad_auth]
url = "http://fixture:wrong@localhost:${httpPort}"
[proxies.bad_socks]
url = "socks5://fixture:wrong@localhost:${socksPort}"
[proxies.missing]
url_env = "WISP_TEST_MISSING"
[[rules]]
hosts = ["*.http.example.com"]
proxy = "http"
[[rules]]
hosts = ["api.socks.example.com"]
proxy = "socks"
[[rules]]
hosts = ["localhost"]
proxy = "bad_auth"
[[rules]]
hosts = ["bad-socks.example.com"]
proxy = "bad_socks"
[[rules]]
hosts = ["missing.example.com"]
proxy = "missing"
`, fallback, { WISP_TEST_SOCKS: `socks5h://fixture:sample%40pw@localhost:${socksPort}` })
  setGlobalDispatcher(dispatcher)

  for (const host of ['api.http.example.com', 'api.socks.example.com']) {
    const response = await fetch(endpoint(host, originPort), deadline())
    const stream = response.body.getReader()
    assert.match(Buffer.from((await stream.read()).value).toString(), /first/)
    let last = ''
    for (let chunk = await stream.read(); !chunk.done; chunk = await stream.read()) last += Buffer.from(chunk.value).toString()
    assert.match(last, /last/)
  }
  assert.equal(httpAttempts, 1)
  assert.equal(socksAttempts, 1)
  await assert.rejects(fetch(endpoint('localhost', originPort), deadline()), /fetch failed/)
  await assert.rejects(fetch(endpoint('bad-socks.example.com', originPort), deadline()), /fetch failed/)
  await assert.rejects(fetch(endpoint('missing.example.com', originPort), deadline()), error => {
    assert.match(error.cause.message, /url_env/)
    return true
  })
  assert.equal(requests, 2)
  assert.equal(httpAttempts, 2)
  assert.equal(socksAttempts, 2)

  // Wisp can bypass routing even when the gateway itself matches a rule.
  const direct = await fetch(endpoint('localhost', originPort), { ...deadline(), dispatcher: fallback })
  assert.match(await direct.text(), /data: last/)
  assert.equal(requests, 3)
  const ws = new WebSocket(`ws://localhost:${originPort}`)
  await once(ws, 'open', deadline())
  ws.close()
  assert.equal(httpAttempts, 2)
})

test('unmatched requests keep the original dispatcher and wildcard matches stop at domain boundaries', () => {
  const requests = []
  const fallback = { dispatch(opts) { requests.push(opts.origin); return true } }
  const { dispatcher } = createProxyRouter(`
[proxies.copilot]
url_env = "WISP_TEST_MISSING"
[[rules]]
hosts = ["api.github.com", "*.githubcopilot.com"]
proxy = "copilot"
`, fallback, {})
  const dispatch = origin => dispatcher.dispatch({ origin, method: 'GET', path: '/' }, {})
  const unrelated = ['https://gateway.example.com', 'https://githubcopilot.com', 'https://notgithubcopilot.com', 'https://api.github.com.example.com']
  for (const origin of unrelated) assert.equal(dispatch(origin), true)
  for (const origin of ['https://api.github.com', 'https://api.individual.githubcopilot.com']) {
    assert.throws(() => dispatch(origin), /url_env/)
  }
  assert.deepEqual(requests, unrelated)
})

test('validates URL sources without quoting secrets, and ignores a missing config file', t => {
  const fallback = getGlobalDispatcher()
  const folder = mkdtempSync(join(tmpdir(), 'wisp-test-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, 'proxy.toml')
  assert.equal(installProxy(path).warning, undefined)
  assert.equal(getGlobalDispatcher(), fallback)
  writeFileSync(path, '[proxies.s]\nurl = "sample-private\n')
  assert.doesNotMatch(installProxy(path).warning, /sample-private/)
  assert.equal(getGlobalDispatcher(), fallback)
  const source = '[proxies.s]\nurl = "sample-private"\nurl_env = "WISP_TEST"\n[[rules]]\nhosts = ["example.com"]\nproxy = "s"'
  const { warning } = createProxyRouter(source, fallback, {})
  assert.match(warning, /二选一/)
  assert.doesNotMatch(warning, /sample-private/)
  writeFileSync(path, source)
  t.after(() => setGlobalDispatcher(fallback))
  const state = installProxy(path)
  assert.equal(state.fallback, fallback)
  assert.match(state.warning, /二选一/)
  const router = getGlobalDispatcher()
  assert.notEqual(router, fallback)
  assert.equal(installProxy(path), state)
  assert.equal(getGlobalDispatcher(), router)
})
