import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startFakeApi } from './fake-api.js'
import { connect, call, body, message, draft } from './helpers.js'
import { confirmationCode, idempotencyKey, preview } from '../dist/send.js'

let api, client
const sends = () => api.requests.filter((r) => r.path === '/api/v1/invoices/send')

before(async () => {
  api = await startFakeApi()
  client = await connect({ NORDINVOICE_API_KEY: 'nord_test_fake', NORDINVOICE_BASE_URL: api.url })
})

after(async () => {
  await client.close()
  await api.close()
})

test('totals round per VAT rate like EN 16931', () => {
  const p = preview(draft, 'peppol-invoice')
  assert.equal(p.netTotal, '110.05 EUR')
  assert.equal(p.vatTotal, '21.90 EUR')
  assert.equal(p.grandTotal, '131.95 EUR')
  assert.equal(p.to, 'Buyer BV, Utrecht NL (0106:12345678)')
})

test('the code follows the content, not key order, and changes with any edit', () => {
  const reordered = JSON.parse(JSON.stringify({ lines: draft.lines, buyer: draft.buyer, seller: draft.seller, buyerReference: 'PO-1', currency: 'EUR', issueDate: '2026-12-12', invoiceNumber: 'F-1' }))
  assert.equal(confirmationCode(reordered, 'peppol-invoice'), confirmationCode(draft, 'peppol-invoice'))
  assert.notEqual(confirmationCode({ ...draft, buyerReference: 'PO-2' }, 'peppol-invoice'), confirmationCode(draft, 'peppol-invoice'))
  assert.notEqual(confirmationCode(draft, 'nlcius-invoice'), confirmationCode(draft, 'peppol-invoice'))
})

test('the duplicate guard is per seller and invoice number', () => {
  assert.equal(idempotencyKey({ ...draft, lines: [] }), idempotencyKey(draft))
  assert.notEqual(idempotencyKey({ ...draft, invoiceNumber: 'F-2' }), idempotencyKey(draft))
  assert.ok(idempotencyKey(draft).length <= 128)
})

test('without approval nothing is sent: summary and code only', async () => {
  const first = body(await call(client, 'send_invoice', { draft }))
  assert.equal(first.sent, false)
  assert.match(first.confirmationCode, /^[0-9A-F]{8}$/)
  assert.equal(first.summary.grandTotal, '131.95 EUR')
  assert.match(first.mode, /^TEST KEY/)
  const wrong = body(await call(client, 'send_invoice', { draft, confirmation_code: 'ABCDEF12' }))
  assert.equal(wrong.sent, false)
  const edited = { ...draft, lines: [{ ...draft.lines[0], unitPrice: 500 }] }
  const stale = body(await call(client, 'send_invoice', { draft: edited, confirmation_code: first.confirmationCode }))
  assert.equal(stale.sent, false)
  assert.match(stale.note, /changed since the last summary/)
  assert.equal(sends().length, 0)
})

test('with the approved code it sends once; a repeat replays the first send', async () => {
  const code = body(await call(client, 'send_invoice', { draft })).confirmationCode
  const sent = body(await call(client, 'send_invoice', { draft, confirmation_code: code.toLowerCase() }))
  assert.equal(sent.sent, true)
  assert.equal(sent.replayed, false)
  assert.equal(sent.jobId, 'j1')
  assert.equal(sent.status, 'QUEUED')
  const again = body(await call(client, 'send_invoice', { draft, confirmation_code: code }))
  assert.equal(again.replayed, true)
  assert.match(again.note, /already sent/)
  assert.equal(sends().length, 2)
  assert.ok(sends().every((r) => r.headers['idempotency-key'] === idempotencyKey(draft)))
})

test('an invoice that breaks the rules is not sent and its errors come back', async () => {
  const bad = { ...draft, invoiceNumber: 'BAD' }
  const code = body(await call(client, 'send_invoice', { draft: bad })).confirmationCode
  const result = await call(client, 'send_invoice', { draft: bad, confirmation_code: code })
  assert.equal(result.isError, true)
  const report = JSON.parse(message(result))
  assert.equal(report.sent, false)
  assert.equal(report.issues[0].ruleId, 'BR-02')
})

test('a live key is announced as live', async () => {
  const live = await connect({ NORDINVOICE_API_KEY: 'nord_live_fake', NORDINVOICE_BASE_URL: api.url })
  const result = body(await call(live, 'send_invoice', { draft }))
  await live.close()
  assert.match(result.mode, /^LIVE KEY/)
})

test('the send description warns against renumbering an invoice to resend it', async () => {
  const { tools } = await client.listTools()
  const description = tools.find((t) => t.name === 'send_invoice').description
  assert.match(description, /check list_shipments/)
  assert.match(description, /second, separate invoice the buyer would also have to pay/)
})
