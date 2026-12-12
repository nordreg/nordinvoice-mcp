import { z } from 'zod'

/** Zod mirror of the SDK's InvoiceDraft, so the assistant sees every field it may fill. */

const contact = z.object({
  name: z.string().min(1),
  phone: z.string().nullish(),
  email: z.string().nullish(),
})

const party = z.object({
  name: z.string().min(1),
  street: z.string().min(1),
  city: z.string().min(1),
  postalCode: z.string().min(1),
  countryCode: z.string().length(2).describe('ISO 3166-1 alpha-2, e.g. NL, DE, BE.'),
  vatNumber: z.string().nullish().describe('Required for the seller, e.g. NL123456789B01.'),
  electronicAddress: z.string().min(1).describe('Peppol identifier without the scheme, e.g. 12345678.'),
  electronicAddressScheme: z
    .string()
    .min(1)
    .describe('Peppol scheme code: 0106 Dutch KvK, 0208 Belgian KBO, 9930 German VAT, 0204 Leitweg-ID, 0088 GLN, EM email.'),
  legalRegistrationNumber: z.string().nullish().describe('KvK/KBO number; Dutch rules want it when the address is VAT-based.'),
  legalRegistrationScheme: z.string().nullish(),
  contact: contact.nullish().describe('Seller contact; XRechnung requires it on domestic German invoices.'),
})

const line = z.object({
  description: z.string().min(1),
  quantity: z.number(),
  unitCode: z.string().min(1).describe('UN/ECE rec 20: C62 piece, HUR hour, DAY day, MON month.'),
  unitPrice: z.number().describe('Net price per unit, excluding VAT.'),
  vatPercent: z.number().describe('e.g. 21, 19, 9, 0.'),
  vatCategory: z
    .string()
    .nullish()
    .describe('S standard (default), Z zero, E exempt, AE reverse charge, K intra-EU, G export, O outside scope.'),
})

export const invoiceDraft = z.object({
  invoiceNumber: z.string().min(1),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').nullish(),
  currency: z.string().length(3).describe('ISO 4217, e.g. EUR.'),
  buyerReference: z.string().min(1).describe("The buyer's order or reference number; for German public buyers the Leitweg-ID."),
  billingReference: z.string().nullish().describe("The corrected invoice's number; needed for credit notes."),
  seller: party,
  buyer: party,
  paymentIban: z.string().nullish(),
  lines: z.array(line).min(1).max(500),
  note: z.string().nullish(),
  fallbackEmail: z.string().nullish().describe('Only used when sending: email delivery if the buyer is not on Peppol.'),
})
