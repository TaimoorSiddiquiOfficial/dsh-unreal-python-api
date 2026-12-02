/**
 * Offline tests for the v2 block identity and the reconciliation policy.
 *
 * No vault, no network: this covers the decisions that must hold before a single
 * byte is appended (what imports, what appends, what conflicts, what is legacy),
 * plus the queue and the retry schedule.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'

import {
  blockId,
  contentHash,
  legacyMarkers,
  parseBlocks,
  queuePath,
  readQueue,
  renderBlockV2,
  withNoteLock,
  writeQueue,
} from '../lib/blocks.js'
import { RETRY_DELAYS_MS, advanceRecord, dueRecords, reconcile } from '../lib/sync.js'

function block(text, { id = blockId(), title = 'T' } = {}) {
  return renderBlockV2({ id, title, body: text })
}

// --- identity -----------------------------------------------------------------
const one = block('hello')
const parsedOne = parseBlocks(one)
assert.equal(parsedOne.blocks.length, 1, 'one fence, one block')
assert.match(parsedOne.blocks[0].id, /^[0-9a-f-]{36}$/)
assert.equal(parsedOne.blocks[0].hash, contentHash('T\nhello'))
assert.equal(parsedOne.preamble, '')
console.log('blocks: id and hash round-trip: OK')

// The same text with different whitespace hashes the same; an edit does not.
assert.equal(contentHash('a\r\nb  \n'), contentHash('a\nb'))
assert.notEqual(contentHash('a\nb'), contentHash('a\nc'))
console.log('blocks: hash ignores layout but not content: OK')

// --- reconciliation ----------------------------------------------------------
const sharedId = blockId()
const localOnlyText = block('local only')
const remoteOnlyText = block('remote only')
const local = [
  '# My notes',
  '',
  block('shared', { id: sharedId }),
  '',
  localOnlyText,
  '',
].join('\n')
const remote = [
  'free text the user wrote in Obsidian',
  '',
  block('shared', { id: sharedId }),
  '',
  remoteOnlyText,
  '',
  '<!-- dsh-block:0123456789abcdef -->',
].join('\n')

const plan = reconcile(local, remote)
assert.equal(plan.imported.length, 1, 'remote-only block imports')
assert.match(plan.imported[0].body, /remote only/)
assert.equal(plan.appended.length, 1, 'local-only block appends')
assert.match(plan.appended[0].body, /local only/)
assert.equal(plan.conflicts.length, 0, 'same id and same hash is not a conflict')
assert.ok(plan.unimportedVaultContent > 0, 'free text is counted, not imported')
assert.equal(plan.legacy, 1, 'legacy markers are counted')
console.log('sync: remote-only imports, local-only appends, counts are separate: OK')

// Same id, different text -> a reported variant, never a silent winner.
const variant = renderBlockV2({ id: sharedId, title: 'T', body: 'shared but edited' })
const conflicted = reconcile(local, [block('shared', { id: sharedId }).replace('## T', '## T'), variant].join('\n\n'))
assert.equal(conflicted.conflicts.length, 1)
assert.equal(conflicted.conflicts[0].blockId, sharedId)
assert.equal(conflicted.conflicts[0].hashes.length, 2)
console.log('sync: one id with two texts is one conflict entry: OK')

// A legacy marker must not be mistaken for a v2 pair.
const legacyOnly = reconcile('', '<!-- dsh-block:0123456789abcdef -->\n\ntext')
assert.equal(legacyOnly.imported.length, 0)
assert.equal(legacyOnly.legacy, 1)
console.log('sync: legacy markers are not v2 blocks: OK')

// --- retry schedule ----------------------------------------------------------
assert.deepEqual(RETRY_DELAYS_MS, [60_000, 300_000], 'three attempts mean two delays')
const first = { blockId: 'x', hash: 'h', state: 'pending', attempts: 1, nextAttemptAt: 0 }
const second = advanceRecord(first, 1_000, 'timeout')
assert.equal(second.attempts, 2)
assert.equal(second.state, 'pending')
assert.equal(second.nextAttemptAt, 1_000 + RETRY_DELAYS_MS[0])
const third = advanceRecord(second, 2_000, 'timeout')
assert.equal(third.attempts, 3)
assert.equal(third.nextAttemptAt, 2_000 + RETRY_DELAYS_MS[1])
const dead = advanceRecord(third, 3_000, 'timeout')
assert.equal(dead.state, 'dead')
assert.equal(dueRecords([{ ...second, nextAttemptAt: 0 }], 10).length, 1)
assert.equal(dueRecords([{ ...second, nextAttemptAt: 5_000 }], 10).length, 0)
// A permanent refusal is terminal on its first failure, and a dead record never
// comes back to life: retrying it would repeat the same refusal forever.
const permanent = advanceRecord(first, 1_000, 'tool-error')
assert.equal(permanent.state, 'dead', 'a tool refusal is terminal')
assert.equal(permanent.attempts, 1, 'a terminal record does not accrue attempts')
assert.equal(advanceRecord(dead, 4_000, 'timeout').state, 'dead', 'a dead record stays dead')
console.log('sync: three attempts, two delays, then dead; permanent refusals are terminal: OK')

// --- queue -------------------------------------------------------------------
const root = await mkdtemp(path.join(tmpdir(), 'upapi-sync-'))
try {
  const target = path.join(root, 'Notes', 'A.md')
  const file = queuePath(root, target)
  assert.ok(file.includes('.mirror-queue'), 'queue lives under the knowledge dir')
  await writeQueue(file, [{ blockId: 'a', hash: 'h1', state: 'pending', attempts: 1, nextAttemptAt: 0 }])
  const readBack = await readQueue(file)
  assert.equal(readBack.records.length, 1)
  assert.equal(readBack.quarantined, 0)
  // A partial trailing record is quarantined, never silently dropped.
  await writeFile(file, '{"blockId":"a","hash":"h1","state":"pending"}\n{"blockId":"b"', 'utf8')
  const mixed = await readQueue(file)
  assert.equal(mixed.records.length, 1)
  assert.equal(mixed.quarantined, 1)
  const quarantine = await readFile(file.replace(/\.jsonl$/, '.quarantine.jsonl'), 'utf8')
  assert.match(quarantine, /"blockId":"b"/)
  console.log('queue: valid records kept, partial record quarantined: OK')

  // The lock serialises the whole operation, and a failure does not wedge it.
  const order = []
  await Promise.all([
    withNoteLock(target, async () => {
      order.push('first-start')
      await new Promise((resolve) => setTimeout(resolve, 20))
      order.push('first-end')
      throw new Error('boom')
    }).catch(() => {}),
    withNoteLock(target, async () => {
      order.push('second')
    }),
  ])
  assert.deepEqual(order, ['first-start', 'first-end', 'second'])
  console.log('lock: one note at a time, and a failure does not block the next: OK')
} finally {
  await rm(root, { recursive: true, force: true })
}

console.log('SYNC SMOKE OK')
