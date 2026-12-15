import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startFakeApi } from './fake-api.js'
import { body, draft } from './helpers.js'

let api, child, base
let logs = ''

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

before(async () => {
  api = await startFakeApi()
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [fileURLToPath(new URL('../dist/http.js', import.meta.url))], {
    env: { PATH: process.env.PATH, PORT: String(port), NORDINVOICE_API_URL: api.url },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => (logs += d.toString()))
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => d.toString().includes('listening') && resolve())
    child.on('exit', (code) => reject(new Error(`http server exited ${code}`)))
  })
})

after(async () => {
  child.kill('SIGTERM')
  await api.close()
})

async function connect(key, ip = '203.0.113.7') {
  const client = new Client({ name: 'test', version: '1' })
  const headers = { 'CF-Connecting-IP': ip }
  if (key) headers.Authorization = `Bearer ${key}`
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }))
  return client
}

const rpc = (headers, payload = { jsonrpc: '2.0', id: 1, method: 'tools/list' }) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  })

test('no key or a malformed key is refused before anything runs', async () => {
  const before = api.requests.length
  const none = await rpc({})
  assert.equal(none.status, 401)
  assert.match(none.headers.get('www-authenticate'), /^Bearer/)
  // the pointer that lets clients offer "Sign in with NordInvoice"
  assert.match(none.headers.get('www-authenticate'),
    /resource_metadata="https:\/\/nordinvoice\.com\/\.well-known\/oauth-protected-resource\/mcp"/)
  assert.doesNotMatch(none.headers.get('www-authenticate'), /invalid_token/)
  assert.match((await none.json()).error.message, /nordinvoice.com\/dashboard/)
  assert.equal((await rpc({ Authorization: 'Bearer sk-not-ours' })).status, 401)
  assert.equal((await rpc({ Authorization: 'nord_test_fake0001' })).status, 401)
  assert.equal(api.requests.length, before)
})

test('a well-formed key the API rejects is a 401 invalid_token, so the client signs in again', async () => {
  const res = await rpc({ Authorization: 'Bearer nord_test_revokedkey1' })
  assert.equal(res.status, 401)
  assert.match(res.headers.get('www-authenticate'), /error="invalid_token"/)
  assert.match((await res.json()).error.message, /Sign in again/)
  // nothing beyond the key check reached the API
  const last = api.requests.at(-1)
  assert.equal(last.path, '/api/v1/usage')
})

test('an accepted key is checked once, then remembered', async () => {
  const count = () => api.requests.filter((r) => r.path === '/api/v1/usage' && r.headers.authorization === 'Bearer nord_test_fake0042').length
  const first = await rpc({ Authorization: 'Bearer nord_test_fake0042' })
  assert.equal(first.status, 200)
  await rpc({ Authorization: 'Bearer nord_test_fake0042' })
  assert.equal(count(), 1)
})

test('only POST /mcp is served; health and CORS answer', async () => {
  assert.equal((await fetch(`${base}/mcp`)).status, 405)
  assert.equal((await fetch(`${base}/other`)).status, 404)
  const health = await fetch(`${base}/healthz`)
  assert.equal(await health.text(), 'ok')
  const preflight = await fetch(`${base}/mcp`, { method: 'OPTIONS' })
  assert.equal(preflight.status, 204)
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/)
})

test('bad JSON and oversized bodies are refused', async () => {
  assert.equal((await rpc({ Authorization: 'Bearer nord_test_fake0001' }, '{not json')).status, 400)
  const huge = '{"x":"' + 'a'.repeat(16 * 1024 * 1024) + '"}'
  const res = await rpc({ Authorization: 'Bearer nord_test_fake0001' }, huge).catch((e) => e)
  assert.ok(res instanceof Error || res.status === 413)
})

test('hosted tools take content, not paths', async () => {
  const client = await connect('nord_test_fake0001')
  const { tools } = await client.listTools()
  await client.close()
  assert.equal(tools.length, 10)
  const props = (name) => Object.keys(tools.find((t) => t.name === name).inputSchema.properties).sort()
  assert.deepEqual(props('validate_invoice'), ['profile', 'xml'])
  assert.deepEqual(props('generate_invoice'), ['draft', 'profile'])
  assert.deepEqual(props('extract_invoice'), ['file_base64', 'filename'])
})

