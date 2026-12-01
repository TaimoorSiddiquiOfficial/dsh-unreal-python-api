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
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'

import { blockId, parseBlocks, queuePath, readQueue, renderBlockV2 } from '../lib/blocks.js'
import { redact } from '../lib/mcp-client.js'
import { reconcile, syncNote } from '../lib/sync.js'
import { noteTextOf, pickCapabilities, verifyAppendCapability, writeMode } from '../lib/obsidian.js'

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

async function startServer({ tools, noteText = '', wrapJson = false, missingNote = false, failWrite = false, readError = false }) {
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
          if (missingNote) {
            return answer({ isError: true, content: [{ type: 'text', text: `File not found: ${args.path}` }] })
          }
          const text = wrapJson ? JSON.stringify({ path: args.path, content: noteText, tags: [], stat: { size: noteText.length } }) : noteText
          return answer({ content: [{ type: 'text', text }] })
        }
        writes.push({ name, args })
        if (failWrite) {
          return answer({ isError: true, content: [{ type: 'text', text: 'Permission denied: the note is read-only' }] })
        }
        return answer({ content: [{ type: 'text', text: 'OK' }] })
      }
      response.writeHead(404)
      response.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}/mcp`, writes, close: () => new Promise((resolve) => server.close(resolve)) }
}

const config = (url, appendTool) => ({
  obsidianUrl: url,
  obsidianApiKey: 'key-key-key',
  obsidianAuthHeader: 'Authorization',
  obsidianAuthScheme: 'Bearer',
  obsidianVaultPath: 'DSH/Unreal/alpha-12345678',
  obsidianMirror: 'readwrite',
  obsidianAppendTool: appendTool,
  obsidianTimeoutMs: 5000,
})

async function run({ tools, noteText, appendTool, localText, wrapJson = false, missingNote = false, failWrite = false, readError = false, localTruncated = false }) {
  const root = await mkdtemp(path.join(tmpdir(), 'upapi-sync-'))
  const server = await startServer({ tools, noteText, wrapJson, missingNote, failWrite, readError })
  try {
    const result = await syncNote({
      config: config(server.url, appendTool),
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
  const { result, writes, root } = await run({ tools: BOTH_TOOLS, noteText: remoteText, appendTool: 'vault_write', localText })
  assert.equal(result.ok, true, 'a trusted exact name passes the gate')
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
  const { result, writes, root } = await run({ tools: BOTH_TOOLS, noteText: remoteText, appendTool: 'vault_write', localText, wrapJson: true })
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
  assert.equal(queue.records[0].attempts, 2, 'the attempt count advanced')
  await server.close()
  await rm(root, { recursive: true, force: true })
}
console.log('sync: repeated failures advance one queue record, never duplicate it: OK')

// --- a failed replace write is also a failed sync ---------------------------
{
  const { result, writes, root } = await run({ tools: BOTH_TOOLS, noteText: remoteText, appendTool: 'vault_write', localText, failWrite: true })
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

console.log('SYNC GATE OK')
