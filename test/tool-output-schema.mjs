/**
 * The Host validates a tool result against its output schema and rejects the
 * whole call on an undeclared property. `tombstoned` was returned by the sync
 * action but missing from the schema, so every sync failed after it had already
 * written the queue, the seen snapshot and the remote note. This test drives the
 * registered tool end to end and checks every returned key against the schema it
 * publishes, so the two cannot drift again.
 */

import { isMissingHostPackage } from './support/host-import.mjs'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

let plugin
try {
  plugin = await import('../index.js')
} catch (error) {
  if (!isMissingHostPackage(error)) throw error
  console.log('host packages (@deepseek-ai/*) are not installed here; tool-output test skipped')
  process.exit(0)
}

const NS = 'dsh-unreal-python-api'
const responses = []
function startVault() {
  let note = ''
  const sockets = new Set()
  const server = createServer((request, response) => {
    response.setHeader('connection', 'close')
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const message = JSON.parse(raw || '{}')
      const answer = (result) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } })
      if (message.method === 'notifications/initialized') { response.writeHead(202); return response.end() }
      if (message.method === 'tools/list') {
        return answer({
          tools: [
            { name: 'vault_read', description: 'Read a vault file', inputSchema: { properties: { path: { type: 'string' } } } },
            { name: 'vault_append', description: 'Append content to the end of a vault file.', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
            { name: 'vault_write', description: 'Create or overwrite a vault file.', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
          ],
        })
      }
      if (message.method === 'tools/call') {
        const name = message.params?.name
        const args = message.params?.arguments ?? {}
        if (name === 'vault_read') {
          return answer({ content: [{ type: 'text', text: JSON.stringify({ content: note }) }] })
        }
        responses.push({ name, args })
        note += String(args.content ?? '')
        return answer({ content: [{ type: 'text', text: 'OK' }] })
      }
      response.writeHead(404); response.end()
    })
  })
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    close: async () => { for (const s of sockets) s.destroy(); await new Promise((r) => server.close(r)) },
    get note() { return note },
  })))
}

const vault = await startVault()
const knowledge = await mkdtemp(path.join(tmpdir(), 'upapi-schema-knowledge-'))
const workspace = await mkdtemp(path.join(tmpdir(), 'upapi-schema-workspace-'))
const forms = [{ ns: NS, revision: 1, value: {} }]
const registered = []
const ctx = {
  registered,
  settings: { describe: () => forms },
  tools: { register: (definition) => registered.push(definition) },
  systemPrompt: { section: () => () => {} },
  workingDirectory: { get: () => workspace },
}
plugin.apply(ctx, plugin.Config({
  knowledgeEnabled: true,
  knowledgeDir: knowledge,
  workspaceScopedStorage: false,
  obsidianUrl: vault.url,
  obsidianApiKey: 'key-1234567890',
  obsidianVaultPath: 'DSH/Unreal/schema',
  obsidianMirror: 'readwrite',
  obsidianAppendTool: 'vault_append',
  obsidianTimeoutMs: 5000,
}))

const tool = registered.find((definition) => definition.name === 'unreal_knowledge_note')
assert.ok(tool !== undefined, 'the knowledge tool is registered')
const allowed = new Set(Object.keys(tool.output.schema.properties))

function assertDeclared(label, value) {
  for (const key of Object.keys(value)) {
    assert.ok(allowed.has(key), `${label} returns "${key}", which its output schema does not declare`)
  }
}

try {
  const appended = await tool.execute({ action: 'append', name: 'Contract.md', title: 'Contract', body: 'a block for the schema check' }, { agent: { session: { id: 's1' } } })
  assertDeclared('append', appended)

  const first = await tool.execute({ action: 'sync', name: 'Contract.md' }, { agent: { session: { id: 's1' } } })
  assertDeclared('sync', first)
  assert.equal(first.status, 'ok', `the first sync succeeds: ${JSON.stringify(first.remote)}`)
  assert.ok(Array.isArray(first.tombstoned), 'the schema declares the tombstoned array')

  const noteFile = path.join(knowledge, 'Contract.md')
  const original = await readFile(noteFile, 'utf8')
  assert.match(original, /dsh-block:v2/, 'the local note carries a v2 block')
  await writeFile(noteFile, original.replace(/<!-- dsh-block:v2[\s\S]*$/, ''), 'utf8')

  const second = await tool.execute({ action: 'sync', name: 'Contract.md' }, { agent: { session: { id: 's1' } } })
  assertDeclared('sync after a local delete', second)
  assert.equal(second.tombstoned.length, 1, `the deleted block becomes a tombstone: ${JSON.stringify(second)}`)
  const stored = JSON.parse(await readFile(path.join(knowledge, '.upapi-tombstones.json'), 'utf8'))
  assert.equal(Object.keys(stored).length, 1, 'the tombstone file is written')
  console.log('tool output: every sync field is declared and a local delete produces a tombstone: OK')
} finally {
  await vault.close()
}
