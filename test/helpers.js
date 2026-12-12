import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url))

/** Starts the built server exactly as Claude or Cursor would: a child process over stdio. */
export async function connect(env) {
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env: { PATH: process.env.PATH, ...env }, stderr: 'pipe' }))
  return client
}

export const call = (client, name, args = {}) => client.callTool({ name, arguments: args })
export const body = (result) => JSON.parse(result.content[0].text)
export const message = (result) => result.content[0].text

const party = (name) => ({
  name, street: 'Oudegracht 1', city: 'Utrecht', postalCode: '3511AA', countryCode: 'NL',
  vatNumber: 'NL123456789B01', electronicAddress: '12345678', electronicAddressScheme: '0106',
})

export const draft = {
  invoiceNumber: 'F-1', issueDate: '2026-12-12', currency: 'EUR', buyerReference: 'PO-1',
  seller: party('Seller BV'), buyer: party('Buyer BV'),
  lines: [
    { description: 'Work', quantity: 2, unitCode: 'HUR', unitPrice: 50, vatPercent: 21 },
    { description: 'Book', quantity: 1, unitCode: 'C62', unitPrice: 10.05, vatPercent: 9 },
  ],
}