test('calls carry the key and the caller IP to the API', async () => {
  const client = await connect('nord_test_fake0001', '198.51.100.9')
  const result = body(await client.callTool({ name: 'validate_invoice', arguments: { xml: '<Invoice/>' } }))
  await client.close()
  assert.equal(result.valid, true)
  const call = api.requests.filter((r) => r.path === '/api/validate').at(-1)
  assert.equal(call.headers.authorization, 'Bearer nord_test_fake0001')
  assert.equal(call.headers['cf-connecting-ip'], '198.51.100.9')
})

test('each tool call is counted once for the weekly summary, with its name only', async () => {
  // Other tests report too, and asynchronously: look only at this test's own key.
  const mine = () => api.requests.filter((r) => r.path === '/api/v1/mcp/usage' && r.headers.authorization === 'Bearer nord_test_fake0002')
  const client = await connect('nord_test_fake0002')
  await client.listTools()
  await client.callTool({ name: 'check_vat', arguments: { country_code: 'NL', vat_number: '123456789B01' } })
  await client.close()
  let counted = []
  for (let i = 0; i < 50 && counted.length === 0; i++) {
    counted = mine()
    if (counted.length === 0) await new Promise((r) => setTimeout(r, 20))
  }
  await new Promise((r) => setTimeout(r, 100))
  counted = mine()
  assert.equal(counted.length, 1)
  assert.equal(counted[0].method, 'POST')
  assert.deepEqual(JSON.parse(counted[0].body), { tool: 'check_vat' })
})

test('parallel users keep their own key and IP', async () => {
  const [a, b] = await Promise.all([connect('nord_test_fake0001', '192.0.2.1'), connect('nord_live_fake0001', '192.0.2.2')])
  await Promise.all([
    a.callTool({ name: 'lookup_gln', arguments: { gln: '1111111111111' } }),
    b.callTool({ name: 'lookup_gln', arguments: { gln: '2222222222222' } }),
  ])
  await Promise.all([a.close(), b.close()])
  const seen = api.requests.filter((r) => r.path === '/api/gln-lookup').slice(-2)
  const byGln = Object.fromEntries(seen.map((r) => [r.query.gln, r]))
  assert.equal(byGln['1111111111111'].headers['cf-connecting-ip'], '192.0.2.1')
  assert.equal(byGln['1111111111111'].headers.authorization, 'Bearer nord_test_fake0001')
  assert.equal(byGln['2222222222222'].headers['cf-connecting-ip'], '192.0.2.2')
  assert.equal(byGln['2222222222222'].headers.authorization, 'Bearer nord_live_fake0001')
})

test('extract takes base64 and refuses other file types', async () => {
  const client = await connect('nord_test_fake0001')
  const ok = body(await client.callTool({ name: 'extract_invoice', arguments: { file_base64: Buffer.from('%PDF-1.4 x').toString('base64'), filename: 'f.pdf' } }))
  const wrong = await client.callTool({ name: 'extract_invoice', arguments: { file_base64: 'PGEvPg==', filename: 'f.xml' } })
  await client.close()
  assert.deepEqual(ok.lowConfidence, ['dueDate'])
  assert.ok(api.requests.filter((r) => r.path === '/api/v1/extract').at(-1).body.includes('%PDF-1.4'))
  assert.equal(wrong.isError, true)
})

test('sending stays two-step over HTTP, and a test key says sandbox', async () => {
  const client = await connect('nord_test_fake0001')
  const sendsBefore = api.requests.filter((r) => r.path === '/api/v1/invoices/send').length
  const preview = body(await client.callTool({ name: 'send_invoice', arguments: { draft: { ...draft, invoiceNumber: 'H-1' } } }))
  assert.equal(preview.sent, false)
  assert.match(preview.mode, /^TEST KEY/)
  assert.equal(api.requests.filter((r) => r.path === '/api/v1/invoices/send').length, sendsBefore)
  const sent = body(await client.callTool({ name: 'send_invoice', arguments: { draft: { ...draft, invoiceNumber: 'H-1' }, confirmation_code: preview.confirmationCode } }))
  await client.close()
  assert.equal(sent.sent, true)
})

test('the access log names the method and tool, never the key', async () => {
  const client = await connect('nord_test_fake0001')
  await client.callTool({ name: 'check_vat', arguments: { country_code: 'NL', vat_number: 'NL005526020B24' } })
  await client.close()
  await new Promise((r) => setTimeout(r, 50))
  assert.match(logs, /POST \/mcp 200 \d+ms tools\/call check_vat/)
  assert.match(logs, /POST \/mcp 401 \d+ms Missing or malformed/)
  assert.doesNotMatch(logs, /nord_test_fake0001|nord_live_fake0001/)
})
