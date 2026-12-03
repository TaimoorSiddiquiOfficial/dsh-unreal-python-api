/**
 * Aggregated knowledge health for a workspace root: which notes still owe the
 * vault a block, what is dead, and how large the idempotency ledger is.
 */

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { queuePath, readQueue } from './blocks.js'

const LEDGER = '.upapi-idempotency.json'
const QUEUE_DIR = '.mirror-queue'

async function noteFiles(root) {
  let entries = []
  try {
    entries = await readdir(root, { recursive: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return entries
    .filter((entry) => entry.endsWith('.md'))
    .filter((entry) => !entry.split(path.sep).some((part) => part === '.mirror-queue' || part === '.upapi-backups'))
    .map((entry) => path.join(root, entry))
}

/** One row per note that has a queue file, pending or not. */
export async function scanQueues(root, now = Date.now()) {
  const rows = []
  for (const note of await noteFiles(root)) {
    const file = queuePath(root, note)
    const { records, quarantined } = await readQueue(file)
    if (records.length === 0 && quarantined === 0) continue
    const pending = records.filter((record) => record.state === 'pending')
    const dead = records.filter((record) => record.state !== 'pending')
    rows.push({
      note: path.relative(root, note),
      file,
      pending: pending.length,
      dead: dead.length,
      quarantined,
      due: pending.filter((record) => (record.nextAttemptAt ?? 0) <= now).length,
      nextAttemptAt: pending.reduce((min, record) => Math.min(min, record.nextAttemptAt ?? Infinity), Infinity),
    })
  }
  // A queue file whose note was deleted still owes the vault. Its record now
  // carries the note name, so the drain can report missing-source instead of
  // silently listing the debt under a hash no reader can act on.
  const seen = new Set(rows.map((row) => row.file))
  let files = []
  try {
    files = (await readdir(path.join(root, QUEUE_DIR))).filter((entry) => entry.endsWith('.jsonl'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  for (const entry of files) {
    const file = path.join(root, QUEUE_DIR, entry)
    if (seen.has(file)) continue
    const { records, quarantined } = await readQueue(file)
    if (records.length === 0 && quarantined === 0) continue
    const pending = records.filter((record) => record.state === 'pending')
    const note = records.map((record) => record.note).find((value) => typeof value === 'string' && value !== '') ?? null
    rows.push({
      note,
      file,
      orphan: true,
      pending: pending.length,
      dead: records.length - pending.length,
      quarantined,
      due: pending.filter((record) => (record.nextAttemptAt ?? 0) <= now).length,
      nextAttemptAt: pending.reduce((min, record) => Math.min(min, record.nextAttemptAt ?? Infinity), Infinity),
    })
  }
  return rows
}

/** Names (relative to root) whose pending records are due now. */
export async function dueNotes(root, now = Date.now()) {
  return (await scanQueues(root, now)).filter((row) => row.due > 0).map((row) => row.note).filter((note) => typeof note === 'string' && note !== '')
}

/** Counters plus the per-note rows; `ok` is false when anything is waiting. */
export async function healthReport(root, config = {}) {
  const now = Date.now()
  const rows = await scanQueues(root, now)
  let ledger = 0
  try {
    const parsed = JSON.parse(await readFile(path.join(root, LEDGER), 'utf8'))
    ledger = parsed && typeof parsed === 'object' ? Object.keys(parsed).length : 0
  } catch {
    ledger = 0
  }
  const pending = rows.reduce((sum, row) => sum + row.pending, 0)
  const dead = rows.reduce((sum, row) => sum + row.dead, 0)
  const quarantined = rows.reduce((sum, row) => sum + row.quarantined, 0)
  return {
    ok: pending === 0,
    root,
    mirror: config.obsidianMirror ?? 'off',
    writer: config.obsidianAppendTool || null,
    retryMinutes: Number.isFinite(config.obsidianRetryMinutes) ? config.obsidianRetryMinutes : 0,
    pending,
    dead,
    quarantined,
    notes: rows,
    idempotencyEntries: ledger,
    note: pending === 0
      ? (dead + quarantined === 0 ? 'nothing is waiting for the vault' : `${dead + quarantined} record(s) are dead or quarantined and stay as evidence`)
      : `${pending} block(s) are waiting; a sync retries only what the local note still contains`,
  }
}
