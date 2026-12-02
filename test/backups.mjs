/**
 * Sync must not overwrite the local note's history: before it appends an
 * imported block, the previous text is snapshotted (five deep).
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendNote } from '../lib/knowledge.js'
import { backupNote } from '../lib/backups.js'
import { syncNote } from '../lib/sync.js'

const VAULT_PATH = 'DSH/Unreal/bak-12345678/bak.md'

async function startVault(tools, noteText) {
  let stored = noteText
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
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, close: () => new Promise((resolve) => server.close(resolve)) }
}

const TOOLS = [
  { name: 'vault_read', inputSchema: { properties: { path: { type: 'string' } } } },
  { name: 'vault_append', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
]

const root = await mkdtemp(join(tmpdir(), 'upapi-backup-'))
const remote = await appendNote({ root: await mkdtemp(join(tmpdir(), 'upapi-remote-')), name: 'remote', title: 'Remote block', body: 'from vault' })
const vault = await startVault(TOOLS, remote.block)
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
  await appendNote({ root, name: 'bak', title: 'Local block', body: 'local' })
  const before = await readFile(join(root, 'bak.md'), 'utf8')
  const result = await syncNote({ config, root, noteName: 'bak', vaultPath: VAULT_PATH, now: Date.now() })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.imported.length, 1)

  const dir = join(root, '.upapi-backups')
  const files = await readdir(dir)
  assert.equal(files.length, 1)
  const snapshot = await readFile(join(dir, files[0]), 'utf8')
  assert.equal(snapshot, before)
  assert.match(snapshot, /Local block/)
  assert.doesNotMatch(snapshot, /Remote block/)

  // Prune: seven snapshots leave the newest five.
  for (let index = 0; index < 7; index += 1) await backupNote(root, 'bak', `v${index}\n`)
  assert.equal((await readdir(dir)).length, 5)
  console.log('BACKUPS OK')
} finally {
  await vault.close()
}
