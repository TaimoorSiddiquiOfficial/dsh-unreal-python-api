// The explicit queue drain: one call retries due notes in this process, keeps
// the queue honest, and never recreates a note that vanished locally.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { queuePath, readQueue, writeQueue } from '../lib/blocks.js'
import { blockId, renderBlockV2 } from '../lib/block-format.js'
import { retryQueuedNotes } from '../lib/queue-retry.js'
import { syncNote } from '../lib/sync.js'
import { healthReport } from '../lib/knowledge-health.js'

const state = { fail: true, appended: [], content: '' }

function startFakeVault() {
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const id = body.id ?? null
    const reply = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }))
    }
    if (body.method === 'initialize') {
      return reply({ result: { protocolVersion: '2025-06-18', serverInfo: { name: 'fake-vault', version: '1' }, capabilities: { tools: {} } } })
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(204)
      return res.end()
    }
    if (body.method === 'tools/list') {
      return reply({ result: { tools: [
        { name: 'vault_read', description: 'Read a vault file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'vault_append', description: 'Append content to a vault file.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
      ] } })
    }
    if (body.method === 'tools/call') {
      const tool = body.params?.name
      if (tool === 'vault_read') {
        if (state.content === '') return reply({ result: { content: [{ type: 'text', text: 'File not found: V/n.md' }], isError: true } })
        return reply({ result: { content: [{ type: 'text', text: JSON.stringify({ path: 'V/n.md', content: state.content }) }] } })
      }
      if (tool === 'vault_append') {
        if (state.fail) {
          res.writeHead(500, { 'content-type': 'text/plain' })
          return res.end('boom')
        }
        state.appended.push(body.params?.arguments)
        state.content += String(body.params?.arguments?.content ?? '')
        return reply({ result: { content: [{ type: 'text', text: 'ok' }] } })
      }
    }
    return reply({ error: { code: -32601, message: 'method not found' } })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

const server = await startFakeVault()
const port = server.address().port
const config = { obsidianUrl: `http://127.0.0.1:${port}/mcp`, obsidianApiKey: 'k', obsidianVaultPath: 'V', obsidianMirror: 'readwrite', obsidianAppendTool: 'vault_append', obsidianTimeoutMs: 5000 }
const root = await mkdtemp(path.join(tmpdir(), 'upapi-retry-'))
const noteName = 'n.md'

try {
  assert.throws(() => renderBlockV2({ id: 'rt-1', title: 'Retry', body: 'one' }), /a block id must be a UUID/, 'a non-UUID id is refused instead of rendering an unreadable marker')
  const block = renderBlockV2({ id: blockId(), title: 'Retry', body: 'one' })
  await writeFile(path.join(root, noteName), `${block}\n`, 'utf8')
  const first = await syncNote({ config, root, noteName, vaultPath: 'V' })
  assert.equal(first.ok, false, 'the failed append is not a success')
  assert.ok(first.queued >= 1, 'the block waits in the queue')
  const queueFile = queuePath(root, path.join(root, noteName))
  const queued = await readQueue(queueFile)
  assert.equal(queued.records.filter((record) => record.state === 'pending').length, 1, 'one pending record')
  console.log('queue-retry: a failed append leaves a pending record: OK')

  state.fail = false
  const due = Date.now() + 120_000
  const report = await retryQueuedNotes({ root, config, vaultPath: 'V', now: due, sync: (options) => syncNote({ ...options, fetchImpl: undefined }) })
  assert.equal(report.remaining, 1, 'one note was due')
  assert.equal(report.retried, 1, 'the note retried successfully')
  assert.equal(report.rows[0].after, 0, 'the queue is empty after the retry')
  assert.equal(state.appended.length, 1, 'exactly one append reached the vault')
  const drained = await readQueue(queueFile)
  assert.equal(drained.records.filter((record) => record.state === 'pending').length, 0)
  console.log('queue-retry: the explicit drain retries due notes and clears the queue: OK')

  // A queued note that no longer exists is reported, never recreated.
  const missing = 'gone.md'
  await writeQueue(queuePath(root, path.join(root, missing)), [{ blockId: 'g1', hash: 'h1', state: 'pending', attempts: 1, nextAttemptAt: 0, reason: 'disconnected', note: missing }])
  const health = await healthReport(root)
  assert.equal(health.pending, 1, 'a queue whose note was deleted is still counted')
  const second = await retryQueuedNotes({ root, config, vaultPath: 'V', now: due + 1, sync: (options) => syncNote(options) })
  assert.equal(second.missing, 1, 'the missing note is reported')
  assert.equal(second.rows.find((row) => row.note === missing)?.status, 'missing-source')
  await assert.rejects(unlink(path.join(root, missing)), { code: 'ENOENT' })
  await assert.rejects(readQueue, { code: 'ERR_INVALID_ARG_TYPE' })
  console.log('queue-retry: a missing local note is missing-source, not recreated: OK')
} finally {
  await rm(root, { recursive: true, force: true })
  server.close()
}

console.log('QUEUE RETRY OK')
