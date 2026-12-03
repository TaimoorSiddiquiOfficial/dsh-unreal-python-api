/**
 * A note the operator deleted from the vault stays deleted.
 *
 * Deleting the remote note is not enough: the local note still holds blocks
 * without v2 ids (plain Markdown) that no tombstone can identify, so the next
 * sync would append them again and the note would come back. This marker
 * records the deletion by note name and refuses a sync until the operator
 * passes `allowRecreate: true`.
 *
 * @module
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { purgeBackups } from './backups.js'
import { forgetNote } from './idempotency.js'
import { forgetSeen } from './tombstones.js'
import path from 'node:path'

const FILE = '.upapi-deleted-notes.json'
const KEEP = 200

async function readAll(root) {
  try {
    const parsed = JSON.parse(await readFile(path.join(root, FILE), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    return {}
  }
}

async function writeAll(root, records) {
  const dir = path.resolve(root)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, FILE)
  const keys = Object.keys(records)
  for (const old of keys.slice(0, Math.max(0, keys.length - KEEP))) delete records[old]
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(records, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

function keyOf(noteName) {
  return String(noteName ?? '').replace(/\.md$/i, '')
}

/** Record that `noteName` was deleted from the vault at `at`. */
export async function recordDeletion(root, noteName, { path: notePath, at } = {}) {
  const records = await readAll(root)
  records[keyOf(noteName)] = { at: at ?? new Date().toISOString(), path: notePath ?? null }
  await writeAll(root, records)
}

/** The deletion record for `noteName`, or null. */
export async function readDeletion(root, noteName) {
  const records = await readAll(root)
  return records[keyOf(noteName)] ?? null
}

/** Forget the deletion, for an explicit recreate. Returns true when one existed. */
export async function clearDeletion(root, noteName) {
  const records = await readAll(root)
  if (!(keyOf(noteName) in records)) return false
  delete records[keyOf(noteName)]
  await writeAll(root, records)
  return true
}

/**
 * Everything a deleted note leaves behind, removed in one place: snapshots,
 * idempotency entries, the `seen` snapshot, and the deletion marker that stops
 * a silent recreate.
 */
export async function forgetNoteEverywhere(root, noteName, { path: notePath, at } = {}) {
  const backups = await purgeBackups(root, noteName)
  const idempotency = await forgetNote(root, noteName)
  const seen = await forgetSeen(root, noteName.replace(/\.md$/i, ''))
  await recordDeletion(root, noteName, { path: notePath, at })
  return { backups, idempotency, seen }
}
