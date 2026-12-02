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
