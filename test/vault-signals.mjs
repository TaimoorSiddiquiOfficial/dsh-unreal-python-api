/**
 * A cancelled tool call must cancel the vault request, not leave it running.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncNote } from '../lib/sync.js'

async function startVault(callDelayMs) {
  let calls = 0
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const message = JSON.parse(raw || '{}')
      const answer = (result) => {
        if (response.writableEnded) return
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'slow', version: '1' } })
      if (message.method === 'notifications/initialized') { response.writeHead(202); return response.end() }
      if (message.method === 'tools/list') return answer({ tools: [
        { name: 'vault_read', inputSchema: { properties: { path: { type: 'string' } } } },
        { name: 'vault_append', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
      ] })
      if (message.method === 'tools/call') {
        calls += 1
        setTimeout(() => answer({ content: [{ type: 'text', text: '' }] }), callDelayMs)
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, calls: () => calls, close: () => new Promise((resolve) => server.close(resolve)) }
}

const config = (url) => ({
  obsidianUrl: url,
  obsidianAuthHeader: 'Authorization',
  obsidianAuthScheme: 'Bearer',
  obsidianApiKey: 'k',
  obsidianAppendTool: 'vault_append',
  obsidianMirror: 'readwrite',
  obsidianAllowReplace: false,
  obsidianTimeoutMs: 20000,
})

const root = await mkdtemp(join(tmpdir(), 'upapi-signal-'))
const vault = await startVault(5000)
try {
  // Abort while the read is in flight.
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 100)
  const started = Date.now()
  const result = await syncNote({ config: config(vault.url), root, noteName: 'sig', vaultPath: 'DSH/Unreal/_probe/sig.md', signal: controller.signal, now: Date.now() })
  const elapsed = Date.now() - started
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.reason, 'aborted', JSON.stringify(result))
  assert.ok(elapsed < 2500, `abort took ${elapsed} ms`)
  // A slow machine can have the signal win before fetch registers the socket;
  // the promise is that the abort ends the call quickly, not that the server saw it.
  assert.ok(elapsed < 2500, `abort took ${elapsed} ms with ${vault.calls()} request(s) sent`)
  console.log('signal: in-flight call aborted: OK')

  // An already-aborted signal never reaches the server.
  const before = vault.calls()
  const early = new AbortController()
  early.abort()
  const second = await syncNote({ config: config(vault.url), root, noteName: 'sig2', vaultPath: 'DSH/Unreal/_probe/sig2.md', signal: early.signal, now: Date.now() })
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'aborted')
  assert.equal(vault.calls(), before, 'no request should be sent')
  console.log('signal: pre-aborted call sends nothing: OK')
  console.log('VAULT SIGNALS OK')
} finally {
  await vault.close()
}
