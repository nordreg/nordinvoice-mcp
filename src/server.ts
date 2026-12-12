import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { ApiError, type NordInvoice, type Profile } from 'nordinvoice'
import { z } from 'zod'
import { invoiceDraft } from './draft.js'
import { confirmationCode, idempotencyKey, preview } from './send.js'

export const VERSION = '0.1.1'

const PROFILES = [
  'peppol-invoice',
  'peppol-creditnote',
  'xrechnung-invoice',
  'xrechnung-creditnote',
  'xrechnung-cii',
  'nlcius-invoice',
  'nlcius-creditnote',
  'en16931-invoice',
  'en16931-creditnote',
  'en16931-cii',
  'zugferd-cii',
] as const satisfies readonly Profile[]

/** Upper bound for a file read from disk; the API refuses larger uploads anyway. */
const MAX_FILE_BYTES = 10 * 1024 * 1024
/** Enough findings for the assistant to act on without flooding its context. */
const MAX_ISSUES = 50

const NO_KEY =
  'No NordInvoice API key is configured. Set NORDINVOICE_API_KEY in the MCP server settings ' +
  '(a nord_test_… key from https://nordinvoice.com/dashboard is free and never sends real invoices).'

function text(body: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: body }], ...(isError ? { isError: true } : {}) }
}

function json(value: unknown): CallToolResult {
  return text(JSON.stringify(value, null, 2))
}

/** Turns any failure into a readable tool error instead of a broken protocol message. */
function failure(err: unknown): CallToolResult {
  if (err instanceof ApiError) {
    const code = err.code ? ` (${err.code})` : ''
    return text(`NordInvoice API error ${err.status}${code}: ${err.message}`, true)
  }
  return text(`Error: ${err instanceof Error ? err.message : String(err)}`, true)
}

async function readLocalFile(path: string): Promise<{ content: Uint8Array; filename: string }> {
  const info = await stat(path)
  if (!info.isFile()) throw new Error(`${path} is not a file`)
  if (info.size > MAX_FILE_BYTES) throw new Error(`${path} is larger than 10 MB`)
  return { content: await readFile(path), filename: basename(path) }
}

/**
 * Builds the MCP server. The client is passed in so tests can point it at a
 * fake API; null means no key was configured and every tool says how to fix it.
 */
