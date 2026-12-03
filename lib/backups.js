/**
 * A local note is the only copy of what the agent wrote. Before sync appends an
 * imported block to it, keep the last five pre-import snapshots next to the
 * notes, so a bad import can be undone without git.
 */

import { access, mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

const BACKUP_DIR = '.upapi-backups'
const KEEP = 5

/** Copy `text` under `<root>/.upapi-backups` and prune older snapshots. */
export async function backupNote(root, noteName, text) {
  const dir = join(root, BACKUP_DIR)
  await mkdir(dir, { recursive: true })
  const name = basename(noteName).replace(/\.md$/i, '').replace(/[^a-zA-Z0-9._-]+/g, '-')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let file = join(dir, `${name}-${stamp}.md`)
  for (let suffix = 1; ; suffix += 1) {
    try {
      await access(file)
    } catch {
      break
    }
    file = join(dir, `${name}-${stamp}-${suffix}.md`)
  }
  await writeFile(file, text)
  const entries = (await readdir(dir)).filter((entry) => entry.startsWith(`${name}-`) && entry.endsWith('.md')).sort()
  for (const old of entries.slice(0, Math.max(0, entries.length - KEEP))) await unlink(join(dir, old))
  return file
}

/**
 * Remove every pre-import snapshot of one note. Used when the note itself is
 * explicitly deleted from the vault: keeping snapshots of a deleted note would
 * preserve text the operator asked to remove.
 */
export async function purgeBackups(root, noteName) {
  const dir = join(root, BACKUP_DIR)
  const name = basename(noteName).replace(/\.md$/i, '').replace(/[^a-zA-Z0-9._-]+/g, '-')
  let entries
  try {
    entries = await readdir(dir)
  } catch (error) {
    if (error.code === 'ENOENT') return 0
    throw error
  }
  const mine = entries.filter((entry) => entry.startsWith(`${name}-`) && entry.endsWith('.md'))
  for (const entry of mine) await unlink(join(dir, entry))
  return mine.length
}
