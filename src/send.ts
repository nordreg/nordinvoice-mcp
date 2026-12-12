import { createHash } from 'node:crypto'
import type { z } from 'zod'
import type { invoiceDraft } from './draft.js'

type Draft = z.infer<typeof invoiceDraft>

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100

/** Stable JSON: same draft, same text, whatever order the assistant wrote the keys in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && v !== null)
      .sort(([a], [b]) => a.localeCompare(b))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * The code the user approves. It changes when anything in the draft or profile
 * changes, so an approval can never be reused for a different invoice.
 */
export function confirmationCode(draft: Draft, profile: string): string {
  return createHash('sha256').update(`${profile}|${canonical(draft)}`).digest('hex').slice(0, 8).toUpperCase()
}

/**
 * One invoice number from one seller is one delivery: a repeat, a retry after a
 * timeout or a second approval replays the first send instead of shipping twice.
 */
export function idempotencyKey(draft: Draft): string {
  const seller = `${draft.seller.electronicAddressScheme}:${draft.seller.electronicAddress}`
  return `mcp-${createHash('sha256').update(`${seller}|${draft.invoiceNumber}`).digest('hex').slice(0, 40)}`
}

/** What the user sees before saying yes; totals follow EN 16931 rounding per VAT rate. */
export function preview(draft: Draft, profile: string) {
  const byRate = new Map<number, number>()
  for (const line of draft.lines) {
    byRate.set(line.vatPercent, (byRate.get(line.vatPercent) ?? 0) + round2(line.quantity * line.unitPrice))
  }
  let net = 0
  let vat = 0
  for (const [rate, base] of byRate) {
    net += base
    vat += round2((base * rate) / 100)
  }
  return {
    invoiceNumber: draft.invoiceNumber,
    issueDate: draft.issueDate,
    from: `${draft.seller.name} (${draft.seller.electronicAddressScheme}:${draft.seller.electronicAddress})`,
    to: `${draft.buyer.name}, ${draft.buyer.city} ${draft.buyer.countryCode} (${draft.buyer.electronicAddressScheme}:${draft.buyer.electronicAddress})`,
    lines: draft.lines.length,
    netTotal: `${round2(net).toFixed(2)} ${draft.currency}`,
    vatTotal: `${round2(vat).toFixed(2)} ${draft.currency}`,
    grandTotal: `${round2(net + vat).toFixed(2)} ${draft.currency}`,
    profile,
    ...(draft.fallbackEmail ? { emailFallback: draft.fallbackEmail } : {}),
  }
}
