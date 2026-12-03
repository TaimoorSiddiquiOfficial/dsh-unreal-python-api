/**
 * The sync write gate: an exact configured name is trusted, and the write mode
 * comes from the tool's own description.
 *
 * A fake MCP server stands in for the vault. The assertions are about behaviour:
 * which tool is chosen, whether one call carries the whole note or just the new
 * block, and what the operator is told when the name is not offered.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'

import { blockId, parseBlocks, queuePath, readQueue, renderBlockV2, writeQueue } from '../lib/blocks.js'
import { appendNote } from '../lib/knowledge.js'
import { redact } from '../lib/mcp-client.js'
import { reconcile, syncNote } from '../lib/sync.js'
import { queuedSyncOptions } from '../lib/queue-scheduler.js'
import { noteTextOf, pickCapabilities, verifyAppendCapability, writeMode } from '../lib/obsidian.js'
import { contentHash } from '../lib/block-format.js'
import { writeSeen } from '../lib/tombstones.js'
import { lockStats } from '../lib/note-lock.js'

/** Tools shaped like the live obsidian-local-rest-api server. */
const APPEND_TOOLS = [
  { name: 'vault_read', description: 'Read a vault file', inputSchema: { properties: { path: { type: 'string' } } } },
  { name: 'vault_append', description: 'Append content to the end of a vault file. Creates the file if it does not already exist.', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
]
const WRITE_TOOLS = [
  { name: 'vault_read', description: 'Read a vault file', inputSchema: { properties: { path: { type: 'string' } } } },
  { name: 'vault_write', description: 'Create or overwrite a vault file with the given content. Text only.', inputSchema: { properties: { path: { type: 'string' }, content: { type: 'string' } } } },
]
const BOTH_TOOLS = [...WRITE_TOOLS, APPEND_TOOLS[1]]

async function startServer({ tools, noteText = '', wrapJson = false, missingNote = false, failWrite = false, rpcWrite = false, readError = false, mutateAfterRead = null, persist = true }) {
  let currentNote = noteText
  let missing = missingNote
  let reads = 0
  const writes = []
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
      if (message.method === 'tools/list') return answer({ tools })
      if (message.method === 'tools/call') {
        const name = message.params?.name
        const args = message.params?.arguments ?? {}
        if (name === 'vault_read') {
          if (readError) {
            return answer({ isError: true, content: [{ type: 'text', text: 'EACCES: permission denied' }] })
          }
          if (missing) {
            return answer({ isError: true, content: [{ type: 'text', text: `File not found: ${args.path}` }] })
          }
          const text = wrapJson ? JSON.stringify({ path: args.path, content: currentNote, tags: [], stat: { size: currentNote.length } }) : currentNote
          reads += 1
          if (mutateAfterRead !== null && reads === 1) currentNote = mutateAfterRead
          return answer({ content: [{ type: 'text', text }] })
        }
        writes.push({ name, args })
        if (rpcWrite) {
          response.writeHead(200, { 'content-type': 'application/json' })
          return response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'temporary vault failure' } }))
        }
        if (failWrite) {
          return answer({ isError: true, content: [{ type: 'text', text: 'Permission denied: the note is read-only' }] })
        }
        if (persist) {
          const content = String(args.content ?? '')
          currentNote = /write|replace|myown/i.test(String(name)) ? content : currentNote + content
          missing = false
        }
        return answer({ content: [{ type: 'text', text: 'OK' }] })
      }
      response.writeHead(404)
      response.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}/mcp`, writes, content: () => currentNote, close: () => new Promise((resolve) => server.close(resolve)) }
}

const config = (url, appendTool, allowReplace = false) => ({
  obsidianUrl: url,
  obsidianApiKey: 'key-key-key',
  obsidianAuthHeader: 'Authorization',
  obsidianAuthScheme: 'Bearer',
  obsidianVaultPath: 'DSH/Unreal/alpha-12345678',
  obsidianMirror: 'readwrite',
  obsidianAppendTool: appendTool,
  obsidianAllowReplace: allowReplace,
  obsidianTimeoutMs: 5000,
})

async function run({ tools, noteText, appendTool, localText, wrapJson = false, missingNote = false, failWrite = false, rpcWrite = false, readError = false, localTruncated = false, allowReplace = false, mutateAfterRead = null, persist = true, seedRevision = false }) {
  const root = await mkdtemp(path.join(tmpdir(), 'upapi-sync-'))
  if (seedRevision) await writeSeen(root, 'DSH Knowledge Layer', {}, contentHash(noteText))
  const server = await startServer({ tools, noteText, wrapJson, missingNote, failWrite, rpcWrite, readError, mutateAfterRead, persist })
  try {
    const result = await syncNote({
      config: config(server.url, appendTool, allowReplace),
      root,
      noteName: 'DSH Knowledge Layer.md',
      vaultPath: 'DSH/Unreal/alpha-12345678',
      localText,
      localTruncated,
      now: Date.UTC(2026, 11, 2),
    })
    return { result, writes: server.writes, root }
  } finally {
    await server.close()
  }
}

const localId = blockId()
const remoteId = blockId()
const localText = renderBlockV2({ id: localId, title: 'Local', body: 'a local fact' })
const remoteText = ['my own words written in Obsidian', '', renderBlockV2({ id: remoteId, title: 'Remote', body: 'a remote fact' }), ''].join('\n')

// --- the read envelope -------------------------------------------------------
assert.equal(noteTextOf('## plain markdown\n'), '## plain markdown\n', 'plain markdown is the note')
assert.equal(noteTextOf(JSON.stringify({ content: 'the note body' })), 'the note body', 'a JSON envelope is unwrapped')
assert.equal(noteTextOf(JSON.stringify({ tags: [] })), JSON.stringify({ tags: [] }), 'JSON without content stays as it came')
assert.equal(noteTextOf('{ not json'), '{ not json', 'a broken envelope is not swallowed')
console.log('sync: a vault read envelope is unwrapped before block parsing: OK')

// --- pure gate ---------------------------------------------------------------
assert.equal(writeMode({ name: 'vault_write', description: 'Create or overwrite a vault file' }), 'replace', 'an overwrite tool replaces')
assert.equal(writeMode({ name: 'vault_append', description: 'Append content to the end of a file' }), 'append', 'an append tool appends')
assert.equal(writeMode({ name: 'vault_append' }), 'append', 'the name is enough when there is no description')
assert.equal(writeMode({ name: 'note_writer' }), 'replace', 'an unknown writer is treated as a replace, the safe assumption')
{
  const picked = pickCapabilities(BOTH_TOOLS)
  assert.equal(picked.append.tool, 'vault_append', 'the connection report recommends the append-named tool, not vault_write')
  const trusted = verifyAppendCapability(picked.rows, 'vault_write')
  assert.equal(trusted.ok, true, 'the exact configured name is accepted even though its name is not append-like')
  assert.equal(trusted.mode, 'replace', 'and it is written as a replace')
  assert.equal(verifyAppendCapability(picked.rows, 'vault_nope').reason, 'not-offered')
  assert.equal(verifyAppendCapability(picked.rows, '').row?.name, 'vault_append', 'empty auto-detects the append-named tool')
  assert.equal(verifyAppendCapability(pickCapabilities(WRITE_TOOLS).rows, '').reason, 'no-append-tool', 'empty never auto-picks an overwrite tool')
}
console.log('sync gate: exact name trusted, heuristics only when empty: OK')

// --- configured vault_write: one call carries the whole note ----------------
{
  const { result, writes, root } = await run({ tools: BOTH_TOOLS, noteText: remoteText, appendTool: 'vault_write', localText, allowReplace: true, seedRevision: true })
  assert.equal(result.ok, true, 'a trusted exact name passes the gate when replaces are allowed')
  assert.equal(result.writer, 'vault_write')
  assert.equal(result.writeMode, 'replace', 'vault_write is reported as a replace')
  assert.equal(writes.length, 1, 'one replace call, not one per block')
  const content = writes[0].args.content
  assert.ok(content.includes('my own words written in Obsidian'), 'free text already in the vault is preserved')
  assert.ok(content.includes(remoteId), 'the remote-only block is preserved')
  assert.ok(content.includes(localId), 'the local-only block is written')
  assert.equal(result.appended.length, 1, 'the local block counts as appended')
  assert.equal(result.imported.length, 1, 'the remote block was imported before the write')
  const localNote = await readFile(path.join(root, 'DSH Knowledge Layer.md'), 'utf8')
  assert.ok(localNote.includes(remoteId), 'the remote-only block reached the local note')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a configured replace tool is sent the whole note in one call: OK')

// --- configured vault_append: only the new block ----------------------------
{
  const { result, writes, root } = await run({ tools: APPEND_TOOLS, noteText: remoteText, appendTool: 'vault_append', localText })
  assert.equal(result.ok, true)
  assert.equal(result.writeMode, 'append')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].name, 'vault_append')
  const content = writes[0].args.content
  assert.ok(content.includes(localId), 'the new block is written')
  assert.ok(!content.includes('my own words written in Obsidian'), 'an append call does not resend the note')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a configured append tool receives only the new block: OK')

// --- configured name the vault does not offer -------------------------------
{
  const { result, writes, root } = await run({ tools: WRITE_TOOLS, noteText: '', appendTool: 'vault_append', localText })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'capability-unverified')
  assert.match(result.note, /vault_append/, 'the refusal names the configured tool')
  assert.match(result.note, /was not offered/, 'the refusal says the vault does not offer it')
  assert.equal(writes.length, 0, 'nothing is written when the name is not offered')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a name the vault does not offer is still refused, by that name: OK')

// --- configured tool without a path and content pair ------------------------
{
  const tools = [
    { name: 'vault_read', description: 'Read a vault file', inputSchema: { properties: { path: { type: 'string' } } } },
    { name: 'vault_weird', description: 'Move a note', inputSchema: { properties: { path: { type: 'string' }, target: { type: 'string' } } } },
  ]
  const { result, writes, root } = await run({ tools, noteText: '', appendTool: 'vault_weird', localText })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'capability-unverified')
  assert.match(result.note, /no path and content parameter/)
  assert.equal(writes.length, 0)
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a tool that cannot carry path and content is refused: OK')

// --- empty setting: auto-detect, and refuse when only an overwrite exists ---
{
  const auto = await run({ tools: BOTH_TOOLS, noteText: '', appendTool: '', localText })
  assert.equal(auto.result.ok, true, 'an empty setting auto-detects the append-named tool')
  assert.equal(auto.result.writer, 'vault_append')
  await rm(auto.root, { recursive: true, force: true })
  const refused = await run({ tools: WRITE_TOOLS, noteText: '', appendTool: '', localText })
  assert.equal(refused.result.ok, false)
  assert.match(refused.result.note, /set obsidianAppendTool/)
  assert.equal(refused.writes.length, 0, 'an overwrite-only vault is never written to by guesswork')
  await rm(refused.root, { recursive: true, force: true })
}
console.log('sync: an empty setting auto-detects an appender and refuses guesswork: OK')

// --- a JSON read envelope does not corrupt the replace write ----------------
{
  const { result, writes, root } = await run({ tools: BOTH_TOOLS, noteText: remoteText, appendTool: 'vault_write', localText, wrapJson: true, allowReplace: true, seedRevision: true })
  assert.equal(result.ok, true)
  assert.equal(result.imported.length, 1, 'a remote block is found even behind the read envelope')
  assert.equal(writes.length, 1)
  const content = writes[0].args.content
  assert.ok(content.startsWith('my own words written in Obsidian'), 'the replace write starts with the note, not with JSON')
  assert.ok(!content.includes('"frontmatter"') && !content.includes('"stat"'), 'no read envelope leaks into the note')
  assert.ok(content.includes(localId), 'the local block is written')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a JSON read envelope never becomes note text: OK')

// --- a note the vault does not have yet is a first sync, not a failure ------
{
  const local = renderBlockV2({ id: blockId(), title: 'First sync', body: 'this note exists only locally' })
  const first = await run({ tools: APPEND_TOOLS, appendTool: 'vault_append', localText: local, missingNote: true })
  assert.equal(first.result.ok, true, 'a missing remote note is a first sync')
  assert.equal(first.result.appended.length, 1, 'the local block is appended')
  assert.equal(first.writes.length, 1, 'exactly one write reaches the vault')
  assert.equal(first.writes[0].name, 'vault_append')
  await rm(first.root, { recursive: true, force: true })
}
console.log('sync: a note the vault does not have yet is created by the first sync: OK')

// --- a tool refusal (isError) is a failed write, not a success ---------------
{
  const { result, writes, root } = await run({ tools: APPEND_TOOLS, noteText: '', appendTool: 'vault_append', localText, failWrite: true })
  assert.equal(result.ok, false, 'a refused write is not a successful sync')
  assert.equal(result.reason, 'append-refused', 'the refusal has its own reason')
  assert.equal(result.appended.length, 0, 'a refused block is not reported as appended')
  assert.equal(writes.length, 1, 'the write was attempted once')
  const queue = await readQueue(queuePath(root, path.join(root, 'DSH Knowledge Layer.md')))
  assert.equal(queue.records.length, 1, 'the refused block keeps its queue record for retry')
  assert.equal(queue.records[0].blockId, localId, 'the record names the block that did not land')
  assert.equal(queue.records[0].state, 'dead', 'a refusal that cannot be retried is kept as dead, not dropped')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: an isError write is reported as failed and retains its queue record: OK')

// --- the same refusal twice advances one record instead of duplicating it ---
{
  const root = await mkdtemp(path.join(tmpdir(), 'upapi-sync-retry-'))
  const server = await startServer({ tools: APPEND_TOOLS, failWrite: true })
  const options = {
    config: config(server.url, 'vault_append'),
    root,
    noteName: 'DSH Knowledge Layer.md',
    vaultPath: 'DSH/Unreal/alpha-12345678',
    localText,
    now: Date.UTC(2026, 11, 2),
  }
  const first = await syncNote(options)
  const second = await syncNote(options)
  assert.equal(first.ok, false)
  assert.equal(second.ok, false)
  const queue = await readQueue(queuePath(root, path.join(root, 'DSH Knowledge Layer.md')))
  assert.equal(queue.records.length, 1, 'the second failure does not add a second record')
  assert.equal(queue.records[0].attempts, 1, 'a permanent refusal is not retried')
  assert.equal(queue.records[0].state, 'dead', 'a refused write is terminal evidence')
  await server.close()
  await rm(root, { recursive: true, force: true })
}
console.log('sync: repeated refusals keep one terminal record, never duplicate it: OK')

// A retryable failure (JSON-RPC error) is the one case that advances the count.
{
  const { result, root } = await run({ tools: APPEND_TOOLS, noteText: remoteText, appendTool: 'vault_append', localText, rpcWrite: true })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'append-retry-scheduled', 'a transport failure is retryable')
  const queue = await readQueue(queuePath(root, path.join(root, 'DSH Knowledge Layer.md')))
  assert.equal(queue.records.length, 1)
  assert.equal(queue.records[0].state, 'pending', 'a retryable failure stays pending')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a retryable failure stays pending: OK')

// --- a queue record is confirmed by its exact (id, hash) pair, not its id ----
{
  const root = await mkdtemp(path.join(tmpdir(), 'upapi-sync-pair-'))
  const name = 'DSH Knowledge Layer.md'
  const target = path.join(root, name)
  // The vault already holds a *newer* version of this block id; the failed
  // queue record describes an older hash that never landed.
  const block = renderBlockV2({ id: '44444444-4444-4444-8444-444444444444', title: 'Edited later', body: 'the newer text' })
  await writeFile(target, `${block}\n`, 'utf8')
  const server = await startServer({ tools: APPEND_TOOLS, noteText: `${block}\n` })
  const queueFile = queuePath(root, target)
  await writeQueue(queueFile, [{ blockId: 'block-same-id', hash: 'stale-hash-that-never-landed', state: 'dead', attempts: 1, nextAttemptAt: 0, reason: 'append-refused' }])
  const result = await syncNote({ config: config(server.url, 'vault_append'), root, noteName: name, vaultPath: 'DSH/Unreal/alpha-12345678' })
  assert.equal(result.ok, true, 'the sync itself is a no-op success')
  const queue = await readQueue(queueFile)
  assert.equal(queue.records.length, 1, 'the same id with a different hash does not confirm the record')
  assert.equal(queue.records[0].hash, 'stale-hash-that-never-landed', 'the older version keeps its evidence')
  await server.close()
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a queue record needs the exact id and hash to be confirmed: OK')

// --- a failed replace write is also a failed sync ---------------------------
{
  const { result, writes, root } = await run({ tools: BOTH_TOOLS, noteText: remoteText, appendTool: 'vault_write', localText, failWrite: true, allowReplace: true, seedRevision: true })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'append-refused')
  const content = writes[0].args.content
  assert.ok(content.includes(localId), 'the whole-note write was attempted')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a refused replace write is a refused sync: OK')

// --- a truncated local note is refused before any write ---------------------
{
  const { result, writes, root } = await run({ tools: APPEND_TOOLS, noteText: '', appendTool: 'vault_append', localText, localTruncated: true })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'local-note-truncated')
  assert.equal(result.truncated, true, 'the result tells the caller the note was truncated')
  assert.equal(writes.length, 0, 'nothing is written from a partial note')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a truncated local note is refused instead of re-importing its tail: OK')

// --- a remote read error is never treated as an empty note ------------------
{
  const { result, writes, root } = await run({ tools: APPEND_TOOLS, noteText: '', appendTool: 'vault_append', localText, readError: true })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'remote-read-failed')
  assert.equal(writes.length, 0, 'no write happens after a failed read')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a failed read stops the sync instead of writing blind: OK')

// --- an edited block is detected from the text, not the marker --------------
{
  const original = renderBlockV2({ id: blockId(), title: 'Edited', body: 'one fact' })
  const before = parseBlocks(original).blocks[0]
  assert.equal(before.stale, false, 'a freshly rendered block is not stale')
  const edited = original.replace('one fact', 'a different fact')
  const after = parseBlocks(edited).blocks[0]
  assert.equal(after.id, before.id, 'the id survives an edit')
  assert.notEqual(after.hash, before.hash, 'the hash is recomputed from the edited text')
  assert.equal(after.stale, true, 'the marker no longer matches the text')
  const conflicts = reconcile(edited, original).conflicts
  assert.equal(conflicts.length, 1, 'an edited block is a conflict, not a silent match')
  assert.equal(conflicts[0].blockId, before.id)
}
console.log('sync: a hand-edited block is detected as a conflict: OK')

// --- redaction is given the real key ---------------------------------------
{
  assert.equal(redact('the server said sk-live-abcdef is wrong', ['sk-live-abcdef']), 'the server said *** is wrong', 'a real key echoed by the server is redacted')
  assert.equal(redact('short key x', ['x']), 'short key ***', 'even a short key is not printed')
}
console.log('redact: an echoed key never reaches the message: OK')


// --- a whole-note replace is refused unless the operator opted in ----------
{
  const { result, writes, root } = await run({ tools: BOTH_TOOLS, noteText: remoteText, appendTool: 'vault_write', localText, seedRevision: true })
  assert.equal(result.ok, false, 'a replace tool is refused by default')
  assert.equal(result.reason, 'replace-not-fenced', 'the refusal names the missing revision fence')
  assert.match(result.note, /obsidianAllowReplace/)
  assert.equal(writes.length, 0, 'nothing is written without the opt-in')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: a replace tool is refused unless replaces are explicitly allowed: OK')

// --- an edit between the read and the replace stops the write --------------
{
  const edited = `${remoteText}\n\nan edit made in Obsidian after the sync read\n`
  const { result, writes, root } = await run({ tools: BOTH_TOOLS, noteText: remoteText, appendTool: 'vault_write', localText, allowReplace: true, mutateAfterRead: edited, seedRevision: true })
  assert.equal(result.ok, false, 'a note that moved under the sync is not overwritten')
  assert.equal(result.reason, 'remote-changed', 'the refusal names the change')
  assert.equal(writes.length, 0, 'the stale whole-note write never ran')
  const note = await readFile(path.join(root, 'DSH Knowledge Layer.md'), 'utf8')
  assert.ok(note.includes(remoteId), 'the vault block was still imported before the refusal')
  await rm(root, { recursive: true, force: true })
}
console.log('sync: an edit after the read refuses the whole-note replace: OK')

// --- a normal HTML comment is user text, not scraped metadata -------------
{
  const body = 'a fact\n\n<!-- keep my note: > this is mine -->'
  const rendered = renderBlockV2({ id: blockId(), title: 'Comments', body })
  const first = parseBlocks(rendered).blocks[0]
  assert.equal(first.stale, false, 'a user comment does not make a fresh block stale')
  const edited = rendered.replace('this is mine', 'this was edited')
  const second = parseBlocks(edited).blocks[0]
  assert.equal(second.stale, true, 'editing a user comment changes the recomputed hash')
  assert.notEqual(second.hash, first.hash)
}
console.log('sync: user HTML comments are content, not canonicalization noise: OK')


// --- an append and a sync of one note serialise on the same lock -----------
{
  const server = await startServer({ tools: APPEND_TOOLS, noteText: '', persist: true })
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-sync-race-'))
  const name = 'Race.md'
  const target = path.join(root, name)
  const firstId = blockId()
  await writeFile(target, `${renderBlockV2({ id: firstId, title: 'First', body: 'seeded before the race' })}\n`, 'utf8')
  const serverRace = server
  const [appended, synced] = await Promise.all([
    appendNote({ root, name, title: 'During sync', body: 'written while a sync was running' }),
    syncNote({
      config: config(server.url, 'vault_append'),
      root,
      noteName: name,
      vaultPath: 'DSH/Unreal/race-12345678',
      now: Date.now(),
    }),
  ])
  const local = parseBlocks(await readFile(target, 'utf8')).blocks
  assert.equal(local.length, 2, 'the concurrent append and sync left both blocks in the local note')
  assert.equal(appended.created, false, 'the append went into the existing note')
  assert.equal(synced.ok, true, 'the sync still completed')
  const remoteText = server.writes.map((call) => call.args.content ?? '').join('\n')
  const remote = parseBlocks(remoteText).blocks
  assert.ok(remote.length >= 1, 'the sync wrote the note')
  assert.equal(new Set(remote.map((block) => block.id)).size, remote.length, 'no block was written twice')
  assert.ok(remote.every((block) => local.some((entry) => entry.id === block.id)), 'every remote block came from the local note')
  assert.ok(remote.some((block) => block.id === firstId), 'the seeded block reached the vault')
  // A second sync is deterministic: it can only add what the first one missed.
  const again = await syncNote({ config: config(serverRace.url, 'vault_append'), root, noteName: name, vaultPath: 'DSH/Unreal/race-12345678', now: Date.now() })
  assert.equal(again.ok, true, 'the follow-up sync completes')
  const stored = parseBlocks(serverRace.content()).blocks
  assert.equal(stored.length, 2, 'after the race both blocks are in the vault, not one')
  assert.ok(stored.some((block) => block.id === local[1].id), 'the block appended during the sync is not lost')
  await rm(root, { recursive: true, force: true })
  await server.close()
}
console.log('sync: an append and a sync of the same note serialise on the shared lock: OK')

// A vault that accepts the write and stores nothing must not be reported as a
// finished sync; the block's queue record is the evidence that it never landed.
{
  const root = await mkdtemp(path.join(tmpdir(), 'upapi-sync-'))
  await writeFile(path.join(root, 'note.md'), localText)
  const server = await startServer({ tools: APPEND_TOOLS, noteText: remoteText, persist: false })
  try {
    const lying = await syncNote({ config: config(server.url, 'vault_append'), root, noteName: 'note', vaultPath: 'DSH/Unreal/lying-12345678', now: Date.now() })
    assert.equal(lying.ok, false, 'a write the vault did not keep is a failed sync')
    assert.equal(lying.reason, 'remote-acceptance-unverified', 'the failure names the read-back check')
    const { records } = await readQueue(queuePath(root, path.join(root, 'note.md')))
    assert.equal(records.length, 1, 'the unverified block keeps its queue record')
    assert.equal(records[0].state, 'dead', 'an unverified write is not retried forever')
    assert.equal(records[0].reason, 'unverified', 'the record names the read-back refusal')
  } finally {
    await rm(root, { recursive: true, force: true })
    await server.close()
  }
}
console.log('sync: a lying vault leaves a queue record, not a success: OK')

// A cleartext endpoint is refused before any request reaches the network.
{
  let calls = 0
  const refused = await syncNote({
    config: config('http://vault.example.com/mcp', 'vault_append'),
    root: await mkdtemp(path.join(tmpdir(), 'upapi-sync-')),
    noteName: 'note',
    fetchImpl: async () => { calls += 1; throw new Error('must not be called') },
  })
  assert.equal(refused.attempted, false)
  assert.equal(refused.reason, 'config', 'the URL rule is a configuration refusal')
  assert.equal(calls, 0, 'no request was attempted')
}
console.log('sync: a cleartext vault URL is refused before the network: OK')

// The lock maps release their entries once the queued work drains.
await new Promise((resolve) => setTimeout(resolve, 10))
const stats = lockStats()
assert.equal(stats.local, 0, 'no local note lock is left behind')
assert.equal(stats.remote, 0, 'no remote note lock is left behind')
console.log('locks: the maps drain to zero: OK')

// A scheduler retry is built by queuedSyncOptions and handed straight to
// syncNote. The bug was that the options spread the vault settings at the top
// level while syncNote reads them from `config`, so a retry always bailed with
// `mirror-not-readwrite` and the queue never drained. This proves the drain.
{
  const root = await mkdtemp(path.join(tmpdir(), 'upapi-sync-'))
  const note = 'scheduler.md'
  const id = blockId()
  const text = renderBlockV2({ id, title: 'Scheduler', body: 'drained by the queue' })
  await writeFile(path.join(root, note), text)
  const { blocks } = parseBlocks(text)
  await writeQueue(queuePath(root, path.join(root, note)), [{
    blockId: id, hash: blocks[0].hash, note, state: 'pending', attempts: 1, nextAttemptAt: 0, lastError: 'seeded',
  }])
  const server = await startServer({ tools: APPEND_TOOLS })
  try {
    const drained = await syncNote(queuedSyncOptions(config(server.url, 'vault_append'), {
      root, note, vaultPath: 'DSH/Unreal/alpha-12345678', fetchImpl: undefined,
    }))
    assert.equal(drained.ok, true, 'a queued retry drains instead of bailing on the mirror mode')
    assert.deepEqual(drained.appended, [id], 'the block the queue owed is the one appended')
    assert.equal(drained.queued, 0, 'a clean drain reports zero remaining queue records')
    const { records } = await readQueue(queuePath(root, path.join(root, note)))
    assert.equal(records.length, 0, 'the confirmed block leaves no queue record')
  } finally {
    await rm(root, { recursive: true, force: true })
    await server.close()
  }
}
console.log('sync: a queued retry built by queuedSyncOptions drains to the vault: OK')

console.log('SYNC GATE OK')
