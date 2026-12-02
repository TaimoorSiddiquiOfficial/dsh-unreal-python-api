/**
 * Deleting a block locally must stop the vault from bringing it back, until the
 * operator explicitly forgets the tombstone.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendNote } from '../lib/knowledge.js'
import { syncNote } from '../lib/sync.js'
import { readTombstones } from '../lib/tombstones.js'

const VAULT_PATH = 'DSH/Unreal/tomb-12345678/tomb.md'

async function startVault(tools) {
  let stored = ''
  const server = createServer((request, response) => {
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
      if (message.method === 'tools/list') return answer({ tools })
      if (message.method === 'tools/call') {
        const name = message.params?.name
        if (name === 'vault_read') return answer({ content: [{ type: 'text', text: JSON.stringify({ content: stored }) }] })
        if (name === 'vault_append') { stored += String(message.params?.arguments?.content ?? ''); return answer({ content: [{ type: 'text', text: 'ok' }] }) }
        return answer({ isError: true, content: [{ type: 'text', text: 'unexpected' }] })
      }
      response.writeHead(404); response.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, text: () => stored, close: () => new Promise((resolve) => server.close(resolve)) }
}

const TOOLS = [
  { name: 'vault_read', inputSchema: { properties: { path: { type: 'string' } } } },
  { name: 'vault_append', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
]

const root = await mkdtemp(join(tmpdir(), 'upapi-tomb-'))
const vault = await startVault(TOOLS)
const config = {
  obsidianUrl: vault.url,
  obsidianAuthHeader: 'Authorization',
  obsidianAuthScheme: 'Bearer',
  obsidianApiKey: 'k',
  obsidianAppendTool: 'vault_append',
  obsidianMirror: 'readwrite',
  obsidianAllowReplace: false,
  obsidianTimeoutMs: 5000,
}
try {
  const first = await appendNote({ root, name: 'tomb', title: 'Doomed', body: 'will vanish' })
  const one = await syncNote({ config, root, noteName: 'tomb', vaultPath: VAULT_PATH, now: Date.now() })
  assert.equal(one.ok, true, JSON.stringify(one))
  assert.equal(one.appended.length, 1)
  const id = one.appended[0]
  assert.match(vault.text(), new RegExp(id))

  // Delete the block locally; the next sync records a tombstone and imports nothing.
  await writeFile(first.path, '', 'utf8')
  const two = await syncNote({ config, root, noteName: 'tomb', vaultPath: VAULT_PATH, now: Date.now() })
  assert.equal(two.ok, true, JSON.stringify(two))
  assert.deepEqual(two.imported, [])
  assert.deepEqual(two.tombstoned, [id])
  const stones = await readTombstones(root)
  assert.equal(stones[id]?.note, 'tomb')

  // Still blocked on the next sync.
  const three = await syncNote({ config, root, noteName: 'tomb', vaultPath: VAULT_PATH, now: Date.now() })
  assert.deepEqual(three.imported, [])

  // An explicit forget allows the vault copy back in.
  const four = await syncNote({ config, root, noteName: 'tomb', vaultPath: VAULT_PATH, forgetTombstones: true, now: Date.now() })
  assert.deepEqual(four.imported, [id])
  assert.equal((await readFile(first.path, 'utf8')).includes(id), true)
  console.log('TOMBSTONES OK')
} finally {
  await vault.close()
}
