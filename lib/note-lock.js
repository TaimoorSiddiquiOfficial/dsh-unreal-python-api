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
  const key = path.resolve(String(target))
  const previous = noteQueues.get(key) ?? Promise.resolve()
  const run = previous.then(() => work())
  noteQueues.set(key, run.then(() => {}, () => {}))
  return run
}

/** Run `work` while this exact vault note is locked. */
export function withRemoteLock(key, work) {
  const ticket = String(key)
  const previous = remoteQueues.get(ticket) ?? Promise.resolve()
  const run = previous.then(() => work())
  remoteQueues.set(ticket, run.then(() => {}, () => {}))
  return run
}
