import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFakeApi } from './fake-api.js'
import { connect, call, body, message, draft } from './helpers.js'

let api, client, dir

before(async () => {
  api = await startFakeApi()
  client = await connect({ NORDINVOICE_API_KEY: 'nord_test_fake', NORDINVOICE_BASE_URL: api.url })
  dir = await mkdtemp(join(tmpdir(), 'nordinvoice-mcp-'))
})

after(async () => {
  await client.close()
  await api.close()
  await rm(dir, { recursive: true, force: true })
})

test('lists the ten tools, only generate and send may change anything', async () => {
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'check_peppol_participant', 'check_vat', 'extract_invoice', 'generate_invoice', 'get_my_companies', 'get_send_job',
    'list_shipments', 'lookup_gln', 'send_invoice', 'validate_invoice',
  ])
  const writers = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name).sort()
  assert.deepEqual(writers, ['generate_invoice', 'send_invoice'])
  assert.equal(tools.find((t) => t.name === 'send_invoice').annotations.destructiveHint, true)
})

test('validate_invoice checks XML text and files, and sends the key', async () => {
  const fromText = body(await call(client, 'validate_invoice', { xml: '<Invoice>MISSING_NUMBER</Invoice>', profile: 'xrechnung-invoice' }))
  assert.equal(fromText.valid, false)
  assert.equal(fromText.issues[0].ruleId, 'BR-02')
  const path = join(dir, 'ok.xml')
  await writeFile(path, '<Invoice/>')
  assert.equal(body(await call(client, 'validate_invoice', { file_path: path })).valid, true)
  const sent = api.requests.filter((r) => r.path === '/api/validate')
  assert.equal(sent.length, 2)
  assert.ok(sent.every((r) => r.headers.authorization === 'Bearer nord_test_fake'))
})

test('validate_invoice needs exactly one of xml or file_path, and a real file', async () => {
  assert.equal((await call(client, 'validate_invoice', {})).isError, true)
  assert.equal((await call(client, 'validate_invoice', { xml: '<a/>', file_path: '/x.xml' })).isError, true)
  const missing = await call(client, 'validate_invoice', { file_path: join(dir, 'nope.xml') })
  assert.equal(missing.isError, true)
  assert.match(message(missing), /ENOENT/)
})

test('participant, GLN and VAT lookups pass clean input to the API', async () => {
  assert.equal(body(await call(client, 'check_peppol_participant', { address: '0106:12345678' })).registered, true)
  assert.equal(body(await call(client, 'lookup_gln', { gln: '8712345678906' })).company, 'Demo BV')
  const vat = body(await call(client, 'check_vat', { country_code: 'nl', vat_number: 'NL 0055.26020-B24' }))
  assert.equal(vat.countryCode, 'NL')
  assert.equal(vat.vatNumber, '005526020B24')
})

test('malformed lookups are refused before any request', async () => {
  const before = api.requests.length
  assert.equal((await call(client, 'check_peppol_participant', { address: '12345678' })).isError, true)
  assert.equal((await call(client, 'lookup_gln', { gln: '123' })).isError, true)
  assert.equal((await call(client, 'check_vat', { country_code: 'NLD', vat_number: '1' })).isError, true)
  assert.equal(api.requests.length, before)
})

test('generate_invoice returns XML, saves to a new file, never overwrites', async () => {
  assert.equal(body(await call(client, 'generate_invoice', { draft })).xml, '<Invoice>generated</Invoice>')
  const out = join(dir, 'out.xml')
  assert.equal(body(await call(client, 'generate_invoice', { draft, output_path: out })).savedTo, out)
  assert.equal(await readFile(out, 'utf8'), '<Invoice>generated</Invoice>')
  const again = await call(client, 'generate_invoice', { draft, output_path: out })
  assert.equal(again.isError, true)
  assert.match(message(again), /already exists/)
  assert.equal((await call(client, 'generate_invoice', { draft: { ...draft, lines: [] } })).isError, true)
})

test('extract_invoice reads PDFs and refuses other file types', async () => {
  const pdf = join(dir, 'f.pdf')
  await writeFile(pdf, '%PDF-1.4 test')
  assert.deepEqual(body(await call(client, 'extract_invoice', { file_path: pdf })).lowConfidence, ['dueDate'])
  assert.ok(api.requests.find((r) => r.path === '/api/v1/extract').body.includes('%PDF-1.4'))
  const xml = join(dir, 'f.xml')
  await writeFile(xml, '<a/>')
  assert.equal((await call(client, 'extract_invoice', { file_path: xml })).isError, true)
})

test('list_shipments forwards filters and leaves out internal fields', async () => {
  const rows = body(await call(client, 'list_shipments', { status: 'DELIVERED', month: '2026-12' }))
  assert.equal(rows[0].status, 'DELIVERED')
  assert.equal(rows[0].senderName, undefined)
  assert.deepEqual(api.requests.at(-1).query, { status: 'DELIVERED', month: '2026-12', limit: '20' })
})

test('API errors come back as readable tool errors', async () => {
  const missing = await call(client, 'get_send_job', { job_id: 'nope' })
  assert.equal(missing.isError, true)
  assert.match(message(missing), /404: Not found/)
  assert.equal(body(await call(client, 'get_send_job', { job_id: 'j1' })).status, 'COMPLETED')
})

test('without a key every tool explains how to add one and nothing is called', async () => {
  const bare = await connect({})
  const before = api.requests.length
  const result = await call(bare, 'lookup_gln', { gln: '8712345678906' })
  await bare.close()
  assert.equal(result.isError, true)
  assert.match(message(result), /NORDINVOICE_API_KEY/)
  assert.equal(api.requests.length, before)
})

test('a wrong key surfaces the API message, never the key itself', async () => {
  const wrong = await connect({ NORDINVOICE_API_KEY: 'nord_test_wrong_secret', NORDINVOICE_BASE_URL: api.url })
  const result = await call(wrong, 'lookup_gln', { gln: '8712345678906' })
  await wrong.close()
  assert.equal(result.isError, true)
  assert.match(message(result), /401 \(error.auth.invalid\): Invalid API key/)
  assert.doesNotMatch(message(result), /wrong_secret/)
})

test('get_my_companies returns ready-to-use sellers, default first', async () => {
  const companies = body(await call(client, 'get_my_companies'))
  assert.equal(companies.length, 2)
  assert.equal(companies[0].isDefault, true)
  assert.equal(companies[0].seller.vatNumber, 'NL123456789B01')
  assert.deepEqual(companies[0].seller.contact, { name: 'Jan', email: 'jan@example.com', phone: null })
  assert.equal(companies[0].paymentIban, 'NL91ABNA0417164300')
  assert.equal(companies[1].seller.contact, undefined)
  const generated = await call(client, 'generate_invoice', { draft: { ...draft, seller: companies[0].seller } })
  assert.equal(generated.isError, undefined)
})

test('with no saved company it says where to add one instead of guessing', async () => {
  api.state.noCompanies = true
  const result = await call(client, 'get_my_companies')
  api.state.noCompanies = false
  assert.equal(result.isError, true)
  assert.match(message(result), /do not invent seller details/)
})
