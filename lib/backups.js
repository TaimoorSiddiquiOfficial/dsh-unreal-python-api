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
