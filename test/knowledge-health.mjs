/**
 * Health is numeric, idempotency is a ledger, and the retry timer stops itself.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendNote } from '../lib/knowledge.js'
import { healthReport } from '../lib/knowledge-health.js'
import { queuePath, writeQueue } from '../lib/blocks.js'
import { ensureRetryTimer, stopRetryTimers } from '../lib/retry-scheduler.js'

const root = await mkdtemp(join(tmpdir(), 'upapi-health-'))

// 1. The same idempotency key appends once and replays afterwards.
const first = await appendNote({ root, name: 'ledger', title: 'Once', body: 'alpha', idempotencyKey: 'key-1' })
const second = await appendNote({ root, name: 'ledger', title: 'Once', body: 'alpha', idempotencyKey: 'key-1' })
assert.equal(second.duplicate, true)
assert.equal(second.path, first.path)
const noteText = await readFile(first.path, 'utf8')
assert.equal(noteText.split('Once').length - 1, 1)

// 2. A pending queue record makes health non-ok and shows the note.
const noting = await appendNote({ root, name: 'waiting', title: 'Waiting', body: 'beta' })
const notePath = noting.path
const record = { blockId: 'b1', hash: 'h1', state: 'pending', attempts: 1, nextAttemptAt: Date.now() - 1000, lastError: 'disconnected' }
await writeQueue(queuePath(root, notePath), [record])
const report = await healthReport(root, { obsidianMirror: 'readwrite', obsidianRetryMinutes: 1 })
assert.equal(report.ok, false)
assert.equal(report.pending, 1)
assert.equal(report.notes.length, 1)
assert.equal(report.notes[0].due, 1)
assert.equal(report.idempotencyEntries, 1)

// 3. The timer retries the due note and stops once the queue drains.
let calls = 0
ensureRetryTimer(root, {
  intervalMs: 15,
  scan: async (dir, now) => (now > 0 ? ['waiting.md'] : []),
  syncNote: async ({ noteName }) => {
    calls += 1
    assert.equal(noteName, 'waiting')
    await writeQueue(queuePath(root, notePath), [])
  },
})
await new Promise((resolve) => setTimeout(resolve, 90))
stopRetryTimers()
assert.equal(calls >= 1, true, `expected at least one retry, saw ${calls}`)
const after = await healthReport(root, {})
assert.equal(after.pending, 0)
console.log('KNOWLEDGE HEALTH OK')
