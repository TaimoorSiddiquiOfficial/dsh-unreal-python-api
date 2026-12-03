/**
 * One serialisation point per note, shared by every local writer — and, for
 * separate host processes, by a lock file on disk.
 *
 * Two independent locks used to guard the same note: `appendNote` had its own
 * queue and `syncNote` locked a queue file rather than the note, so an append and
 * a sync could read the same tail at once. Both now use `withNoteLock` keyed by
 * the canonical resolved note path.
 *
 * The remote side has its own lock: two processes (or two actions) reading and
 * writing the same vault note at the same time can duplicate or overwrite each
 * other even though no local file is touched. `withRemoteLock` serialises those
 * operations.
 *
 * Both locks are two-layered: an in-process promise queue (fast, exact) and a
 * lock file created with `wx` under the system temp directory (survives a second
 * DSH process). The file lock is advisory and best effort — a holder that is
 * killed leaves a stale file, which the next waiter removes once it is older
 * than `STALE_MS`. It is not a network filesystem guarantee.
 *
 * Neither lock is reentrant.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { mkdir, open, readdir, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** Local locks, keyed by the resolved note path. */
const noteQueues = new Map()

/** Remote locks, keyed by `<server url>|<vault path>`. */
const remoteQueues = new Map()

/** File locks currently held by this process, for `lockStats`. */
let filesHeld = 0

/** A lock file older than this is presumed abandoned by a dead process. */
const STALE_MS = 60_000

/** A lock file older than this is swept from the directory on the next lock. */
const SWEEP_MS = 60 * 60_000

/** How long a caller waits for another process before giving up. */
const WAIT_MS = 15_000

const POLL_MS = 25

/** Run `work` while this exact note is locked; the tail never rejects. */
export function withNoteLock(target, work) {
  const key = path.resolve(String(target))
  return enqueue(noteQueues, key, () => withFileLock(`note:${key}`, work))
}

/** Run `work` while this exact vault note is locked. */
export function withRemoteLock(key, work) {
  const name = String(key)
  return enqueue(remoteQueues, name, () => withFileLock(`remote:${name}`, work))
}

export function lockFilePath(key) { return lockPathFor(key) }

function lockPathFor(key) {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 32)
  if (key.startsWith('note:')) {
    // Keep the lock beside the note, in a dot-directory the note store owns, so
    // it is visible and dies with the project rather than lingering in %TEMP%.
    return path.join(path.dirname(key.slice('note:'.length)), '.upapi-locks', `${digest}.lock`)
  }
  // A remote key is `<url>|<vault path>`: there is no local file to sit beside.
  return path.join(tmpdir(), 'dsh-upapi-locks', `${digest}.lock`)
}

/**
 * Remove lock files in `directory` that no live call can own any more.
 *
 * A normal release deletes its own file; only a killed process leaves one. The
 * sweep is bounded and best effort: it never throws, never follows a symlink,
 * and keeps every file newer than `maxAgeMs` (one hour by default), so a lock
 * held by a slow but live operation is untouched.
 *
 * @param {string} directory
 * @param {number} [maxAgeMs]
 * @returns {Promise<number>} How many files were removed.
 */
export async function sweepStaleLocks(directory, maxAgeMs = SWEEP_MS) {
  let entries
  try {
    entries = await readdir(directory)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of entries.slice(0, 200)) {
    if (!name.endsWith('.lock')) continue
    const file = path.join(directory, name)
    try {
      const info = await stat(file)
      if (Date.now() - info.mtimeMs <= maxAgeMs) continue
      await unlink(file)
      removed += 1
    } catch {
      // Another waiter won the race: nothing to count.
    }
  }
  return removed
}

/**
 * Create the lock directory, falling back to the temp directory when the note
 * lives on a read-only or otherwise unwritable share.
 */
async function ensureLockDir(file) {
  const directory = path.dirname(file)
  try {
    await mkdir(directory, { recursive: true })
    await sweepStaleLocks(directory)
    return file
  } catch (error) {
    if (!['EACCES', 'EPERM', 'EROFS', 'ENOTDIR'].includes(error?.code)) throw error
    const fallback = path.join(tmpdir(), 'dsh-upapi-locks', path.basename(file))
    await mkdir(path.dirname(fallback), { recursive: true })
    return fallback
  }
}

/**
 * Hold a lock file for `key` while `work` runs.
 *
 * The file is created with `wx`, so exactly one process can create it. A stale
 * file (older than `staleMs`) is removed and the creation retried; any other
 * holder is waited out until `waitMs` expires.
 */
async function withFileLock(key, work) {
  const resolved = await ensureLockDir(lockPathFor(key))
  const file = resolved
  const deadline = Date.now() + WAIT_MS
  let release = null
  for (;;) {
    try {
      const handle = await open(file, 'wx')
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now(), key }))
      await handle.close()
      filesHeld += 1
      release = async () => {
        filesHeld -= 1
        await unlink(file).catch(() => {})
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const info = await stat(file)
        if (Date.now() - info.mtimeMs > STALE_MS) {
          await unlink(file).catch(() => {})
          continue
        }
      } catch {
        // The holder removed it between the failure and the stat: retry at once.
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out after ${WAIT_MS} ms waiting for ${file}`)
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    }
  }
  try {
    return await work()
  } finally {
    await release()
  }
}

/**
 * Queue `work` behind the previous holder of this key and release the map entry
 * once nothing is waiting behind it.
 *
 * The identity check is what makes the delete safe: the tail promise is stored
 * synchronously, so the first waiter to see itself as the current tail knows no
 * later caller can have replaced it. Without the delete, one entry per note ever
 * touched stays alive for the life of the process.
 */
function enqueue(map, key, work) {
  const previous = map.get(key) ?? Promise.resolve()
  const run = previous.then(() => work())
  const tail = run.then(() => {}, () => {})
  map.set(key, tail)
  tail.then(() => {
    if (map.get(key) === tail) map.delete(key)
  })
  return run
}

/** Diagnostic counts; the maps should return to zero after the work drains. */
export function lockStats() {
  return { local: noteQueues.size, remote: remoteQueues.size, files: filesHeld }
}
