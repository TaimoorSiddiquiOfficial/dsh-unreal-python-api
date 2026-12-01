/**
 * Process-lifetime counters for the things a user can actually act on.
 *
 * This is deliberately not a metrics system: no timers, no external sink, no
 * unbounded labels. Every name is a fixed string from the call sites, the map is
 * capped, and every method swallows its own failures — a counter must never be
 * able to break a tool call.
 *
 * @module
 */

/** Names this plugin emits; anything else is still counted, but capped. */
export const KNOWN_COUNTERS = [
  'inventory.cache_hit',
  'inventory.cache_miss',
  'inventory.download_error',
  'mcp.rpc',
  'mcp.timeout',
  'mcp.session_expired',
  'audit.scans',
  'audit.pages',
  'audit.resumes',
  'execute.unverified',
]

/** Failures kept for the next question, newest last. */
const MAX_FAILURES = 20

/** Distinct counter names kept before the rest are summarised. */
const MAX_COUNTERS = 64

/**
 * @param {{ limit?: number, now?: () => number }} [options]
 */
export function createTelemetry(options = {}) {
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.min(options.limit, 500) : MAX_FAILURES
  const now = options.now ?? (() => Date.now())
  const started = now()
  /** @type {Map<string, number>} */
  const counters = new Map()
  const failures = []
  let overflow = 0

  /** Count one event. Never throws, never grows without bound. */
  function bump(name, by = 1) {
    try {
      const key = typeof name === 'string' ? name : 'unknown'
      const amount = Number.isFinite(by) ? by : 1
      if (!counters.has(key) && counters.size >= MAX_COUNTERS) {
        overflow += 1
        return
      }
      counters.set(key, (counters.get(key) ?? 0) + amount)
    } catch {
      /* a counter must never break the call it measures */
    }
  }

  /** Remember one failure, keeping the newest `limit` entries. */
  function fail(what, detail = {}) {
    try {
      failures.push({ at: new Date(now()).toISOString(), what: String(what), ...detail })
      if (failures.length > limit) failures.splice(0, failures.length - limit)
    } catch {
      /* same rule: telemetry never throws */
    }
  }

  /** A plain snapshot, safe to serialise into a tool answer. */
  function snapshot() {
    const countersOut = {}
    try {
      for (const name of KNOWN_COUNTERS) {
        if (counters.has(name)) countersOut[name] = counters.get(name)
      }
      for (const [name, value] of counters) {
        if (!(name in countersOut)) countersOut[name] = value
      }
    } catch {
      /* ignore */
    }
    return {
      startedAt: new Date(started).toISOString(),
      uptimeMs: Math.max(0, now() - started),
      counters: countersOut,
      overflow,
      failures: [...failures],
    }
  }

  /** Forget everything; exposed mostly so tests start from a known state. */
  function reset() {
    counters.clear()
    failures.length = 0
    overflow = 0
  }

  return { bump, fail, snapshot, reset }
}

/** One Markdown-ish block for a tool answer. */
export function renderMetrics(snapshot) {
  const counters = snapshot?.counters ?? {}
  const names = Object.keys(counters).sort()
  const lines = [`metrics: ${names.length} counter(s) since ${snapshot?.startedAt ?? 'unknown'}`]
  for (const name of names) lines.push(`- ${name}: ${counters[name]}`)
  if (snapshot?.overflow) lines.push(`- (${snapshot.overflow} further counter name(s) dropped at the cap)`)
  const failures = snapshot?.failures ?? []
  if (failures.length > 0) {
    lines.push(`- last ${failures.length} failure(s):`)
    for (const entry of failures.slice(-5)) lines.push(`  - ${entry.at} ${entry.what}${entry.code ? ` (${entry.code})` : ''}`)
  }
  return lines.join('\n')
}
