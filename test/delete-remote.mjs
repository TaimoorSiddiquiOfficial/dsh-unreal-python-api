/**
 * delete-remote is the only path that removes a vault note, and it must be
 * explicit: no confirm, no request; a heuristic tool only when no exact delete
 * tool exists; a missing note reported as missing, not as a failure.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { deleteRemoteNote, findDeleteTool, remoteNotePath } from '../lib/remote-delete.js'

function reply(response, payload) {
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(payload))
}

async function startServer({ tools, onCall }) {
  const calls = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    if (body.method === 'initialize') {
      response.setHeader('mcp-session-id', 'session-1')
      return reply(response, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-vault', version: '1.0.0' } } })
    }
    if (body.method === 'tools/list') return reply(response, { jsonrpc: '2.0', id: body.id, result: { tools } })
    if (body.method === 'tools/call') {
      calls.push(body.params)
      return reply(response, { jsonrpc: '2.0', id: body.id, result: onCall(body.params) })
    }
    return reply(response, { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown method' } })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, calls, close: () => new Promise((resolve) => server.close(resolve)) }
}

const config = (url) => ({
  obsidianUrl: url,
  obsidianApiKey: 'test-key-value',
  obsidianAuthHeader: 'Authorization',
  obsidianAuthScheme: 'Bearer',
  obsidianVaultPath: 'DSH/Unreal/workspace',
  obsidianTimeoutMs: 5000,
})

// Pure helpers first: a note name is a name, not a path.
assert.equal(remoteNotePath('DSH/Unreal', 'note').path, 'DSH/Unreal/note.md')
assert.equal(remoteNotePath('DSH/Unreal', 'note.md').path, 'DSH/Unreal/note.md')
assert.equal(remoteNotePath('DSH/Unreal', '../escape').ok, false)
assert.equal(findDeleteTool([{ name: 'vault_delete', inputSchema: { properties: { path: {} } } }]).parameter, 'path')

// 1. No confirm: nothing leaves the process.
{
  const vault = await startServer({ tools: [{ name: 'vault_delete', inputSchema: { properties: { path: {} } } }], onCall: () => ({ content: [] }) })
  try {
    const result = await deleteRemoteNote({ config: config(vault.url), noteName: 'note', confirm: false })
    assert.equal(result.reason, 'confirmation-required')
    assert.equal(vault.calls.length, 0, 'no remote request without confirm')
    console.log('delete-remote: no confirm, no request: OK')
  } finally { await vault.close() }
}

// 2. A path separator is refused before any request.
{
  const vault = await startServer({ tools: [], onCall: () => ({ content: [] }) })
  try {
    const result = await deleteRemoteNote({ config: config(vault.url), noteName: '../outside', confirm: true })
    assert.equal(result.reason, 'invalid-name')
    assert.equal(vault.calls.length, 0)
    console.log('delete-remote: a path is refused: OK')
  } finally { await vault.close() }
}

// 3. A vault without a delete tool says so and writes nothing.
{
  const vault = await startServer({
    tools: [{ name: 'vault_read', inputSchema: { properties: { path: {} } } }],
    onCall: () => ({ content: [] }),
  })
  try {
    const result = await deleteRemoteNote({ config: config(vault.url), noteName: 'note', confirm: true })
    assert.equal(result.reason, 'no-delete-tool')
    assert.equal(vault.calls.length, 0)
    console.log('delete-remote: a vault without a delete tool is refused: OK')
  } finally { await vault.close() }
}

// 4. The documented name wins over a heuristic one, and the call carries the path.
{
  const vault = await startServer({
    tools: [
      { name: 'vault_remove_tag', inputSchema: { properties: { tag: {} } } },
      { name: 'vault_delete', inputSchema: { properties: { path: {} } } },
    ],
    onCall: () => ({ content: [{ type: 'text', text: 'deleted' }] }),
  })
  try {
    const result = await deleteRemoteNote({ config: config(vault.url), noteName: 'note', confirm: true })
    assert.equal(result.deleted, true)
    assert.equal(result.path, 'DSH/Unreal/workspace/note.md')
    assert.equal(vault.calls.length, 1)
    assert.deepEqual(vault.calls[0], { name: 'vault_delete', arguments: { path: 'DSH/Unreal/workspace/note.md' } })
    console.log('delete-remote: exact tool and path: OK')
  } finally { await vault.close() }
}

// 5. A note that is already gone is reported as missing, not refused.
{
  const vault = await startServer({
    tools: [{ name: 'vault_delete', inputSchema: { properties: { path: {} } } }],
    onCall: () => ({ isError: true, content: [{ type: 'text', text: 'File not found: DSH/Unreal/workspace/note.md' }] }),
  })
  try {
    const result = await deleteRemoteNote({ config: config(vault.url), noteName: 'note', confirm: true })
    assert.equal(result.reason, 'missing')
    assert.equal(result.missing, true)
    assert.equal(result.deleted, false)
    console.log('delete-remote: a missing note is reported as missing: OK')
  } finally { await vault.close() }
}

console.log('DELETE REMOTE OK')