export function createServer(client: NordInvoice | null, opts: { sandbox?: boolean } = {}): McpServer {
  const sandbox = opts.sandbox ?? false
  const server = new McpServer({ name: 'nordinvoice', version: VERSION })

  const run = async (work: (nord: NordInvoice) => Promise<CallToolResult>): Promise<CallToolResult> => {
    if (!client) return text(NO_KEY, true)
    try {
      return await work(client)
    } catch (err) {
      return failure(err)
    }
  }

  server.registerTool(
    'validate_invoice',
    {
      title: 'Validate an e-invoice',
      description:
        'Checks a UBL or CII e-invoice (XML) against the official rules of a profile: Peppol BIS 3.0, ' +
        'XRechnung, NLCIUS (SI-UBL), EN 16931 or ZUGFeRD. Pass either the XML text or a path to a local ' +
        'XML file. Returns valid/invalid plus each error and warning with its rule id and location. ' +
        'Nothing is sent anywhere; this only checks.',
      inputSchema: {
        xml: z.string().min(1).optional().describe('The invoice XML itself. Use this or file_path.'),
        file_path: z.string().min(1).optional().describe('Absolute path to a local .xml invoice file. Use this or xml.'),
        profile: z
          .enum(PROFILES)
          .default('peppol-invoice')
          .describe('Rule set to check against. Peppol for cross-border B2B, xrechnung for German public buyers, nlcius for Dutch.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ xml, file_path, profile }) =>
      run(async (nord) => {
        if (!xml === !file_path) return text('Give exactly one of xml or file_path.', true)
        const file = file_path ? await readLocalFile(file_path) : { content: xml!, filename: 'invoice.xml' }
        const outcome = await nord.validate.file(file, profile)
        const shown = outcome.issues.slice(0, MAX_ISSUES)
        return json({
          valid: outcome.valid,
          profile: outcome.profileName,
          ruleSetVersion: outcome.ruleSetVersion,
          errorCount: outcome.errorCount,
          warningCount: outcome.warningCount,
          issues: shown,
          ...(outcome.issues.length > shown.length ? { issuesOmitted: outcome.issues.length - shown.length } : {}),
        })
      }),
  )

  server.registerTool(
    'check_peppol_participant',
    {
      title: 'Is this receiver on Peppol?',
      description:
        'Looks up whether a company can receive e-invoices over the Peppol network. The address is ' +
        '"scheme:identifier", for example 0106:12345678 (Dutch KvK), 0208:0123456789 (Belgian KBO), ' +
        '9930:DE123456789 (German VAT), 0088:<GLN> or 9925:BE0123456789 (Belgian VAT).',
      inputSchema: {
        address: z
          .string()
          .regex(/^\d{4}:\S+$/, 'Use scheme:identifier, e.g. 0106:12345678')
          .describe('Peppol participant id as scheme:identifier.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ address }) => run(async (nord) => json(await nord.participants.verify(address))),
  )

  server.registerTool(
    'lookup_gln',
    {
      title: 'Look up a GLN',
      description:
        'Checks a 13-digit GLN (Global Location Number, GS1): whether its check digit is correct, ' +
        'whether it is registered, and which company it belongs to when that is public.',
      inputSchema: {
        gln: z.string().regex(/^\d{13}$/, 'A GLN has exactly 13 digits').describe('The 13-digit GLN.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ gln }) => run(async (nord) => json(await nord.gln(gln))),
  )

  server.registerTool(
    'get_my_companies',
    {
      title: 'My company details',
      description:
        'Returns the seller companies saved in this NordInvoice account, default first, each already ' +
        'shaped as the "seller" of an invoice draft plus its IBAN. Call this before generate_invoice ' +
        'or send_invoice instead of asking the user for their own company details or guessing them. ' +
        'With several companies, ask the user which one invoices. Read-only.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async (nord) => {
        const companies = (await nord.senderProfiles.list()).filter((p) => p.configured !== false && p.name)
        if (companies.length === 0) {
          return text(
            'No company details are saved in this NordInvoice account yet. Ask the user to add them under ' +
              'My company at https://nordinvoice.com/dashboard; do not invent seller details.',
            true,
          )
        }
        return json(
          companies.map((p) => ({
            id: p.id,
            isDefault: p.isDefault,
            seller: {
              name: p.name,
              street: p.street,
              city: p.city,
              postalCode: p.postalCode,
              countryCode: p.countryCode,
              vatNumber: p.vatNumber,
              electronicAddress: p.electronicAddress,
              electronicAddressScheme: p.electronicAddressScheme,
              legalRegistrationNumber: p.legalRegistrationNumber,
              legalRegistrationScheme: p.legalRegistrationScheme,
              ...(p.contactName ? { contact: { name: p.contactName, email: p.contactEmail, phone: p.contactPhone } } : {}),
            },
            paymentIban: p.paymentIban,
          })),
        )
      }),
  )

  server.registerTool(
    'generate_invoice',
    {
      title: 'Generate an e-invoice',
      description:
        'Turns invoice data (seller, buyer, lines) into a valid UBL e-invoice and checks it against the ' +
        'chosen profile in the same step. Use a creditnote profile for a credit note. Returns the ' +
        'validation result and the XML, or saves the XML to output_path. Nothing is sent to the buyer. ' +
        'Take the seller from get_my_companies.',
      inputSchema: {
        draft: invoiceDraft,
        profile: z.enum(PROFILES).default('peppol-invoice'),
        output_path: z
          .string()
          .min(1)
          .optional()
          .describe('Absolute path of a new .xml file to save the invoice to. An existing file is never overwritten.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ draft, profile, output_path }) =>
      run(async (nord) => {
        const result = await nord.generate(draft, profile)
        const validation = {
          valid: result.validation.valid,
          readyToSend: result.readyToSend,
          errorCount: result.validation.errorCount,
          warningCount: result.validation.warningCount,
          issues: result.validation.issues.slice(0, MAX_ISSUES),
        }
        if (output_path && result.xml) {
          try {
            await writeFile(output_path, result.xml, { flag: 'wx' })
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
              return text(`${output_path} already exists; choose a new file name.`, true)
            }
            throw err
          }
          return json({ ...validation, savedTo: output_path })
        }
        return json({ ...validation, xml: result.xml })
      }),
  )

  server.registerTool(
    'extract_invoice',
    {
      title: 'Read an invoice PDF',
      description:
        'Reads a PDF, PNG or JPEG invoice from disk and returns its data (number, dates, buyer, lines) ' +
        'as structured fields, ready to complete and pass to generate_invoice. Fields listed in ' +
        'lowConfidence should be checked with the user. Uses one AI extraction from the plan\'s monthly quota.',
      inputSchema: {
        file_path: z.string().min(1).describe('Absolute path to a local .pdf, .png or .jpg file.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ file_path }) =>
      run(async (nord) => {
        if (!['.pdf', '.png', '.jpg', '.jpeg'].includes(extname(file_path).toLowerCase())) {
          return text('Only .pdf, .png, .jpg and .jpeg files can be read.', true)
        }
        return json(await nord.extract(await readLocalFile(file_path)))
      }),
  )

  server.registerTool(
    'check_vat',
    {
      title: 'Check an EU VAT number',
      description:
        'Checks an EU VAT number against the official VIES register and returns whether it is valid, ' +
        'with the registered company name and address when the country shares them.',
      inputSchema: {
        country_code: z.string().length(2).describe('Two-letter country code, e.g. NL, DE, BE, FR.'),
        vat_number: z.string().min(2).describe('The number, with or without the country prefix.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ country_code, vat_number }) =>
      run(async (nord) => {
        const country = country_code.toUpperCase()
        const number = vat_number.replace(/[\s.-]/g, '').toUpperCase()
        return json(await nord.vat(country, number.startsWith(country) ? number.slice(2) : number))
      }),
  )

  server.registerTool(
    'list_shipments',
    {
      title: 'List sent invoices',
      description:
        'Lists invoices this account has sent, newest first, with their delivery status ' +
        '(QUEUED, SENDING, DELIVERED or REJECTED) and the reason when one was rejected.',
      inputSchema: {
        search: z.string().optional().describe('Free text: invoice number, receiver or file name.'),
        status: z.enum(['QUEUED', 'SENDING', 'DELIVERED', 'REJECTED']).optional(),
        month: z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM').optional(),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ search, status, month, limit }) =>
      run(async (nord) => {
        const rows = await nord.shipments.list({ q: search, status, month, limit })
        return json(
          rows.map((r) => ({
            id: r.id,
            jobId: r.jobId,
            invoiceNumber: r.invoiceNumber,
            receiver: r.receiver,
            status: r.status,
            detail: r.detail,
            deliveredByEmail: r.deliveredEmail,
            issueDate: r.issueDate,
            sentAt: r.createdAt,
          })),
        )
      }),
  )

  server.registerTool(
    'get_send_job',
    {
      title: 'Status of a send',
      description:
        'Shows the outcome of one send (a job id returned when invoices were sent): whether it is still ' +
        'running, and per invoice whether it was delivered or rejected, with the reason.',
      inputSchema: {
        job_id: z.string().min(1),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ job_id }) => run(async (nord) => json(await nord.jobs.get(job_id))),
  )

  server.registerTool(
    'send_invoice',
    {
      title: 'Send an invoice to the buyer',
      description:
        'Delivers an invoice to the buyer over Peppol (or by email when fallbackEmail is set and the ' +
        'buyer is not on Peppol). This really sends. Two steps, always: call it first WITHOUT ' +
        'confirmation_code; it sends nothing and returns a summary plus a code. Show that summary to ' +
        'the user and ask them to approve it. Only after the user clearly says yes, call again with the ' +
        'same draft and that code. Never fill in the code without the user\'s approval in this ' +
        'conversation. Any change to the draft needs a new summary and a new approval. The same ' +
        'invoice number is never delivered twice. If the user asks to send an invoice again, first check ' +
        'list_shipments: when it was already sent, say so and show its status. Do not give it a new number ' +
        'to resend it: a new number is a second, separate invoice the buyer would also have to pay. Only ' +
        'do that when the user explicitly asks for a new invoice, and state that risk in the summary.',
      inputSchema: {
        draft: invoiceDraft,
        profile: z.enum(PROFILES).default('peppol-invoice'),
        confirmation_code: z
          .string()
          .optional()
          .describe('The code from the summary step. Only after the user approved that exact summary.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ draft, profile, confirmation_code }) =>
      run(async (nord) => {
        const code = confirmationCode(draft, profile)
        const summary = preview(draft, profile)
        const mode = sandbox
          ? 'TEST KEY: this goes to the NordInvoice sandbox only; no real buyer receives it.'
          : 'LIVE KEY: the buyer will really receive this invoice.'

        if (!confirmation_code || confirmation_code.trim().toUpperCase() !== code) {
          return json({
            sent: false,
            ...(confirmation_code ? { note: 'The code does not match this draft; it changed since the last summary.' } : {}),
            mode,
            summary,
            confirmationCode: code,
            next: 'Show this summary to the user. Send only if they approve, by calling send_invoice again with confirmation_code.',
          })
        }

        try {
          const result = await nord.invoices.send(draft, { profile, idempotencyKey: idempotencyKey(draft) })
          return json({
            sent: true,
            replayed: result.replayed,
            ...(result.replayed
              ? { note: 'This invoice number was already sent before; nothing new went out. This is the original send.' }
              : {}),
            mode,
            jobId: result.job?.id ?? null,
            shipmentId: result.shipmentId,
            status: result.job?.items?.[0]?.status ?? result.job?.status ?? null,
            next: 'Delivery runs in the background; follow it with get_send_job.',
          })
        } catch (err) {
          if (err instanceof ApiError && err.status === 422) {
            const report = (err.body as { validation?: { errorCount?: number; issues?: unknown[] } } | null)?.validation
            return text(
              JSON.stringify(
                {
                  sent: false,
                  reason: 'The invoice does not pass the rules, so nothing was sent. Fix these and ask the user again.',
                  errorCount: report?.errorCount ?? null,
                  issues: report?.issues?.slice(0, MAX_ISSUES) ?? [],
                },
                null,
                2,
              ),
              true,
            )
          }
          throw err
        }
      }),
  )

  return server
}
