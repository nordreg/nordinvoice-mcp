#!/usr/bin/env node
/**
 * The hosted MCP server behind nordinvoice.com/mcp (Streamable HTTP, stateless).
 * Every request carries its own NordInvoice API key as a Bearer token; the key is
 * passed straight to the API and never stored, so quotas, sandbox rules and
 * permissions are exactly those of the key.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { NordInvoice } from 'nordinvoice'
import { createServer } from './server.js'

declare module 'node:http' {
  interface ServerResponse {
    /** One short note for the access log: the JSON-RPC method, or why the request was refused. */
    locals?: string
  }
}

const PORT = Number(process.env.PORT ?? 3000)
/** Inside the server this is the backend container; anywhere else the public API. */
const API_URL = process.env.NORDINVOICE_API_URL || 'https://nordinvoice.com'
/** A 10 MB file as base64 plus the JSON around it. */
const MAX_BODY_BYTES = 15 * 1024 * 1024
const KEY_PATTERN = /^nord_(live|test)_[A-Za-z0-9_-]{8,200}$/

/**
 * The API limits anonymous traffic per caller IP. Every hosted call leaves from this
 * one container, so the original caller's IP travels along with each API request;
 * otherwise all users would share a single allowance.
 */
const callerIp = new AsyncLocalStorage<string>()
const baseFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const ip = callerIp.getStore()
  if (!ip) return baseFetch(input, init)
  const headers = new Headers(init?.headers)
  headers.set('CF-Connecting-IP', ip)
  return baseFetch(input, { ...init, headers })
}

function clientIp(req: IncomingMessage): string {
  const cloudflare = req.headers['cf-connecting-ip']
  if (typeof cloudflare === 'string' && cloudflare.trim()) return cloudflare.trim()
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0]!.trim()
  return req.socket.remoteAddress ?? 'unknown'
}

function cors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id')
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate')
}

/** What the request asked for, for the log line: "tools/call check_vat", "initialize", "batch(2)". */
function describe(body: unknown): string {
  if (Array.isArray(body)) return `batch(${body.length})`
  if (!body || typeof body !== 'object') return ''
  const { method, params } = body as { method?: unknown; params?: { name?: unknown } }
  if (typeof method !== 'string') return ''
  return method === 'tools/call' && typeof params?.name === 'string' ? `${method} ${params.name}` : method
}

function rpcError(res: ServerResponse, status: number, message: string, extraHeaders: Record<string, string> = {}): void {
  res.locals = message
  res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        resolve(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    // Stateless server: no standalone event stream and no sessions to end.
    return rpcError(res, 405, 'Method not allowed: this server answers POST only.', { Allow: 'POST, OPTIONS' })
  }
  const auth = req.headers.authorization ?? ''
  const apiKey = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  if (!KEY_PATTERN.test(apiKey)) {
    return rpcError(
      res,
      401,
      'Missing or malformed NordInvoice API key. Send it as "Authorization: Bearer nord_test_…"; ' +
        'get a free sandbox key at https://nordinvoice.com/dashboard.',
      { 'WWW-Authenticate': 'Bearer realm="nordinvoice"' },
    )
  }

  const raw = await readBody(req)
  if (raw === null) return rpcError(res, 413, 'Request too large: files may be at most 10 MB.')
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return rpcError(res, 400, 'The request body is not valid JSON.')
  }
  res.locals = describe(body)

  const language = req.headers['accept-language']?.slice(0, 2)
  const client = new NordInvoice({
    apiKey,
    baseUrl: API_URL,
    language: language === 'de' || language === 'nl' ? language : 'en',
  })
  const server = createServer(client, { sandbox: apiKey.startsWith('nord_test_'), remote: true })
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await callerIp.run(clientIp(req), () => transport.handleRequest(req, res, body))
}

const http = createHttpServer((req, res) => {
  const started = Date.now()
  const path = (req.url ?? '/').split('?')[0]
  res.on('finish', () => {
    // No keys, bodies or IPs in the log; enough to see health and load.
    if (path !== '/healthz') {
      const what = res.locals ? ` ${res.locals.slice(0, 80)}` : ''
      console.log(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms${what}`)
    }
  })
  cors(res)
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }
  if (path === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('ok')
    return
  }
  if (path !== '/mcp') {
    rpcError(res, 404, 'Not found. The MCP endpoint is /mcp.')
    return
  }
  handleMcp(req, res).catch((err) => {
    console.error('mcp request failed:', err instanceof Error ? err.message : err)
    if (!res.headersSent) rpcError(res, 500, 'Internal error.')
  })
})

http.listen(PORT, () => console.log(`nordinvoice-mcp http listening on ${PORT}, API ${API_URL}`))
process.on('SIGTERM', () => http.close(() => process.exit(0)))
