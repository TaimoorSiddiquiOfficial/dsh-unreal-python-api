/**
 * A block deleted from the local note must not come back from the vault.
 *
 * `seen` remembers which block ids a note carried after its last sync; a later
 * sync marks the ids that vanished as tombstones, and imports skip them until
 * the operator forgets the tombstone for that note.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

const TOMBSTONES = '.upapi-tombstones.json'
const SEEN = '.upapi-seen.json'
const KEEP = 1000
const SEEN_KEEP = 500

async function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    return fallback
  }
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

export async function readTombstones(root) {
  return readJson(path.join(root, TOMBSTONES), {})
}

/** Record `{ id, hash, note }` entries; the newest 1000 ids are kept. */
export async function addTombstones(root, entries) {
  if (entries.length === 0) return {}
  const all = await readTombstones(root)
  for (const entry of entries) all[entry.id] = { at: new Date().toISOString(), hash: entry.hash, note: entry.note }
  const ids = Object.keys(all)
  for (const old of ids.slice(0, Math.max(0, ids.length - KEEP))) delete all[old]
  await writeJson(path.join(root, TOMBSTONES), all)
  return all
}

/** Remove this note's tombstones, so a deleted block may be imported again. */
export async function forgetTombstones(root, note) {
  const all = await readTombstones(root)
  let removed = 0
  for (const [id, entry] of Object.entries(all)) {
    if (entry.note === note) {
      delete all[id]
      removed += 1
    }
  }
  if (removed > 0) await writeJson(path.join(root, TOMBSTONES), all)
  return removed
}

export async function readSeen(root, note) {
  const all = await readJson(path.join(root, SEEN), {})
  const record = all[note]
  return record && typeof record === 'object' ? record : { blocks: {} }
}

/**
 * Replace the snapshot of one note after a successful sync. The remote hash is
 * the fencing token for an opt-in replace: the next replace only proceeds if the
 * vault still serves exactly this text.
 *
 * The snapshot is bounded: the oldest notes (by `at`) are pruned beyond
 * `SEEN_KEEP`, so a long-lived workspace cannot grow this file without limit.
 */
export async function writeSeen(root, note, blocks, remoteHash) {
  const file = path.join(root, SEEN)
  const all = await readJson(file, {})
  all[note] = { at: new Date().toISOString(), blocks, remoteHash: typeof remoteHash === 'string' ? remoteHash : null }
  const names = Object.keys(all).sort((a, b) => {
    const ta = String(all[a]?.at ?? '')
    const tb = String(all[b]?.at ?? '')
    return ta < tb ? -1 : ta > tb ? 1 : 0
  })
  for (const old of names.slice(0, Math.max(0, names.length - SEEN_KEEP))) delete all[old]
  await writeJson(file, all)
}

/** Forget one note's `seen` snapshot, so a deleted note leaves no id map behind. */
export async function forgetSeen(root, note) {
  const file = path.join(root, SEEN)
  const all = await readJson(file, {})
  if (!(note in all)) return false
  delete all[note]
  await writeJson(file, all)
  return true
}
