/**
 * A sync and a mirror of the same vault note must not interleave read → write.
 *
 * The fake vault holds the sync's first read until the mirror has started, so
 * the mirror would read the note before the sync wrote it if the remote lock
 * did not exist. With the lock, the mirror waits and then reads the sync's
 * block, which is exactly the case that used to produce a duplicate.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'

import { blockId, renderBlockV2 } from '../lib/blocks.js'
import { blockMarker, mirrorNote } from '../lib/mirror.js'
import { syncNote } from '../lib/sync.js'

const TOOLS = [
  { name: 'vault_read', description: 'Read a vault file', inputSchema: { properties: { path: { type: 'string' } } } },
  { name: 'vault_append', description: 'Append content to the end of a vault file.', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
]

async function startVault() {
  let note = ''
  let held = false
  let release = () => {}
  let startRead = () => {}
  const started = new Promise((resolve) => (startRead = resolve))
  const gate = new Promise((resolve) => (release = resolve))
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', async () => {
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
      if (message.method === 'tools/list') return answer({ tools: TOOLS })
      if (message.method === 'tools/call') {
        const name = message.params?.name
        const args = message.params?.arguments ?? {}
        if (name === 'vault_read') {
          // Hold the very first read: that is the sync's read, taken under the
          // remote lock. The mirror's read must queue behind it.
          if (!held) {
            held = true
            startRead()
            await gate
          }
          return answer({ content: [{ type: 'text', text: note }] })
        }
        note += String(args.content ?? '')
        return answer({ content: [{ type: 'text', text: 'OK' }] })
      }
      response.writeHead(404)
      response.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    started,
    release,
    content: () => note,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const vault = await startVault()
const root = await mkdtemp(path.join(tmpdir(), 'upapi-sync-mirror-race-'))
const name = 'Race.md'
const target = path.join(root, name)
const localBlock = renderBlockV2({ id: blockId(), title: 'Local', body: 'written before the race' })
await writeFile(target, `${localBlock}\n`, 'utf8')
const mirrorBlock = '## Mirrored\n\n- the mirror runs concurrently with the sync\n'
const base = {
  obsidianUrl: vault.url,
  obsidianApiKey: 'key-1234567890',
  obsidianAuthHeader: 'Authorization',
  obsidianAuthScheme: 'Bearer',
  obsidianVaultPath: 'DSH/Unreal/race-12345678',
  obsidianAppendTool: 'vault_append',
  obsidianTimeoutMs: 5000,
}
// sync owns "readwrite"; the legacy mirror only runs in "append". Both still
// target the same vault note, which is what the remote lock has to serialise.
const syncConfig = { ...base, obsidianMirror: 'readwrite' }
const mirrorConfig = { ...base, obsidianMirror: 'append' }

const sync = syncNote({ config: syncConfig, root, noteName: name, vaultPath: 'DSH/Unreal/race-12345678', now: Date.now() })
const started = await Promise.race([vault.started, new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 5000))])
assert.notEqual(started, 'TIMEOUT', 'the sync reaches its remote read')
let mirrorSettled = false
const mirror = mirrorNote({ config: mirrorConfig, noteName: name, blockText: mirrorBlock, vaultPath: 'DSH/Unreal/race-12345678' }).then((result) => {
  mirrorSettled = true
  return result
})
await new Promise((resolve) => setTimeout(resolve, 100))
assert.equal(mirrorSettled, false, 'the mirror waits for the sync that holds the remote lock')
vault.release()
const [synced, mirrored] = await Promise.all([sync, mirror])

assert.equal(synced.ok, true, 'the sync completes')
assert.equal(mirrored.ok, true, 'the mirror completes after the sync')
const stored = vault.content()
const v2 = stored.match(/<!-- dsh-block:v2 id=/g) ?? []
const legacy = stored.match(/<!-- dsh-block:[0-9a-f]{16} -->/g) ?? []
assert.equal(v2.length, 1, 'the sync block appears exactly once')
assert.equal(legacy.length, 1, 'the mirror block appears exactly once')
assert.equal(legacy[0], blockMarker(mirrorBlock), 'the mirrored marker is the one this block produces')
assert.ok(stored.includes('written before the race'), 'the sync block text is in the note')
const local = await readFile(target, 'utf8')
assert.equal(local.includes('the mirror runs concurrently with the sync'), false, 'the mirror did not import its own block into the note')

await vault.close()
await rm(root, { recursive: true, force: true })
console.log('SYNC MIRROR CONCURRENCY OK')
