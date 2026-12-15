import http from 'node:http'

/**
 * A stand-in for the NordInvoice API: answers like the real one, records every
 * request, and costs nothing. Tests read `requests` to prove what was (not) sent.
 */
export async function startFakeApi() {
  const requests = []
  /** Flip from a test to simulate an account without saved company details. */
  const state = { noCompanies: false }
  const idempotency = new Map()
  const report = (valid) => ({
    profile: 'peppol-invoice', profileName: 'Peppol BIS 3.0', ruleSetVersion: '2025.11', valid,
    errorCount: valid ? 0 : 1, warningCount: 0,
    issues: valid ? [] : [{ severity: 'error', ruleId: 'BR-02', message: 'An Invoice shall have an Invoice number', location: '/Invoice' }],
  })
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url, 'http://fake')
      requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body })
      const send = (status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)) }
      if (!/^Bearer nord_(test|live)_fake[0-9]*$/.test(req.headers.authorization ?? '')) {
        return send(401, { code: 'error.auth.invalid', error: 'Invalid API key' })
      }
      switch (url.pathname) {
        case '/api/v1/mcp/usage':
          res.statusCode = 204
          return res.end()
        case '/api/v1/usage':
          return send(200, { account: 'Fake BV', plan: 'TEAM' })
        case '/api/validate':
          return send(200, report(!body.includes('MISSING_NUMBER')))
        case '/api/v1/participants/verify':
          return send(200, { address: url.searchParams.get('address'), registered: true })
        case '/api/gln-lookup':
          return send(200, { gln: url.searchParams.get('gln'), validCheckDigit: true, registered: true, company: 'Demo BV' })
        case '/api/generate':
          return send(200, { xml: '<Invoice>generated</Invoice>', readyToSend: true, validation: report(true) })
        case '/api/v1/extract':
          return send(200, { invoiceNumber: 'F-1', issueDate: '2026-12-01', lines: [], lowConfidence: ['dueDate'] })
        case '/api/vat/check':
          return send(200, { valid: true, countryCode: url.searchParams.get('country'), vatNumber: url.searchParams.get('number'), name: 'Demo BV', address: null })
        case '/api/v1/shipments':
          return send(200, [{ id: 's1', jobId: 'j1', fileName: 'a.xml', invoiceNumber: 'F-1', receiver: '0106:12345678', status: 'DELIVERED', detail: null, deliveredEmail: null, senderName: 'internal', issueDate: '2026-12-01', createdAt: '2026-12-01T10:00:00Z' }])
        case '/api/v1/sender-profiles':
          return send(200, state.noCompanies ? [] : [
            { configured: true, id: 'p1', isDefault: true, name: 'Seller BV', street: 'Oudegracht 1', city: 'Utrecht', postalCode: '3511AA', countryCode: 'NL', vatNumber: 'NL123456789B01', electronicAddress: '12345678', electronicAddressScheme: '0106', legalRegistrationNumber: '12345678', legalRegistrationScheme: '0106', paymentIban: 'NL91ABNA0417164300', contactName: 'Jan', contactEmail: 'jan@example.com', contactPhone: null },
            { configured: true, id: 'p2', isDefault: false, name: 'Second BV', street: 'Markt 2', city: 'Gouda', postalCode: '2801AA', countryCode: 'NL', vatNumber: null, electronicAddress: '87654321', electronicAddressScheme: '0106', legalRegistrationNumber: null, legalRegistrationScheme: null, paymentIban: null, contactName: null, contactEmail: null, contactPhone: null },
          ])
        case '/api/v1/jobs/j1':
          return send(200, { id: 'j1', status: 'COMPLETED', total: 1, delivered: 1, failed: 0, items: [], rejectedBeforeQueue: [] })
        case '/api/v1/invoices/send': {
          const draft = JSON.parse(body)
          if (draft.invoiceNumber === 'BAD') return send(422, { replayed: false, shipmentId: null, validation: report(false), job: null })
          const key = req.headers['idempotency-key']
          if (key && idempotency.has(key)) return send(200, { replayed: true, shipmentId: 's1', validation: null, job: idempotency.get(key) })
          const job = { id: 'j1', status: 'RUNNING', items: [{ status: 'QUEUED' }] }
          if (key) idempotency.set(key, job)
          return send(200, { replayed: false, shipmentId: 's1', validation: report(true), job })
        }
        default:
          return send(404, { error: 'Not found' })
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
