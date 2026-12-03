/**
 * The mirror is only useful if it cannot duplicate a block.
 *
 * A fake MCP server stands in for the Obsidian bridge here; the assertions are
 * about behaviour (skip, refuse, never throw), not about the wire format.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { blockMarker, mirrorNote } from '../lib/mirror.js'

const NOTE_PATH = 'DSH/Unreal/alpha-12345678/DSH Knowledge Layer.md'

/** One scripted MCP server; `tools` decides what the mirror may do. */
async function startServer({ tools, noteText = '', failWrites = false, refuseWrites = false, readError = false, missingNote = false, persist = true, calls = [] }) {
  let stored = noteText
  let missing = missingNote
  const sockets = new Set()
  const server = createServer((request, response) => {
    response.setHeader('connection', 'close')
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const message = JSON.parse(raw || '{}')
      calls.push({ method: message.method, params: message.params })
      const answer = (result) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'session-1' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-obsidian', version: '1.0.0' } })
      if (message.method === 'notifications/initialized') {
        response.writeHead(202)
        return response.end()
      }
      if (message.method === 'tools/list') return answer({ tools })
      if (message.method === 'tools/call') {
        const name = message.params?.name
        const path = message.params?.arguments?.path
        if (failWrites && name !== 'vault_read') {
          response.writeHead(500, { 'content-type': 'application/json' })
          return response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'write refused' } }))
        }
        if (name === 'vault_read') {
          if (readError) return answer({ isError: true, content: [{ type: 'text', text: 'EACCES: permission denied' }] })
          if (missing) return answer({ isError: true, content: [{ type: 'text', text: `File not found: ${path}` }] })
          return answer({ content: [{ type: 'text', text: stored }] })
        }
        if (refuseWrites) return answer({ isError: true, content: [{ type: 'text', text: 'Permission denied: the note is read-only' }] })
        if (persist) { stored += `${message.params?.arguments?.content ?? ''}`; missing = false }
        return answer({ content: [{ type: 'text', text: `wrote ${path}` }] })
      }
      response.writeHead(404)
      response.end()
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
    calls,
  }
}

