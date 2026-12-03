/**
 * The append action must read the live settings row, not the boot-time copy.
 *
 * The Host loads `config` once; the card and the settings tool change the row
 * afterwards. This drives the registered tool through a fake context and a fake
 * vault, so the assertion is about the call the tool actually makes.
 */

import { isMissingHostPackage } from './support/host-import.mjs'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'

// The plugin entry point imports the Host packages, which are absent on CI.
// The pure row parser is covered by test/obsidian.mjs; this behavioural test
// needs a machine with the Host installed (the live host always has it).
let plugin
try {
  plugin = await import('../index.js')
} catch (error) {
  if (!isMissingHostPackage(error)) throw error
  console.log('host packages (@deepseek-ai/*) are not installed here; live-settings test skipped')
  process.exit(0)
}

const NS = 'dsh-unreal-python-api'

/** One fake MCP vault that records every write. */
async function startVault() {
  const writes = []
  let note = ''
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const message = JSON.parse(raw || '{}')
      const answer = (result) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'session-1' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-vault', version: '1.0.0' } })
      if (message.method === 'notifications/initialized') {
        response.writeHead(202)
        return response.end()
      }
      if (message.method === 'tools/list') {
        return answer({
          tools: [
            { name: 'vault_read', description: 'Read a vault file', inputSchema: { properties: { path: { type: 'string' } } } },
            { name: 'vault_append_a', description: 'Append content to a vault file.', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
            { name: 'vault_append_b', description: 'Append content to a vault file.', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
            { name: 'vault_write', description: 'Create or overwrite a vault file with the given content.', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
          ],
        })
      }
      if (message.method === 'tools/call') {
        const name = message.params?.name
        const args = message.params?.arguments ?? {}
        if (name === 'vault_read') return answer({ content: [{ type: 'text', text: note }] })
        writes.push({ name, args })
        note += String(args.content ?? '')
        return answer({ content: [{ type: 'text', text: 'OK' }] })
      }
      response.writeHead(404)
      response.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, writes, close: () => new Promise((resolve) => server.close(resolve)) }
}

function fakeContext(workspace, forms) {
  const registered = []
  return {
    registered,
    settings: { describe: () => forms },
    tools: { register: (definition) => registered.push(definition) },
    systemPrompt: { section: () => () => {} },
    workingDirectory: { get: () => workspace },
  }
}

const vault = await startVault()
const knowledge = await mkdtemp(path.join(tmpdir(), 'upapi-live-settings-'))
const workspace = await mkdtemp(path.join(tmpdir(), 'upapi-live-workspace-'))
const forms = [{ ns: NS, revision: 1, value: { obsidianMirror: 'off', obsidianAppendTool: '' } }]
const ctx = fakeContext(workspace, forms)
plugin.apply(ctx, plugin.Config({
  knowledgeEnabled: true,
  knowledgeDir: knowledge,
  workspaceScopedStorage: false,
  obsidianUrl: vault.url,
  obsidianApiKey: 'key-1234567890',
  obsidianAuthHeader: 'Authorization',
  obsidianAuthScheme: 'Bearer',
  obsidianVaultPath: 'DSH/Unreal/live',
  obsidianMirror: 'off',
  obsidianAppendTool: '',
  obsidianTimeoutMs: 5000,
}))
const tool = ctx.registered.find((definition) => definition.name === 'unreal_knowledge_note')
assert.ok(tool !== undefined, 'the knowledge tool is registered')

let sequence = 0
async function append(body) {
  sequence += 1
  return tool.execute(
    { action: 'append', name: `Note ${sequence}.md`, body, title: `Block ${sequence}` },
    { agent: { session: { id: 'session-1' } } },
  )
}

// 1. boot: append, live row: off -> no write at all.
forms[0] = { ns: NS, revision: 2, value: { obsidianMirror: 'off', obsidianAppendTool: 'vault_append_a' } }
{
  const before = vault.writes.length
  const result = await append('mirror was turned off after the host started')
  assert.equal(result.remote.reason, 'mirror-off', 'the boot-time append mode is not used')
  assert.equal(vault.writes.length, before, 'no remote write happens for a live "off"')
}
console.log('knowledge: append obeys a live switch from append to off: OK')

// 2. boot: off, live row: append with a configured writer -> that writer runs.
forms[0] = { ns: NS, revision: 3, value: { obsidianMirror: 'append', obsidianAppendTool: 'vault_append_a' } }
{
  const before = vault.writes.length
  const result = await append('mirror was turned on after the host started')
  assert.equal(result.remote.ok, true, `the live append mode mirrors: ${JSON.stringify(result.remote)}`)
  assert.equal(vault.writes.length, before + 1, 'one write reaches the vault')
  assert.equal(vault.writes.at(-1).name, 'vault_append_a', 'the configured writer is used')
}
console.log('knowledge: append obeys a live switch from off to append: OK')

// 3. live row: readwrite -> the legacy mirror stays off for an append.
forms[0] = { ns: NS, revision: 4, value: { obsidianMirror: 'readwrite', obsidianAppendTool: 'vault_append_a' } }
{
  const before = vault.writes.length
  const result = await append('readwrite is a sync mode, not a mirror mode')
  assert.equal(result.remote.reason, 'mirror-off', 'readwrite does not run the legacy mirror')
  assert.equal(vault.writes.length, before, 'no mirror write in readwrite mode')
}
console.log('knowledge: a live switch to readwrite does not run the legacy mirror: OK')

// 4. live writer A -> B: the next append uses B, not the boot-time A.
forms[0] = { ns: NS, revision: 5, value: { obsidianMirror: 'append', obsidianAppendTool: 'vault_append_b' } }
{
  const before = vault.writes.length
  const result = await append('the writer name changed in the card')
  assert.equal(result.remote.ok, true)
  assert.equal(vault.writes.length, before + 1)
  assert.equal(vault.writes.at(-1).name, 'vault_append_b', 'the next append uses the live writer name')
}
console.log('knowledge: append uses a live writer-name change: OK')


// 5. A live "off" stops the tool even though the boot copy was on.
forms[0] = { ns: NS, revision: 6, value: { knowledgeEnabled: false } }
{
  const before = (await readdir(knowledge)).length
  await assert.rejects(() => append('the layer was turned off while the host ran'), /knowledge layer is disabled/)
  assert.equal((await readdir(knowledge)).length, before, 'a live "off" writes nothing')
}
console.log('knowledge: a live disable stops the tool: OK')

// 6. Boot off, live row on with its own directory: the row wins.
const knowledge2 = await mkdtemp(path.join(tmpdir(), 'upapi-live-settings-2-'))
const workspace2 = await mkdtemp(path.join(tmpdir(), 'upapi-live-workspace-2-'))
{
  const forms2 = [{ ns: NS, revision: 1, value: { knowledgeEnabled: true, knowledgeDir: knowledge2 } }]
  const ctx2 = fakeContext(workspace2, forms2)
  plugin.apply(ctx2, plugin.Config({
    knowledgeEnabled: false,
    knowledgeDir: '',
    workspaceScopedStorage: false,
    obsidianUrl: vault.url,
    obsidianApiKey: 'key-1234567890',
    obsidianAuthHeader: 'Authorization',
    obsidianAuthScheme: 'Bearer',
    obsidianVaultPath: 'DSH/Unreal/live2',
    obsidianMirror: 'off',
    obsidianAppendTool: '',
    obsidianTimeoutMs: 5000,
  }))
  const tool2 = ctx2.registered.find((definition) => definition.name === 'unreal_knowledge_note')
  const result = await tool2.execute(
    { action: 'append', name: 'Live.md', body: 'the row switched the layer on', title: 'Live on' },
    { agent: { session: { id: 'session-2' } } },
  )
  assert.equal(result.created, true)
  const files = (await readdir(knowledge2)).filter((name) => name.endsWith('.md'))
  assert.equal(files.length, 1, 'the live directory is used, not the boot default')
}
console.log('knowledge: a live enable and directory win over the boot copy: OK')

await vault.close()
await rm(knowledge, { recursive: true, force: true })
await rm(workspace, { recursive: true, force: true })
await rm(knowledge2, { recursive: true, force: true })
await rm(workspace2, { recursive: true, force: true })
console.log('KNOWLEDGE LIVE SETTINGS OK')
