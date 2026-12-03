/**
 * Drain the block queue for notes that are due, in the calling process.
 *
 * The retry timer is opt-in and dies with the plugin process; this is the
 * explicit path: one call retries every due note now, under the same per-note
 * and per-remote locks a sync uses. A note that no longer exists is reported as
 * `missing-source` instead of being recreated from the vault.
 */

import { stat } from 'node:fs/promises'
import { queuePath, readQueue } from './blocks.js'
import { dueNotes } from './knowledge-health.js'

function pendingCount(records) {
  return records.filter((record) => record.state === 'pending').length
}

/**
 * @param {{
 *   root: string,
 *   config?: object,
 *   vaultPath?: string,
 *   now?: number,
 *   limit?: number,
 *   sync: (options: object) => Promise<object>,
 * }} options
 */
export async function retryQueuedNotes(options) {
  const now = options.now ?? Date.now()
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : 20
  const names = (await dueNotes(options.root, now)).slice(0, limit)
  const rows = []
  for (const name of names) {
    const target = `${options.root}/${name}`
    try {
      const info = await stat(target)
      if (!info.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' })
    } catch (error) {
      rows.push({ note: name, status: 'missing-source', reason: error?.code ?? 'missing-source', before: null, after: null })
      continue
    }
    const before = await readQueue(queuePath(options.root, target))
    let answer
    try {
      answer = await options.sync({
        root: options.root,
        noteName: name,
        config: options.config,
        vaultPath: options.vaultPath,
        now,
      })
    } catch (error) {
      rows.push({ note: name, status: 'failed', reason: error?.code ?? 'raised', before: pendingCount(before.records), after: pendingCount(before.records) })
      continue
    }
    const after = await readQueue(queuePath(options.root, target))
    rows.push({
      note: name,
      status: answer?.ok === true ? 'ok' : 'failed',
      reason: answer?.ok === true ? null : String(answer?.reason ?? 'failed'),
      before: pendingCount(before.records),
      after: pendingCount(after.records),
    })
  }
  return {
    rows,
    retried: rows.filter((row) => row.status === 'ok').length,
    failed: rows.filter((row) => row.status === 'failed').length,
    missing: rows.filter((row) => row.status === 'missing-source').length,
    remaining: names.length,
  }
}
