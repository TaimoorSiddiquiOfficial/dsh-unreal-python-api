// A long audit page or execution envelope must be able to outlive the client's
// quick-call default, and a caller's cancellation must still reach the socket.
//
// The fake server delays only `tools/call`; the handshake stays fast so the test
// measures the deadline it claims to measure.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { AUDIT_SCRIPT_MARKER, createMonolithClient } from '../lib/monolith.js'

const SCRIPT = `${AUDIT_SCRIPT_MARKER}\nprint("{}")`

async function startServer({ delayMs = 0 } = {}) {
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const message = JSON.parse(raw || '{}')
      const answer = (result) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'session-1' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') {
        return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-monolith', version: '1.0.0' } })
      }
      if (message.method === 'notifications/initialized') {
        response.writeHead(202)
        return response.end()
      }
      if (message.method === 'tools/call') {
        const delay = () => answer({ content: [{ type: 'text', text: JSON.stringify({ mode: 'manifest', packages: [] }) }] })
        if (delayMs > 0) setTimeout(delay, delayMs)
        else delay()
        return undefined
      }
      response.writeHead(404)
      response.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise((resolve) => server.close(resolve)) }
}

// 1. A slow call succeeds when the caller hands it a longer deadline than the
//    client default (0.8 s here): this is the 1.27.1 regression.
{
  const server = await startServer({ delayMs: 1200 })
  const client = createMonolithClient({ url: server.url, timeoutMs: 800 })
  const result = await client.runAudit(SCRIPT, { timeoutMs: 5000 })
  assert.equal(result.mode, 'manifest', 'the slow audit page returns its payload when the deadline allows it')
  await server.close()
  console.log('timeouts: a caller deadline longer than the client default is honoured: OK')
}

// 2. Without an override the client default still cuts the call, so the test can
//    fail: an ignored override would make this case hang instead of timing out.
{
  const server = await startServer({ delayMs: 1200 })
  const client = createMonolithClient({ url: server.url, timeoutMs: 800 })
  await assert.rejects(
    () => client.runAudit(SCRIPT),
    (error) => error?.code === 'timeout',
    'the quick-call default still applies when no deadline is passed',
  )
  await server.close()
  console.log('timeouts: the client default still cuts a slow call: OK')
}

// 3. A caller's cancellation reaches the transport through the same options.
{
  const server = await startServer({ delayMs: 1200 })
  const client = createMonolithClient({ url: server.url, timeoutMs: 800 })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 100)
  await assert.rejects(
    () => client.runAudit(SCRIPT, { signal: controller.signal, timeoutMs: 5000 }),
    (error) => error?.code === 'aborted',
    'the caller signal aborts the call',
  )
  await server.close()
  console.log('timeouts: a caller signal aborts the call: OK')
}

console.log('TIMEOUTS OK')
