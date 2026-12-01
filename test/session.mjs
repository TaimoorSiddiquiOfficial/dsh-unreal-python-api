/**
 * Transport regression: a stateful MCP server issues a session id, and the
 * client must echo it, recover a forgotten session for an idempotent call, and
 * never replay a tool call that may already have run.
 *
 * Run: node test/session.mjs
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { createMcpClient } from '../lib/mcp-client.js'

const seen = { written: 0, initialize: 0, listTools: 0, toolCalls: 0, notifications: [], ids: [] }
let expectedSession = 'S1'
let mismatchId = false

function reply(res, payload, session) {
  res.writeHead(200, {
    'content-type': 'application/json',
    ...(session === undefined ? {} : { 'mcp-session-id': session }),
  })
  res.end(JSON.stringify(payload))
}

const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => {
    body += chunk
  })
  req.on('end', () => {
    const message = JSON.parse(body)
    const session = req.headers['mcp-session-id']
    if (message.method === 'notifications/initialized') {
      seen.notifications.push(session ?? null)
      res.writeHead(202)
      res.end()
      return
    }
    seen.ids.push(message.id)
    if (message.method === 'initialize') {
      seen.initialize += 1
      reply(res, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'fake', version: '1' } } }, expectedSession)
      return
    }
    // Every other method must present the current session id.
    if (session !== expectedSession) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Server not initialized' }, id: null }))
      return
    }
    if (message.method === 'tools/list') {
      seen.listTools += 1
      const id = mismatchId ? message.id + 1 : message.id
      reply(res, { jsonrpc: '2.0', id, result: { tools: [{ name: 'vault_write' }, { name: 'vault_read' }] } })
      return
    }
    if (message.method === 'tools/call') {
      seen.toolCalls += 1
      reply(res, { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } })
      return
    }
    reply(res, { jsonrpc: '2.0', id: message.id, result: {} })
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}/mcp`
const client = createMcpClient({ url, label: 'fake', timeoutMs: 4000 })

try {
  // 1) Handshake, session echo, and the notification carrying the session id.
  const tools = await client.listTools()
  assert.equal(tools.length, 2)
  assert.equal(seen.initialize, 1, 'one initialize for the first call')
  assert.equal(seen.listTools, 1)
  assert.deepEqual(seen.notifications, ['S1'], 'the initialized notification carries the session id')
  console.log('session: the handshake issues an id and every later call echoes it: OK')

  // 2) The server forgets the session: an idempotent call re-handshakes once.
  expectedSession = 'S2'
  const again = await client.listTools()
  assert.equal(again.length, 2)
  assert.equal(seen.initialize, 2, 'exactly one re-handshake')
  assert.equal(seen.listTools, 2, 'the list call is retried once')
  console.log('session: a forgotten session is re-established for an idempotent call: OK')

  // 3) A tool call is NOT replayed; it reports and drops the session.
  expectedSession = 'S3'
  await assert.rejects(
    () => client.callToolResult('vault_write', { path: 'x.md', content: 'y' }),
    (error) => error.code === 'session-expired' && /NOT repeated/.test(error.message),
  )
  assert.equal(seen.toolCalls, 0, 'the tool call never reached the tool path with a stale session')
  console.log('session: a tool call is reported, never replayed, after a session loss: OK')

  // 4) A mismatched response id is a protocol error, not a success.
  const fresh = createMcpClient({ url, label: 'fake', timeoutMs: 4000 })
  await fresh.listTools()
  mismatchId = true
  await assert.rejects(() => fresh.listTools(), (error) => error.code === 'protocol' && /answered id/.test(error.message))
  console.log('session: a response whose id does not match is a protocol error: OK')
} finally {
  server.close()
}

console.log('\nSESSION SMOKE OK')