const readWriteTools = [
  { name: 'vault_read', inputSchema: { properties: { path: { type: 'string' } } } },
  { name: 'vault_append', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
]
const createOnlyTools = [
  { name: 'vault_read', inputSchema: { properties: { path: { type: 'string' } } } },
  { name: 'vault_create', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
]
const bothTools = [...readWriteTools, { name: 'vault_write', description: 'Create or overwrite a vault file with the given content.', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } }]
const config = (url, mirror = 'append', appendTool = '') => ({ obsidianUrl: url, obsidianApiKey: 'key-key-key', obsidianAuthHeader: 'Authorization', obsidianAuthScheme: 'Bearer', obsidianVaultPath: 'DSH/Unreal/alpha-12345678', obsidianMirror: mirror, obsidianAppendTool: appendTool, obsidianTimeoutMs: 5000 })
const block = '## 2026-12-01\n\n- a fact\n'
const marker = blockMarker(block)
assert.match(marker, /^<!-- dsh-block:[0-9a-f]{16} -->$/, 'the marker is content-addressed')
assert.equal(blockMarker('x'), blockMarker('x'), 'the same content gets the same marker')
assert.notEqual(blockMarker('x'), blockMarker('y'), 'different content gets a different marker')

// 1. First append writes; the same block again is skipped as already mirrored.
{
  const writes = []
  const server = await startServer({ tools: readWriteTools, noteText: '' })
  const first = await mirrorNote({ config: config(server.url), noteName: 'DSH Knowledge Layer.md', blockText: block })
  assert.equal(first.ok, true, 'the first append succeeds')
  assert.equal(first.skipped, false, 'the first append is not a skip')
  await server.close()
  const second = await startServer({ tools: readWriteTools, noteText: `${marker}\n\n${block}` })
  const again = await mirrorNote({ config: config(second.url), noteName: 'DSH Knowledge Layer.md', blockText: block })
  assert.equal(again.ok, true, 'a repeat is not an error')
  assert.equal(again.skipped, true, 'a repeat is skipped')
  assert.equal(again.reason, 'already-mirrored', 'the skip names its reason')
  assert.equal(second.calls.filter((call) => call.method === 'tools/call' && call.params?.name !== 'vault_read').length, 0, 'nothing was written for a repeat')
  await second.close()
  writes.length = 0
}

// 2. A create-only server is refused: appending blind would duplicate.
{
  const server = await startServer({ tools: createOnlyTools })
  const answer = await mirrorNote({ config: config(server.url), noteName: 'n.md', blockText: block })
  assert.equal(answer.ok, false, 'a create-only server is not used')
  assert.equal(answer.reason, 'capability-unverified', 'the refusal names the missing capability')
  assert.equal(server.calls.filter((call) => call.method === 'tools/call').length, 0, 'no tool was called')
  await server.close()
}

// 3. A write failure is reported, never thrown.
{
  const server = await startServer({ tools: readWriteTools, failWrites: true })
  const answer = await mirrorNote({ config: config(server.url), noteName: 'n.md', blockText: block })
  assert.equal(answer.ok, false, 'a failed write is not success')
  assert.equal(answer.attempted, true, 'the attempt is recorded')
  assert.ok(typeof answer.note === 'string' && answer.note.length > 0, 'the failure carries a message')
  await server.close()
}

// 4. Mirror off means no network at all.
{
  let contacted = false
  const answer = await mirrorNote({
    config: { ...config('http://127.0.0.1:1/mcp'), obsidianMirror: 'off' },
    noteName: 'n.md',
    blockText: block,
    fetchImpl: () => {
      contacted = true
      throw new Error('should not be called')
    },
  })
  assert.equal(answer.attempted, false, 'mirror off never contacts the server')
  assert.equal(answer.reason, 'mirror-off', 'the answer says the mirror is off')
  assert.equal(contacted, false, 'no request left the process')
}


// 5. End to end against a STORING vault: the second append must skip, which only
//    works when the marker travels with the block (the 1.23.3 defect).
{
  const notes = new Map()
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const message = JSON.parse(raw || '{}')
      const send = (result) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') return send({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'store', version: '1' } })
      if (message.method === 'notifications/initialized') { response.writeHead(202); return response.end() }
      if (message.method === 'tools/list') return send({ tools: readWriteTools })
      const { name, arguments: args } = message.params ?? {}
      if (name === 'vault_append') { notes.set(args.path, (notes.get(args.path) ?? '') + String(args.content ?? '')); return send({ content: [{ type: 'text', text: 'ok' }] }) }
      return send({ content: [{ type: 'text', text: notes.get(args.path) ?? '' }] })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/mcp`
  const cfg = config(url)
  const one = await mirrorNote({ config: cfg, noteName: 'gotcha-test', blockText: block })
  const two = await mirrorNote({ config: cfg, noteName: 'gotcha-test', blockText: block })
  const stored = notes.get('DSH/Unreal/alpha-12345678/gotcha-test.md') ?? ''
  assert.equal(one.ok, true, 'the first storing append succeeds')
  assert.equal(two.skipped, true, 'the repeat is skipped against real stored content')
  assert.equal(notes.size, 1, 'one remote note')
  assert.equal((stored.match(/dsh-block:/g) ?? []).length, 1, 'the marker travelled and was written once')
  assert.ok(stored.includes(block), 'the block body travelled')
  await new Promise((r) => server.close(r))
}


// 5. A tool refusal (isError) is a failed mirror, not a finished one.
{
  const server = await startServer({ tools: readWriteTools, refuseWrites: true })
  const answer = await mirrorNote({ config: config(server.url), noteName: 'n.md', blockText: block })
  assert.equal(answer.ok, false, 'an isError write is not success')
  assert.equal(answer.reason, 'append-refused', 'the refusal has its own reason')
  assert.ok(answer.note.includes('Permission denied'), 'the vault message reaches the caller')
  await server.close()
}

// 6. A failed read refuses instead of appending blind.
{
  const server = await startServer({ tools: readWriteTools, readError: true })
  const answer = await mirrorNote({ config: config(server.url), noteName: 'n.md', blockText: block })
  assert.equal(answer.ok, false)
  assert.equal(answer.reason, 'remote-read-failed')
  assert.equal(server.calls.filter((call) => call.method === 'tools/call' && call.params?.name !== 'vault_read').length, 0, 'no write after a failed read')
  await server.close()
}

// 7. A note the vault does not have yet is still a first mirror.
{
  const server = await startServer({ tools: readWriteTools, missingNote: true })
  const answer = await mirrorNote({ config: config(server.url), noteName: 'n.md', blockText: block })
  assert.equal(answer.ok, true, 'a missing note is created by the first append')
  assert.equal(server.calls.filter((call) => call.method === 'tools/call' && call.params?.name !== 'vault_read').length, 1, 'exactly one write')
  await server.close()
}


// 8. The operator's exact tool name is used, even when writable tools come first.
{
  const server = await startServer({ tools: bothTools })
  const answer = await mirrorNote({ config: config(server.url, 'append', 'vault_append'), noteName: 'n.md', blockText: block })
  assert.equal(answer.ok, true, 'the exact configured append tool is trusted')
  assert.equal(answer.tool, 'vault_append', 'the configured tool is the one called')
  assert.equal(server.calls.filter((call) => call.method === 'tools/call' && call.params?.name === 'vault_append').length, 1, 'vault_append received the write')
  await server.close()
}

// 9. A replace-only configured tool is refused; a mirror never replaces.
{
  const server = await startServer({ tools: bothTools })
  const answer = await mirrorNote({ config: config(server.url, 'append', 'vault_write'), noteName: 'n.md', blockText: block })
  assert.equal(answer.ok, false)
  assert.equal(answer.reason, 'replace-not-allowed')
  assert.equal(server.calls.filter((call) => call.method === 'tools/call' && call.params?.name !== 'vault_read').length, 0, 'no write was attempted')
  await server.close()
}

// 10. A configured name the vault does not offer is refused, never guessed.
{
  const server = await startServer({ tools: readWriteTools })
  const answer = await mirrorNote({ config: config(server.url, 'append', 'vault_nope'), noteName: 'n.md', blockText: block })
  assert.equal(answer.ok, false)
  assert.equal(answer.reason, 'capability-unverified')
  assert.match(answer.note, /vault_nope/)
  await server.close()
}

// 11. A vault that answers success and stores nothing is not a success: the
//     marker must be read back before the block counts as mirrored.
{
  const server = await startServer({ tools: readWriteTools, persist: false })
  const answer = await mirrorNote({ config: config(server.url), noteName: 'n.md', blockText: block })
  assert.equal(answer.ok, false, 'a write the vault did not keep is not reported as done')
  assert.equal(answer.reason, 'unverified', 'the refusal names the read-back check')
  await server.close()
}

// 12. A cleartext URL is refused before any request, so the key never leaves
//     the machine in the clear.
{
  let calls = 0
  const answer = await mirrorNote({
    config: config('http://vault.example.com/mcp'),
    noteName: 'n.md',
    blockText: block,
    fetchImpl: async () => { calls += 1; throw new Error('must not be called') },
  })
  assert.equal(answer.ok, false)
  assert.equal(answer.reason, 'config', 'the URL rule is a configuration refusal')
  assert.equal(calls, 0, 'no request was attempted')
}

console.log('MIRROR SMOKE OK')
