/**
 * Stable identity for knowledge-note blocks, plus the per-note mirror queue.
 *
 * The legacy note format has no identity: its marker hashes the whole text, so
 * editing one word changes what "the same block" means. This module adds a v2
 * block that carries a UUID that never changes and a content hash that changes
 * when the text does, which is what a two-way reconciliation needs.
 *
 * The queue is per note, under `<knowledge dir>/.mirror-queue/`, so two notes
 * syncing at once never write the same file, and the same-note lock covers the
 * whole read → compare → import → append operation.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { resolveNotePath } from './knowledge.js'
import {
  LEGACY_MARKER,
  blockId,
  contentHash,
  legacyMarkers,
  parseBlocks,
  renderBlockV2,
} from './block-format.js'

export { LEGACY_MARKER, blockId, contentHash, legacyMarkers, parseBlocks, renderBlockV2 }

/**
 * Append text to a note, creating it when needed. No lock: callers that need
 * one hold the per-note lock themselves, which is what keeps the whole sync
 * operation one critical section instead of two nested ones.
 */
export async function appendTextUnlocked(target, text) {
  await mkdir(path.dirname(target), { recursive: true })
  let existing = ''
  try {
    existing = await readFile(target, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const created = existing === ''
  const separator = existing === '' ? '' : existing.endsWith('\n') ? '\n' : '\n\n'
  await appendFile(target, `${separator}${text}`, 'utf8')
  return { created, bytes: Buffer.byteLength(text, 'utf8') }
}

/** One queue per note path, so a sync of two notes never serialises against each other. */
const noteQueues = new Map()

/** Run `work` under this note's lock; the tail never rejects, so one failure cannot block the next call. */
export function withNoteLock(target, work) {
  const previous = noteQueues.get(target) ?? Promise.resolve()
  const run = previous.then(() => work())
  noteQueues.set(target, run.then(() => {}, () => {}))
  return run
}

/** Path of this note's durable queue: `<root>/.mirror-queue/<hash>.jsonl`. */
export function queuePath(root, target) {
  const digest = createHash('sha256').update(path.resolve(target)).digest('hex').slice(0, 16)
  return path.join(path.resolve(root), '.mirror-queue', `${digest}.jsonl`)
}

/**
 * Read a queue, keeping only complete, valid JSON records.
 *
 * A trailing partial line is not assumed to be garbage: it is either a complete
 * record (JSON parses and the schema fits) or it is quarantined, never silently
 * dropped.
 */
export async function readQueue(file) {
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { records: [], quarantined: 0 }
    throw error
  }
  const records = []
  let quarantined = 0
  const quarantineFile = file.replace(/\.jsonl$/, '.quarantine.jsonl')
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let record = null
    try {
      record = JSON.parse(line)
    } catch {
      record = null
    }
    const valid =
      record !== null &&
      typeof record.blockId === 'string' &&
      typeof record.hash === 'string' &&
      typeof record.state === 'string'
    if (valid) records.push(record)
    else {
      quarantined += 1
      await appendFile(quarantineFile, `${line}\n`, 'utf8')
    }
  }
  return { records, quarantined }
}

/** Replace a queue atomically (temp file + rename), so a crash cannot leave half a record. */
export async function writeQueue(file, records) {
  await mkdir(path.dirname(file), { recursive: true })
  const body = records.map((record) => JSON.stringify(record)).join('\n')
  const temporary = `${file}.tmp`
  await writeFile(temporary, body === '' ? '' : `${body}\n`, 'utf8')
  await rename(temporary, file)
}

/** The resolved note path inside the workspace-scoped directory. */
export function notePath(root, name) {
  return resolveNotePath(root, name)
}
