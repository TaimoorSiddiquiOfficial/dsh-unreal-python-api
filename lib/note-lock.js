/**
 * One serialisation point per note, shared by every local writer.
 *
 * Two independent locks used to guard the same note: `appendNote` had its own
 * queue and `syncNote` locked a queue file rather than the note, so an append and
 * a sync could read the same tail at once. Both now use `withNoteLock` keyed by
 * the canonical resolved note path.
 *
 * The remote side has its own lock: two processes (or two actions) reading and
 * writing the same vault note at the same time can duplicate or overwrite each
 * other even though no local file is touched. `withRemoteLock` serialises those
 * operations inside this process; it is not a distributed lock and does not
 * coordinate other clients.
 *
 * Neither lock is reentrant and neither is a distributed lock.
 *
 * @module
 */

import path from 'node:path'

/** Local locks, keyed by the resolved note path. */
const noteQueues = new Map()

/** Remote locks, keyed by `<server url>|<vault path>`. */
const remoteQueues = new Map()

/** Run `work` while this exact note is locked; the tail never rejects. */
export function withNoteLock(target, work) {
  return enqueue(noteQueues, path.resolve(String(target)), work)
}

/** Run `work` while this exact vault note is locked. */
export function withRemoteLock(key, work) {
  return enqueue(remoteQueues, String(key), work)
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
  return { local: noteQueues.size, remote: remoteQueues.size }
}
