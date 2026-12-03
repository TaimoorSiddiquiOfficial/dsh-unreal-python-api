/**
 * Status vocabulary, dry runs and refused imports for the knowledge tool.
 *
 * - `dryRun` must be a real plan: it reports what would happen and writes
 *   nothing to the vault, the local note or the queue.
 * - A remote block whose marker hash does not match its own text must not be
 *   imported; it is refused and the sync is `partial`.
 * - A boolean `ok` is not enough: `status`/`code`/`retryable` say whether a
 *   retry can help and whether part of the work already happened.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderBlockV2 } from '../lib/block-format.js'
import { describeKnowledge } from '../lib/knowledge-diagnostics.js'
import { appendStatus, describeQueue, nextActions, syncStatus } from '../lib/knowledge-status.js'
import { syncNote } from '../lib/sync.js'

/** One fake vault with a read and an append tool. */
async function startVault(options = {}) {
  let stored = options.text ?? ''
  const calls = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const message = JSON.parse(raw || '{}')
      const answer = (result) => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's' })
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } })
      if (message.method === 'notifications/initialized') {
        response.writeHead(202)
        return response.end()
      }
      if (message.method === 'tools/list') {
        return answer({
          tools: [
            { name: 'vault_read', description: 'Read a vault file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
            { name: 'vault_append', description: 'Append content to a vault file.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
          ],
        })
      }
      if (message.method === 'tools/call') {
        const name = message.params?.name
        const args = message.params?.arguments ?? {}
        calls.push({ name, args })
        if (name === 'vault_read') {
          if (stored === '') return answer({ isError: true, content: [{ type: 'text', text: 'File not found: probe' }] })
          return answer({ content: [{ type: 'text', text: stored }] })
        }
        if (name === 'vault_append') {
          stored += String(args.content ?? '')
          return answer({ content: [{ type: 'text', text: 'ok' }] })
        }
      }
      response.writeHead(404)
      response.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/mcp`
  return { url, calls, readStored: () => stored, close: () => new Promise((resolve) => server.close(resolve)), setText: (value) => { stored = value } }
}

const config = (url) => ({
  obsidianUrl: url,
  obsidianApiKey: 'test-key',
  obsidianVaultPath: 'vault',
  obsidianMirror: 'readwrite',
  obsidianAppendTool: 'vault_append',
  obsidianAllowReplace: false,
})

// 1. Diagnostics reports the directory, writability and the remote shape
//    without printing the key.
{
  const root = await mkdtemp(join(tmpdir(), 'upapi-diag-'))
  const report = await describeKnowledge({ enabled: true, directory: root, config: config('https://example.test/mcp'), workspaceFolders: true })
  assert.equal(report.exists, true)
  assert.equal(report.writable, true)
  assert.equal(report.vaultUrl, 'https://example.test')
  assert.equal(report.keyStored, true)
  assert.equal(report.pluginVersion, JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version)
  assert.notEqual(report.pluginVersion, '', 'the loaded plugin names its version')
  assert.equal(JSON.stringify(report).includes('test-key'), false, 'the key is never printed')
  const disabled = await describeKnowledge({ enabled: false, directory: join(root, 'missing'), config: config('https://example.test/mcp'), workspaceFolders: false })
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.exists, false)
  console.log('knowledge status: diagnostics is accurate and key-free: OK')
}

// 2. A dry run reports the plan and writes nothing anywhere.
{
  const vault = await startVault()
  const root = await mkdtemp(join(tmpdir(), 'upapi-dry-'))
  const block = renderBlockV2({ id: '11111111-1111-4111-8111-111111111111', title: 'Dry', body: 'plan only' })
  await writeFile(join(root, 'dry.md'), `${block}\n`, 'utf8')
  const result = await syncNote({ config: config(vault.url), root, noteName: 'dry', vaultPath: 'vault', localText: `${block}\n`, dryRun: true })
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.deepEqual(result.would.append, ['11111111-1111-4111-8111-111111111111'])
  assert.deepEqual(result.would.import, [])
  assert.equal(vault.calls.filter((call) => call.name === 'vault_append').length, 0, 'no vault write')
  assert.equal(vault.readStored(), '', 'the vault note is untouched')
  const outcome = syncStatus(result)
  assert.equal(outcome.status, 'ok')
  assert.equal(outcome.code, 'dry-run')
  await vault.close()
  console.log('knowledge status: a dry run plans without writing: OK')
}

// 3. A remote block with a forged hash is refused, not imported.
{
  const vault = await startVault({ text: '<!-- dsh-block:v2 id=22222222-2222-4222-8222-222222222222 hash=deadbeefdeadbeef -->\n# Forged\n\nedited text\n' })
  const root = await mkdtemp(join(tmpdir(), 'upapi-stale-'))
  const result = await syncNote({ config: config(vault.url), root, noteName: 'stale', vaultPath: 'vault', localText: '', dryRun: false })
  assert.equal(result.ok, true)
  assert.deepEqual(result.refused, ['22222222-2222-4222-8222-222222222222'])
  assert.deepEqual(result.imported, [])
  assert.equal(result.staleImports, 1)
  const outcome = syncStatus(result)
  assert.equal(outcome.status, 'partial')
  assert.equal(outcome.code, 'stale-blocks')
  const local = await readFile(join(root, 'stale.md'), 'utf8').catch(() => '')
  assert.equal(local.includes('Forged'), false, 'the forged block never reaches the local note')
  await vault.close()
  console.log('knowledge status: a stale remote block is refused, not imported: OK')
}

// 4. A mirror failure after a local write is partial, and transport failures
//    stay retryable.
{
  assert.deepEqual(appendStatus({ created: true, bytes: 10 }, { attempted: true, ok: false, reason: 'timeout' }), { status: 'partial', code: 'timeout', retryable: true })
  assert.deepEqual(appendStatus({ created: true, bytes: 10 }, { attempted: false, reason: 'mirror-off' }), { status: 'ok', code: 'mirror-off', retryable: false })
  assert.deepEqual(syncStatus({ attempted: true, ok: false, reason: 'timeout' }), { status: 'failed', code: 'timeout', retryable: true })
  assert.deepEqual(syncStatus({ attempted: true, ok: false, reason: 'replace-not-fenced' }), { status: 'failed', code: 'replace-not-fenced', retryable: false })
  assert.deepEqual(syncStatus({ attempted: false, ok: false, reason: 'mirror-not-readwrite' }), { status: 'skipped', code: 'mirror-not-readwrite', retryable: false })
  console.log('knowledge status: partial and retryable are distinct: OK')
}

// 5. Every status carries a concrete next step; unknown codes fall back to a
//    warning that does not promise a retry is safe.
{
  assert.match(nextActions({ status: 'partial', code: 'queued' })[0], /sync.*again/i)
  assert.match(nextActions({ status: 'failed', code: 'auth' })[0], /key/i)
  assert.match(nextActions({ status: 'failed', code: 'local-note-truncated' })[0], /split the note/i)
  assert.match(nextActions({ status: 'failed', code: 'something-new' })[0], /read the note field/i)
  assert.match(nextActions({ status: 'partial', code: 'also-new' })[0], /per-side fields/i)
  console.log('knowledge status: every state names a next step: OK')
}


// 6. The queue is a failure ledger: `due` is advisory, dead records stay
//    visible, and the note never promises a timer that does not exist.
{
  const empty = describeQueue({ records: [], quarantined: 0 }, 1000)
  assert.equal(empty.pending, 0)
  assert.equal(empty.dead, 0)
  assert.match(empty.note, /no failed block/i)

  const report = describeQueue({
    quarantined: 2,
    records: [
      { blockId: 'a', hash: 'h1', state: 'pending', attempts: 2, nextAttemptAt: 500, lastError: 'timeout' },
      { blockId: 'b', hash: 'h2', state: 'pending', attempts: 1, nextAttemptAt: 5000, lastError: 'http 502' },
      { blockId: 'c', hash: 'h3', state: 'dead', attempts: 3, nextAttemptAt: 0, lastError: 'refused' },
    ],
  }, 1000)
  assert.equal(report.pending, 2)
  assert.equal(report.dead, 1)
  assert.equal(report.quarantined, 2)
  assert.equal(report.records[0].due, true)
  assert.equal(report.records[1].due, false)
  assert.equal(report.records[2].due, false)
  assert.equal(report.records[0].attempts, 2)
  assert.match(report.note, /retried by the next sync, not by a timer/i)
  console.log('knowledge status: the queue is described honestly: OK')
}

console.log('KNOWLEDGE STATUS OK')
