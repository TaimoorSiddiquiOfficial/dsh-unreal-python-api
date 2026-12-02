/**
 * Mirror then sync, against one fake vault: the block the mirror wrote must not
 * come back, and the block only the note has must be appended exactly once.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendNote } from '../lib/knowledge.js'
import { mirrorNote } from '../lib/mirror.js'
import { syncNote } from '../lib/sync.js'
import { parseBlocks } from '../lib/block-format.js'

const VAULT_PATH = 'DSH/Unreal/e2e-12345678/e2e.md'

async function startVault({ tools, noteText = '' }) {
  let stored = noteText
  const calls = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const message = JSON.parse(raw || '{}')
      calls.push({ method: message.method, name: message.params?.name, args: message.params?.arguments })
      const answer = (result) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-vault', version: '1.0.0' } })
      if (message.method === 'notifications/initialized') { response.writeHead(202); return response.end() }
      if (message.method === 'tools/list') return answer({ tools })
      if (message.method === 'tools/call') {
        const name = message.params?.name
        const content = message.params?.arguments?.content
        if (name === 'vault_read') {
          return answer({ content: [{ type: 'text', text: JSON.stringify({ path: VAULT_PATH, content: stored, frontmatter: {}, tags: [] }) }] })
        }
        if (name === 'vault_append') {
          stored += String(content ?? '')
          return answer({ content: [{ type: 'text', text: 'appended' }] })
        }
        return answer({ isError: true, content: [{ type: 'text', text: `unexpected tool ${name}` }] })
      }
      response.writeHead(404)
      response.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    text: () => stored,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const TOOLS = [
  { name: 'vault_read', description: 'Read a vault file', inputSchema: { properties: { path: { type: 'string' } } } },
  { name: 'vault_append', description: 'Append content to the end of a vault file', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
]

const vault = await startVault({ tools: TOOLS })
const root = await mkdtemp(join(tmpdir(), 'upapi-vault-e2e-'))
const config = {
  obsidianUrl: vault.url,
  obsidianAuthHeader: 'Authorization',
  obsidianAuthScheme: 'Bearer',
  obsidianApiKey: 'test-key',
  obsidianAppendTool: 'vault_append',
  obsidianAllowReplace: false,
  obsidianTimeoutMs: 5000,
}

try {
  const first = await appendNote({ root, name: 'e2e', title: 'First block', body: 'alpha' })
  const second = await appendNote({ root, name: 'e2e', title: 'Second block', body: 'beta' })

  // 1. The mirror writes only the first block.
  const mirrored = await mirrorNote({
    config: { ...config, obsidianMirror: 'append' },
    noteName: 'e2e',
    blockText: first.block,
    vaultPath: VAULT_PATH,
    fetchImpl: fetch,
  })
  assert.equal(mirrored.ok, true, JSON.stringify(mirrored))
  assert.equal(parseBlocks(vault.text()).blocks.length, 1)

  // 2. Sync sees the mirrored block as known and appends only the second one.
  const localText = await readFile(join(root, 'e2e.md'), 'utf8')
  const localBlocks = parseBlocks(localText).blocks
  assert.equal(localBlocks.length, 2)
  const firstId = localBlocks[0].id
  const secondId = localBlocks[1].id
  assert.equal(first.block.includes(firstId), true)
  const synced = await syncNote({ config: { ...config, obsidianMirror: 'readwrite' }, root, noteName: 'e2e', vaultPath: VAULT_PATH, localText, now: Date.now() })
  assert.equal(synced.ok, true, JSON.stringify(synced))
  assert.deepEqual(synced.appended, [secondId])
  assert.deepEqual(synced.imported, [])
  assert.deepEqual(synced.conflicts, [])

  // 3. No duplicate: each block appears once, and a second sync is a no-op.
  const blocks = parseBlocks(vault.text()).blocks
  assert.equal(blocks.length, 2)
  assert.equal(new Set(blocks.map((block) => block.id)).size, 2)
  assert.equal(blocks.filter((block) => block.id === firstId).length, 1)

  const again = await syncNote({ config: { ...config, obsidianMirror: 'readwrite' }, root, noteName: 'e2e', vaultPath: VAULT_PATH, localText, now: Date.now() })
  assert.equal(again.ok, true)
  assert.deepEqual(again.appended, [])
  assert.deepEqual(again.imported, [])
  assert.equal(parseBlocks(vault.text()).blocks.length, 2)

  // 4. The note and the queue stayed consistent.
  assert.match(localText, new RegExp(firstId))
  const queue = await readFile(join(root, '.mirror-queue', 'missing'), 'utf8').catch((error) => error.code)
  assert.equal(queue, 'ENOENT')
  console.log('vault e2e: mirror then sync appends each block once: OK')
} finally {
  await vault.close()
}

console.log('VAULT E2E OK')
