#!/usr/bin/env node
// JSON-RPC stdio bridge for the Open Duet HTTP MCP endpoint.
// Set OPEN_DUET_MCP_URL and OPEN_DUET_MCP_TOKEN in the MCP client environment.

const readline = require('node:readline');

const endpoint = process.env.OPEN_DUET_MCP_URL;
const token = process.env.OPEN_DUET_MCP_TOKEN;

if (!endpoint || !token) {
  process.stderr.write('Set OPEN_DUET_MCP_URL and OPEN_DUET_MCP_TOKEN before starting this bridge.\n');
  process.exit(2);
}

const url = endpoint.endsWith('/api/v1/mcp')
  ? endpoint
  : `${endpoint.replace(/\/+$/, '')}/api/v1/mcp`;

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();

async function forward(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    process.stderr.write('Ignored invalid JSON-RPC input.\n');
    return;
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(120_000),
    });
    if (response.status === 202 || request.id === undefined) return;
    const body = await response.text();
    if (body) process.stdout.write(`${body}\n`);
    else process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: request.id ?? null,
      error: { code: -32603, message: `MCP endpoint returned HTTP ${response.status} without a response body.` },
    })}\n`);
  } catch (error) {
    if (request.id !== undefined) {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32603, message: 'Could not reach the configured MCP endpoint.' },
      })}\n`);
    }
    process.stderr.write(`${error instanceof Error ? error.message : 'MCP request failed.'}\n`);
  }
}

input.on('line', (line) => {
  chain = chain.then(() => forward(line));
});
