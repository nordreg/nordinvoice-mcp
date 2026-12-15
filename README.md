# nordinvoice-mcp

MCP server for [NordInvoice](https://nordinvoice.com). It lets Claude, Cursor and other AI assistants validate e-invoices, look up Peppol receivers, GLNs and VAT numbers, build compliant UBL invoices, and send them, always with your approval first.

## Tools

| Tool | What it does |
|---|---|
| `validate_invoice` | Checks a UBL/CII invoice against Peppol BIS 3.0, XRechnung, NLCIUS, EN 16931 or ZUGFeRD |
| `check_peppol_participant` | Can this company receive invoices over Peppol? |
| `lookup_gln` | Checks a 13-digit GLN and who it belongs to |
| `check_vat` | Checks an EU VAT number against VIES |
| `get_my_companies` | Your saved seller details, so the assistant never guesses them |
| `generate_invoice` | Invoice data in, validated UBL out; nothing is sent |
| `extract_invoice` | Reads a PDF or image invoice into structured data (uses your AI quota) |
| `send_invoice` | Delivers an invoice; two steps, see below |
| `list_shipments` | Invoices you sent, with delivery status |
| `get_send_job` | The outcome of one send |

### Sending is always confirmed

`send_invoice` never sends on the first call. It returns a summary (receiver, number, totals) and a confirmation code. The assistant has to show you that summary and may only send after you say yes. Change anything in the invoice and you need a new approval. The same invoice number is never delivered twice.

With a `nord_test_` key everything goes to the NordInvoice sandbox and no real buyer receives anything.

## Setup

You need an API key from [nordinvoice.com/dashboard](https://nordinvoice.com/dashboard). Start with a free `nord_test_` sandbox key.

There are two ways to connect. Both offer the same ten tools.

### Hosted: nothing to install

Point your assistant at `https://nordinvoice.com/mcp`. Files are passed as content instead of paths (XML text, or a PDF as base64).

Assistants that support sign-in connect with **Sign in with NordInvoice**: you approve the connection on nordinvoice.com, choose test mode (nothing is ever delivered) or live, and there is no key to copy. Disconnect at any time under Dashboard › Overview › API keys.

claude.ai and Claude Desktop: Settings › Connectors › Add custom connector, URL `https://nordinvoice.com/mcp`, then Connect.

Claude Code:

```bash
claude mcp add --transport http nordinvoice https://nordinvoice.com/mcp
```

then run `/mcp` in Claude Code and choose Authenticate.

With an API key instead, sent as a Bearer token. Claude Code:

```bash
claude mcp add --transport http nordinvoice https://nordinvoice.com/mcp --header "Authorization: Bearer nord_test_..."
```

Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "nordinvoice": {
      "url": "https://nordinvoice.com/mcp",
      "headers": { "Authorization": "Bearer nord_test_..." }
    }
  }
}
```

The key (yours, or the one issued when you signed in) is passed to the NordInvoice API on every call and never stored by the MCP server.

### Local: runs on your machine

Needs Node.js 18 or newer. Tools can read and write local files directly.

#### Claude Desktop

Settings → Developer → Edit Config, then add:

```json
{
  "mcpServers": {
    "nordinvoice": {
      "command": "npx",
      "args": ["-y", "nordinvoice-mcp"],
      "env": { "NORDINVOICE_API_KEY": "nord_test_..." }
    }
  }
}
```

Restart Claude Desktop.

#### Claude Code

```bash
claude mcp add nordinvoice --env NORDINVOICE_API_KEY=nord_test_... -- npx -y nordinvoice-mcp
```

#### Cursor

Add the same `mcpServers` block as for Claude Desktop to `~/.cursor/mcp.json`.

## Try it on Glama

[![nordreg/nordinvoice-mcp MCP server](https://glama.ai/mcp/servers/nordreg/nordinvoice-mcp/badges/score.svg)](https://glama.ai/mcp/servers/nordreg/nordinvoice-mcp)

NordInvoice MCP is listed on [Glama](https://glama.ai/mcp/servers/nordreg/nordinvoice-mcp). There you can browse the tools, check the quality score and try the server online with the [MCP Inspector](https://glama.ai/mcp/inspector) before installing anything.

## Try it

- "Is NL005526020B24 a valid VAT number?"
- "Can KvK 42137606 receive Peppol invoices?"
- "Check invoice.xml against XRechnung."
- "Make an invoice to Acme BV for 2 hours of consulting at 50 euro, 21% VAT. Don't send it."

## Settings (local)

| Variable | Default | |
|---|---|---|
| `NORDINVOICE_API_KEY` | (required) | `nord_test_…` or `nord_live_…` |
| `NORDINVOICE_LANGUAGE` | `en` | Language of API messages: `en`, `de` or `nl` |
| `NORDINVOICE_BASE_URL` | `https://nordinvoice.com` | Only for testing against another server |

## License

MIT
