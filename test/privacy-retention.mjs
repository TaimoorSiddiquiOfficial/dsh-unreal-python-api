/**
 * Plugin state must not outlive the note it belongs to, and a ledger must not
 * keep the note text in plaintext. Three facts are proven here:
 *
 * 1. The idempotency ledger stores metadata only, never the block body, and a
 *    replay answers `duplicate` without handing the text back.
 * 2. The `seen` snapshot is bounded: the oldest notes are pruned past the cap.
 * 3. Deleting a note also forgets its `seen` snapshot in one place.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { rememberAppend, replayAppend } from '../lib/idempotency.js'
import { readSeen, writeSeen, forgetSeen } from '../lib/tombstones.js'
import { forgetNoteEverywhere } from '../lib/deletion-marker.js'

async function fresh() {
  const root = await mkdtemp(path.join(tmpdir(), 'upapi-priv-'))
  return root
}

let failed = 0
async function run(name, fn) {
  try {
    await fn()
    console.log(`${name}: OK`)
  } catch (error) {
    failed += 1
    console.error(`${name}: FAILED\n${error?.stack ?? error}`)
  }
}

await run('idempotency ledger keeps no block text', async () => {
  const root = await fresh()
  try {
    const notePath = path.join(root, 'notes.md')
    await rememberAppend(root, 'key-1', {
      path: notePath,
      created: true,
      block: 'SECRET BODY TEXT that must never reach the ledger',
      bytes: 48,
    })
    const ledgerText = await readFile(path.join(root, '.upapi-idempotency.json'), 'utf8')
    assert.equal(ledgerText.includes('SECRET BODY TEXT'), false, 'ledger stores the block text')
    const hit = await replayAppend(root, 'key-1')
    assert.equal(hit.duplicate, true)
    assert.equal(hit.path, notePath)
    assert.equal(hit.created, true)
    assert.equal(hit.bytes, 48)
    assert.equal(hit.block, undefined, 'a replay must not re-serve the block text')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await run('seen snapshot is bounded, oldest notes pruned', async () => {
  const root = await fresh()
  try {
    // 501 notes: the 1 oldest (by `at`) must be pruned past the 500 cap.
    for (let i = 0; i < 501; i += 1) {
      await writeSeen(root, `note-${i}`, { b: 'h' }, 'rh')
    }
    const raw = JSON.parse(await readFile(path.join(root, '.upapi-seen.json'), 'utf8'))
    assert.equal(Object.keys(raw).length, 500, 'the cap did not prune to 500')
    assert.equal('note-0' in raw, false, 'the oldest note was not pruned')
    assert.equal('note-500' in raw, true, 'the newest note was pruned')
    // A pruned note reads back as an empty snapshot, never as the old ids.
    assert.deepEqual(await readSeen(root, 'note-0'), { blocks: {} })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await run('deleting a note forgets its seen snapshot', async () => {
  const root = await fresh()
  try {
    await writeSeen(root, 'noteA', { b1: 'h1' }, 'rh1')
    await writeSeen(root, 'noteB', { b2: 'h2' }, 'rh2')
    const result = await forgetNoteEverywhere(root, 'noteA')
    assert.equal(result.seen, true, 'forgetNoteEverywhere did not report the seen purge')
    assert.deepEqual(await readSeen(root, 'noteA'), { blocks: {} })
    assert.deepEqual((await readSeen(root, 'noteB')).blocks, { b2: 'h2' })
    // forgetSeen is idempotent: a second call reports false and changes nothing.
    assert.equal(await forgetSeen(root, 'noteA'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

if (failed > 0) {
  console.error(`PRIVACY RETENTION FAILED (${failed})`)
  process.exit(1)
}
console.log('PRIVACY RETENTION OK')
