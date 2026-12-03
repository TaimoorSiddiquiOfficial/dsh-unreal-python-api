/**
 * A deleted note must stay deleted, and it must not leave its text in plugin
 * state. This drives the same sequence the delete-remote handler runs, then
 * proves the next sync refuses until `allowRecreate` is passed.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { backupNote } from '../lib/backups.js'
import { rememberAppend, replayAppend } from '../lib/idempotency.js'
import { clearDeletion, forgetNoteEverywhere, readDeletion } from '../lib/deletion-marker.js'
import { deleteRemoteNote } from '../lib/remote-delete.js'
import { renderBlockV2 } from '../lib/block-format.js'
import { syncNote } from '../lib/sync.js'

function reply(response, payload) {
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(payload))
}

async function startVault() {
  const notes = new Map()
  let listCalls = 0
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    if (body.method === 'initialize') {
      response.setHeader('mcp-session-id', 'session-1')
      return reply(response, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-vault', version: '1' } } })
    }
    if (body.method === 'tools/list') {
      listCalls += 1
      return reply(response, { jsonrpc: '2.0', id: body.id, result: { tools: [
        { name: 'vault_read', inputSchema: { properties: { path: {} } } },
        { name: 'vault_append', inputSchema: { properties: { path: {}, content: {} } } },
        { name: 'vault_delete', inputSchema: { properties: { path: {} } } },
      ] } })
    }
    if (body.method === 'tools/call') {
      const { name, arguments: args } = body.params
      if (name === 'vault_delete') {
        notes.delete(args.path)
        return reply(response, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'deleted' }] } })
      }
      if (name === 'vault_read') {
        if (!notes.has(args.path)) return reply(response, { jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: `File not found: ${args.path}` }] } })
        return reply(response, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: notes.get(args.path) }] } })
      }
      notes.set(args.path, `${notes.get(args.path) ?? ''}${args.content}`)
      return reply(response, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'appended' }] } })
    }
    return reply(response, { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown method' } })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, notes, calls: () => listCalls, close: () => new Promise((resolve) => server.close(resolve)) }
}

const config = (url) => ({
  obsidianUrl: url,
  obsidianApiKey: 'test-key-value',
  obsidianAuthHeader: 'Authorization',
  obsidianAuthScheme: 'Bearer',
  obsidianVaultPath: 'DSH/Proof',
  obsidianMirror: 'readwrite',
  obsidianTimeoutMs: 5000,
})

const root = await mkdtemp(path.join(tmpdir(), 'upapi-deletion-'))
try {
  const notePath = path.join(root, 'note.md')
  const block = renderBlockV2({ id: '11111111-1111-4111-8111-111111111111', title: 'Kept', body: 'visible', source: null, tags: [] })
  const text = `# Freeform\n\n${block}\n`
  await writeFile(notePath, text)

  // The state a real note accumulates before it is deleted.
  await backupNote(root, 'note', text)
  await backupNote(root, 'note', text)
  await rememberAppend(root, 'append-key-1', { path: notePath, created: true, block, bytes: 1 })
  assert.equal((await replayAppend(root, 'append-key-1'))?.duplicate, true)

  const vault = await startVault()
  try {
    const outcome = await deleteRemoteNote({ config: config(vault.url), noteName: 'note', confirm: true, vaultPath: 'DSH/Proof' })
    assert.equal(outcome.deleted, true)

    const purged = await forgetNoteEverywhere(root, 'note', { path: outcome.path, at: '2026-12-03T00:00:00Z' })
    assert.equal(purged.backups, 2, 'both snapshots are gone')
    assert.deepEqual(await readdir(path.join(root, '.upapi-backups')), [], 'the backup folder holds nothing of this note')
    assert.equal(await replayAppend(root, 'append-key-1'), null, 'the ledger entry is gone')
    const marker = await readDeletion(root, 'note')
    assert.equal(marker.at, '2026-12-03T00:00:00Z')
    console.log('deletion: snapshots and ledger entries are purged, the marker is kept: OK')

    // The next sync refuses before it even creates a vault client.
    const before = vault.calls()
    const refused = await syncNote({ config: config(vault.url), root, noteName: 'note', vaultPath: 'DSH/Proof' })
    assert.equal(refused.reason, 'note-deleted-remotely')
    assert.equal(refused.attempted, false)
    assert.equal(vault.calls(), before, 'a refused sync makes no request')
    console.log('deletion: the next sync refuses to recreate the note: OK')

    // A new block appended after the delete still must not silently recreate it.
    const second = renderBlockV2({ id: '22222222-2222-4222-8222-222222222222', title: 'Later', body: 'second', source: null, tags: [] })
    await writeFile(notePath, `${text}${second}\n`)

    // allowRecreate is the explicit way back.
    const recreated = await syncNote({ config: config(vault.url), root, noteName: 'note', vaultPath: 'DSH/Proof', allowRecreate: true })
    assert.equal(recreated.ok, true)
    assert.equal(recreated.appended.length, 2, 'a deliberate recreate writes every local block, because the vault note is gone')
    assert.equal(await readDeletion(root, 'note'), null, 'the marker is cleared after a successful recreate')
    assert.match(vault.notes.get('DSH/Proof/note.md'), /Kept/)
    assert.match(vault.notes.get('DSH/Proof/note.md'), /second/)
    console.log('deletion: allowRecreate recreates the note and clears the marker: OK')

    assert.equal(await clearDeletion(root, 'note'), false, 'clearing a missing marker is a no-op')
  } finally { await vault.close() }
} finally {
  await rm(root, { recursive: true, force: true })
}

console.log('DELETION DURABILITY OK')
