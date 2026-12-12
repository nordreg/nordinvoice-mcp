#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { NordInvoice } from 'nordinvoice'
import { createServer } from './server.js'

const apiKey = process.env.NORDINVOICE_API_KEY?.trim()
const language = process.env.NORDINVOICE_LANGUAGE
const client = apiKey
  ? new NordInvoice({
      apiKey,
      baseUrl: process.env.NORDINVOICE_BASE_URL || undefined,
      language: language === 'de' || language === 'nl' ? language : 'en',
    })
  : null

// stdout carries the protocol; anything human-readable goes to stderr.
if (!client) console.error('nordinvoice-mcp: NORDINVOICE_API_KEY is not set; tools will explain how to add it.')

await createServer(client, { sandbox: apiKey?.startsWith('nord_test_') ?? false }).connect(new StdioServerTransport())
