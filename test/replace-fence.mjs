/**
 * A whole-note replace needs a revision it can compare against. The vault has no
 * compare-and-swap, so the plugin records the remote hash after every sync and
 * refuses a replace when the vault no longer serves that text.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendNote } from '../lib/knowledge.js'
import { syncNote } from '../lib/sync.js'

async function startVault(initial = '', { missing = false } = {}) {
  let stored = initial
  let absent = missing
  let writes = 0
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
      if (message.method === 'tools/list') return answer({ tools: [
        { name: 'vault_read', inputSchema: { properties: { path: { type: 'string' } } } },
        { name: 'vault_write', description: 'Create or overwrite a vault file', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
      ] })
      if (message.method === 'tools/call') {
        const args = message.params?.arguments ?? {}
        if (message.params?.name === 'vault_read') {
          if (absent) return answer({ isError: true, content: [{ type: 'text', text: 'File not found: note.md' }] })
          return answer({ content: [{ type: 'text', text: JSON.stringify({ content: stored }) }] })
        }
        writes += 1
        stored = String(args.content ?? '')
        absent = false
        return answer({ content: [{ type: 'text', text: 'ok' }] })
      }
      response.writeHead(404); response.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    text: () => stored,
    set: (value) => { stored = value },
    writes: () => writes,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const config = (url) => ({
  obsidianUrl: url,
  obsidianAuthHeader: 'Authorization',
  obsidianAuthScheme: 'Bearer',
  obsidianApiKey: 'k',
  obsidianAppendTool: 'vault_write',
  obsidianMirror: 'readwrite',
  obsidianAllowReplace: true,
  obsidianTimeoutMs: 5000,
})

async function freshRoot() {
  return mkdtemp(join(tmpdir(), 'upapi-fence-'))
}

// No recorded revision: a replace is refused before any write.
{
  const root = await freshRoot()
  const vault = await startVault('')
  try {
    await appendNote({ root, name: 'fence', title: 'One', body: 'first' })
    const result = await syncNote({ config: config(vault.url), root, noteName: 'fence', vaultPath: 'DSH/Unreal/_f/fence.md', now: Date.now() })
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.reason, 'replace-unfenced')
    assert.equal(vault.writes(), 0)
    console.log('fence: replace without a recorded revision refused: OK')
  } finally { await vault.close() }
}

// A sync records the revision; an external edit after it blocks the replace.
{
  const root = await freshRoot()
  const vault = await startVault('')
  try {
    const seed = await syncNote({ config: config(vault.url), root, noteName: 'fence2', vaultPath: 'DSH/Unreal/_f/fence2.md', now: Date.now() })
    assert.equal(seed.ok, true, JSON.stringify(seed))
    vault.set('edited in obsidian\n')
    await appendNote({ root, name: 'fence2', title: 'Two', body: 'second' })
    const blocked = await syncNote({ config: config(vault.url), root, noteName: 'fence2', vaultPath: 'DSH/Unreal/_f/fence2.md', now: Date.now() })
    assert.equal(blocked.ok, false, JSON.stringify(blocked))
    assert.equal(blocked.reason, 'remote-changed-since-sync')
    assert.equal(vault.writes(), 0)
    assert.equal(vault.text(), 'edited in obsidian\n')
    console.log('fence: external edit since the last sync blocks the replace: OK')
  } finally { await vault.close() }
}

// Unchanged since the recorded revision: the replace is allowed and recorded.
{
  const root = await freshRoot()
  const vault = await startVault('')
  try {
    const seed = await syncNote({ config: config(vault.url), root, noteName: 'fence3', vaultPath: 'DSH/Unreal/_f/fence3.md', now: Date.now() })
    assert.equal(seed.ok, true, JSON.stringify(seed))
    await appendNote({ root, name: 'fence3', title: 'Three', body: 'third' })
    const replaced = await syncNote({ config: config(vault.url), root, noteName: 'fence3', vaultPath: 'DSH/Unreal/_f/fence3.md', now: Date.now() })
    assert.equal(replaced.ok, true, JSON.stringify(replaced))
    assert.equal(replaced.writeMode, 'replace')
    assert.equal(replaced.appended.length, 1)
    assert.match(vault.text(), /third/)
    assert.equal(vault.writes(), 1)
    console.log('fence: unchanged revision allows the replace: OK')
  } finally { await vault.close() }
}

// A missing remote note has nothing to overwrite: the first replace seeds it.
{
  const root = await freshRoot()
  const vault = await startVault('', { missing: true })
  try {
    await appendNote({ root, name: 'fence4', title: 'First', body: 'seed' })
    const first = await syncNote({ config: config(vault.url), root, noteName: 'fence4', vaultPath: 'DSH/Unreal/_f/fence4.md', now: Date.now() })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.writeMode, 'replace')
    assert.equal(first.appended.length, 1)
    assert.match(vault.text(), /seed/)
    console.log('fence: a missing note is created by the first replace: OK')
  } finally { await vault.close() }
}
console.log('REPLACE FENCE OK')
