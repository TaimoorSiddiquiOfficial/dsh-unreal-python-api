/**
 * One error vocabulary for every tool result.
 *
 * A tool failure used to be a string, so a caller could not tell "the vault
 * refused this write" from "the editor timed out" from "a bug". Every failure
 * now carries a category from this table and a retryable flag; the message stays
 * human text and is never parsed for meaning.
 */

/**
 * Stable categories. `retryable` answers one question: would the same call,
 * unchanged, plausibly succeed later?
 */
export const ERROR_CLASSES = Object.freeze({
  'invalid-request': { retryable: false },
  'not-found': { retryable: false },
  'missing-source': { retryable: false },
  refused: { retryable: false },
  unauthorized: { retryable: false },
  conflict: { retryable: false },
  timeout: { retryable: true },
  aborted: { retryable: true },
  transport: { retryable: true },
  unavailable: { retryable: true },
  internal: { retryable: false },
})

const MCP_CODES = {
  timeout: 'timeout',
  aborted: 'aborted',
  disconnected: 'transport',
  http: 'transport',
  rpc: 'transport',
  protocol: 'internal',
  config: 'invalid-request',
  'session-expired': 'transport',
  'session-invalid': 'transport',
  'unknown-server': 'unavailable',
  'unknown-tool': 'invalid-request',
  'invalid-url': 'invalid-request',
  'invalid-response': 'internal',
  arguments: 'invalid-request',
  'capability-unverified': 'refused',
  'replace-not-fenced': 'refused',
  'remote-changed': 'conflict',
  'epic-locked': 'conflict',
  'tool-error': 'refused',
  'inventory-unavailable': 'unavailable',
  'invalid-risk': 'invalid-request',
  'risk-mismatch': 'invalid-request',
  'confirmation-required': 'refused',
  'verification-required': 'refused',
}

const ERRNO = {
  ENOENT: 'missing-source',
  ENOTDIR: 'missing-source',
  EACCES: 'unavailable',
  EPERM: 'unavailable',
  EROFS: 'unavailable',
  EEXIST: 'conflict',
  EMFILE: 'unavailable',
  ENOSPC: 'unavailable',
}

const REFUSAL = /refus|not available|not offered|not allowlist|is not part of|needs an explicit confirm/i
const HTTP_UNAUTHORIZED = /\bHTTP (401|403)\b/

/**
 * Classify one thrown value into a category from {@link ERROR_CLASSES}.
 * @param {unknown} error
 * @returns {{category: string, retryable: boolean, message: string}}
 */
export function classifyError(error) {
  const message = String(error?.message ?? error ?? 'unknown error')
  let category = 'internal'
  const code = typeof error?.code === 'string' ? error.code : ''
  // A 401/403 is the server rejecting this credential, whether the transport
  // reported it as `http` or as a bare error; that is not a retryable outage.
  if (HTTP_UNAUTHORIZED.test(message) || /\bunauthori[sz]ed\b|\bforbidden\b/i.test(message)) {
    category = 'unauthorized'
  } else if (MCP_CODES[code]) {
    category = MCP_CODES[code]
  } else if (ERRNO[code]) {
    category = ERRNO[code]
  } else if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    category = error.name === 'AbortError' ? 'aborted' : 'timeout'
  } else if (/\babort(ed|ing)?\b/i.test(message)) {
    category = 'aborted'
  } else if (/timed out|timeout/i.test(message)) {
    category = 'timeout'
  } else if (/remote-changed|changed since|\bconflict\b/i.test(message)) {
    category = 'conflict'
  } else if (REFUSAL.test(message)) {
    category = 'refused'
  } else if (/ENOENT|file not found|does not exist/i.test(message)) {
    category = 'missing-source'
  } else if (/ECONNREFUSED|ECONNRESET|fetch failed|socket hang up|network/i.test(message)) {
    category = 'transport'
  } else if (/invalid|must (be|contain|start|not)|needs a|requires a|at least one/i.test(message)) {
    category = 'invalid-request'
  }
  return { category, retryable: ERROR_CLASSES[category].retryable, message }
}

/**
 * The failure half of a tool result. `error` stays the message (callers print
 * it); `errorCode` and `retryable` are the machine-readable half.
 * @param {unknown} error
 */
export function failureOf(error) {
  const { category, retryable, message } = classifyError(error)
  return { ok: false, error: message, errorCode: category, retryable }
}

/**
 * An inventory that could not be read from the network or from the cache.
 * Separate from a transport error so the caller can tell "docs are stale" from
 * "docs are absent".
 */
export class InventoryUnavailableError extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(message, options) {
    super(message, options)
    this.name = 'InventoryUnavailableError'
    this.code = 'inventory-unavailable'
  }
}
