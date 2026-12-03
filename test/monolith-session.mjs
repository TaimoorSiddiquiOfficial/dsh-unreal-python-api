/**
 * Two editor-client regressions, both found by the v1.72.3 audit:
 *
 *   1. Session wedge — the Monolith client called the shared transport's raw
 *      `rpc()` for `tools/call`, which never recovered a lost stateful session:
 *      the cached handshake stayed, every later editor tool failed, and only a
 *      DSH restart cleared it. The client must drop the session and report a
 *      recoverable `session-expired` instead.
 *
 *   2. Cross-tool allowlist — `callReadOnly` checked the flat `READ_ONLY_ACTIONS`
 *      superset, so a mesh read routed through `project_query` was admitted. It
 *      must consult the per-tool set, exactly as the gateway does.
 *
 * Run: node test/monolith-session.mjs
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { createMonolithClient } from '../lib/monolith.js'

// --- A stateful fake Monolith server (mirrors test/session.mjs) ------------
const seen = { initialize: 0, toolCalls: 0 }
let expectedSession = 'S1'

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
      res.writeHead(202)
      res.end()
      return
    }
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
    if (message.method === 'tools/call') {
      seen.toolCalls += 1
      reply(res, { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: '{"ok":true}' }] } })
      return
    }
    reply(res, { jsonrpc: '2.0', id: message.id, result: {} })
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}/mcp`
const client = createMonolithClient({ url, timeoutMs: 2000 })

try {
  // 1) A first call succeeds.
  assert.deepEqual(await client.callTool('project_query', { action: 'get_stats' }), { ok: true })
  assert.equal(seen.initialize, 1, 'one handshake for the first call')
  assert.equal(seen.toolCalls, 1)

  // 2) The server forgets the session: the tool call is reported, never replayed,
  //    and the client drops its cached handshake so the next call re-initialises.
  expectedSession = 'S2'
  await assert.rejects(
    () => client.callTool('project_query', { action: 'get_stats' }),
    (error) => error.name === 'MonolithError' && error.code === 'session-expired' && /NOT repeated/.test(error.message),
  )
  assert.equal(seen.toolCalls, 1, 'the tool call never reached the tool path with a stale session')

  // 3) The next call recovers without a process restart.
  assert.deepEqual(await client.callTool('project_query', { action: 'get_stats' }), { ok: true })
  assert.equal(seen.initialize, 2, 'exactly one re-handshake after the loss')
  assert.equal(seen.toolCalls, 2)
  console.log('monolith-session: a lost session is reported and recovered, never replayed: OK')
} finally {
  server.close()
}

// --- Cross-tool allowlist, no network needed for the refusal ---------------- //
const isolated = createMonolithClient({ url: 'http://127.0.0.1:1/mcp', timeoutMs: 300 })
await assert.rejects(
  () => isolated.callReadOnly('project_query', { action: 'get_mesh_info' }),
  (error) => error.code === 'not-read-only',
)
await assert.rejects(
  () => isolated.callReadOnly('project_query', { action: 'get_stats', params: {} }),
  (error) => error.code !== 'not-read-only', // admitted by the per-tool set, then fails on the dead endpoint
)
console.log('monolith-session: callReadOnly refuses a foreign namespace action, admits its own: OK')

console.log('\nMONOLITH SESSION OK')
