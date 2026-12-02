/**
 * One status vocabulary for every knowledge action.
 *
 * A boolean `ok` cannot say "the local block was written and the vault refused
 * the mirror", and an agent that reads failure as "nothing happened" will retry
 * a half-done operation. Each action therefore reports:
 *
 * - `status`: `ok`, `partial`, `failed` or `skipped`.
 * - `code`: a stable machine token (`dry-run`, `mirror-off`, `queued`, ...).
 * - `retryable`: whether the same call may succeed later without changing input.
 *
 * `partial` always means some durable effect happened and some did not; the
 * caller must read the per-side fields before retrying.
 */

/** Failure reasons where a later attempt can succeed without new input. */
const RETRYABLE = new Set([
  'timeout',
  'disconnected',
  'aborted',
  'http',
  'rpc',
  'remote-read-failed',
  'remote-acceptance-unverified',
  'append-retry-scheduled',
])

/**
 * Describe a `sync` result.
 *
 * @param {Record<string, any>} result The object `syncNote` returned.
 */
export function syncStatus(result) {
  if (result?.attempted !== true) {
    return { status: 'skipped', code: String(result?.reason ?? 'not-attempted'), retryable: false }
  }
  if (result.ok !== true) {
    const code = String(result.reason ?? 'error')
    return { status: 'failed', code, retryable: RETRYABLE.has(code) || result.retryable === true }
  }
  if (result.dryRun === true) return { status: 'ok', code: 'dry-run', retryable: false }
  if ((result.queued ?? 0) > 0) return { status: 'partial', code: 'queued', retryable: true }
  if ((result.staleImports ?? 0) > 0) return { status: 'partial', code: 'stale-blocks', retryable: false }
  if ((result.unverified ?? 0) > 0) return { status: 'partial', code: 'unverified', retryable: true }
  return { status: 'ok', code: 'synced', retryable: false }
}

/**
 * Describe an `append` result: the local write is durable before the mirror is
 * attempted, so a mirror failure is `partial`, never `failed`.
 *
 * @param {{ created: boolean, bytes: number }} local
 * @param {Record<string, any>} mirrored The `mirrorNote` answer.
 */
export function appendStatus(local, mirrored) {
  if (mirrored?.attempted !== true) {
    return { status: 'ok', code: mirrored?.reason === 'mirror-off' ? 'mirror-off' : 'local-only', retryable: false }
  }
  if (mirrored.ok === true) return { status: 'ok', code: 'mirrored', retryable: false }
  const code = String(mirrored.reason ?? 'mirror-failed')
  return { status: 'partial', code, retryable: RETRYABLE.has(code) }
}

/**
 * Describe a `read` or `test` result.
 *
 * @param {{ ok?: boolean, truncated?: boolean }} result
 */
export function readStatus(result) {
  if (result?.truncated === true) return { status: 'ok', code: 'truncated', retryable: false }
  return { status: 'ok', code: 'ok', retryable: false }
}

/** One short next step per code; the fallback says nothing is known. */
const NEXT = {
  synced: ['nothing to do; the local note and the vault agree'],
  'dry-run': ['read the would-plan; run the same call without dryRun to apply it'],
  'mirror-off': ['nothing to do for the vault; mirror mode is off'],
  'local-only': ['set obsidianMirror to "append" or "readwrite" if the vault should receive this note'],
  mirrored: ['nothing to do; the block reached the vault'],
  queued: ['call action "sync" again once the vault is reachable; the queued block is still local'],
  'stale-blocks': ['read the note, then fix or delete the refused block ids by hand; they are never imported'],
  unverified: ['call action "test", then call action "sync" to retry; the vault accepted a block it does not expose'],
  'remote-read-failed': ['call action "test" to check the vault, then retry "sync"'],
  'remote-acceptance-unverified': ['call action "test", then "sync"; the vault accepted a write it does not read back'],
  'local-note-truncated': ['split the note or raise its size before syncing; a truncated read would duplicate blocks'],
  'remote-changed': ['read the remote note; re-run with obsidianAllowReplace only if the remote edit is disposable'],
  'replace-not-fenced': ['set obsidianAllowReplace to true only with a writer that appends; replace cannot be fenced'],
  'replace-not-allowed': ['name a writer that appends (for example vault_append) in obsidianAppendTool'],
  'capability-unverified': ['call action "test" and set obsidianAppendTool to a writer the vault actually offers'],
  'not-configured': ['set obsidianUrl and obsidianApiKey on the plugin settings row'],
  auth: ['replace obsidianApiKey with a key the vault accepts'],
  https: ['use an https:// obsidianUrl, or http:// only for localhost'],
  'tool-error': ['call action "test"; the vault refused the write for the reason in the note'],
  'local-note-missing': ['check the note name and the resolved knowledge directory'],
}

/**
 * Concrete next steps for a status triple. Never promises that a retry is safe:
 * the caller must read the per-side fields first.
 *
 * @param {{ status: string, code: string }} state
 */
export function nextActions(state) {
  return NEXT[state?.code] ?? [
    state?.status === 'failed'
      ? 'read the note field for the exact reason before retrying'
      : 'read the per-side fields; status says some work may already be durable',
  ]
}

/**
 * Read-only description of a note's mirror queue. The queue is a failure
 * ledger, not a scheduler: `due` only says the retry time has passed, and a
 * retry happens when the next sync re-reads the local note, not from a timer.
 *
 * @param {{ records?: Array<Record<string, any>>, quarantined?: number }} queue
 * @param {number} now
 */
export function describeQueue(queue, now) {
  const records = Array.isArray(queue?.records) ? queue.records : []
  const rows = records.map((record) => ({
    blockId: String(record.blockId ?? ''),
    hash: String(record.hash ?? ''),
    state: String(record.state ?? 'pending'),
    attempts: Number(record.attempts ?? 0),
    due: record.state === 'pending' && Number(record.nextAttemptAt ?? 0) <= now,
    nextAttemptAt: record.nextAttemptAt ?? null,
    lastError: record.lastError ?? null,
  }))
  const pending = rows.filter((row) => row.state === 'pending').length
  const dead = rows.filter((row) => row.state !== 'pending').length
  return {
    records: rows,
    pending,
    dead,
    quarantined: Number(queue?.quarantined ?? 0),
    note: records.length === 0
      ? 'no failed block is waiting; sync does not need a retry timer'
      : `${pending} pending, ${dead} dead; a pending block is retried by the next sync, not by a timer`,
  }
}
