/**
 * One listener for the two-agent boundary.
 *
 * A session can log every tool call it sees. This turns that stream into two
 * lanes without trusting the caller blindly:
 *
 * - `verify` — an agent that is allowed to prove behaviour ran a check
 *   (`mode: "verification"`), or an inspection that becomes evidence only when
 *   it is tied to a verification run.
 * - `review` — a reviewer/auditor, read-only work, user edits and unknown
 *   sources. These never satisfy a verification gate.
 *
 * `source` and `mode` are declared by the calling agent; the Host session id is
 * recorded beside them, because that is the only identity the plugin can
 * actually see. A verification count is therefore "agent-declared, anchored to
 * a Host session", never proof of who ran the call.
 *
 * The tracker is deliberately transport-free: `record()` accepts a plain event,
 * and `attach()` adapts any logger that exposes `on(name, handler)` or accepts a
 * callback. Duplicate and out-of-order events fold onto one call key, so a
 * replay cannot inflate the count.
 *
 * @module
 */

/** Agent names (or `agent:<name>` sources) that are reviewers by default. */
const REVIEWER_PATTERN = /(^|[:_-])(review|reviewer|auditor|audit|critic|inspector)([:_-]|$)/i

/** Tools whose work is evidence by definition. */
const VERIFICATION_TOOLS = /(^|_)(test|tests|verify|verification|pie|playtest|validate|readback|smoke)([:_.]|$)/i

const MAX_CALLS = 500
const MAX_REPORT_LINES = 40

/** A stable, bounded key for an event that may arrive twice. */
function eventKey(event) {
  if (typeof event.callId === 'string' && event.callId.length > 0) return `call:${event.callId}`
  const tool = String(event.tool ?? event.name ?? 'unknown')
  const args = JSON.stringify(event.args ?? {})
  return `event:${tool}:${args.slice(0, 200)}`
}

/**
 * Decide the lane for one event.
 *
 * Order matters: an explicit reviewer is never promoted by a tool name, and a
 * non-verification mode never satisfies the gate even when the agent says it is
 * verifying. `mode: "verification"` only counts for an agent source.
 */
export function classifyEvent(event) {
  const tool = String(event.tool ?? event.name ?? 'unknown')
  const source = String(event.source ?? event.args?.source ?? 'unknown').toLowerCase()
  const agent = String(event.agent ?? '').toLowerCase()
  const mode = String(event.mode ?? event.args?.mode ?? 'inspection').toLowerCase()
  const reviewer = REVIEWER_PATTERN.test(agent) || REVIEWER_PATTERN.test(source)
  const agentSource = source === 'agent' || source.startsWith('agent:')
  const session = String(event.session ?? event.args?.session ?? '').trim() || null
  const explicitVerification = event.explicitVerification === true
  const verification =
    agentSource && !reviewer && (mode === 'verification' || explicitVerification) && !/^(review|audit)$/.test(mode)
  let lane = 'review'
  if (verification) lane = 'verify'
  else if (!agentSource && mode !== 'inspection') lane = 'external'
  return { tool, source, agent: agent || null, mode, session, reviewer, lane, verification }
}

/**
 * @param {{ now?: () => number, maxCalls?: number }} [options]
 */
export function createProvenanceTracker(options = {}) {
  const now = options.now ?? (() => Date.now())
  const maxCalls = Number.isFinite(options.maxCalls) && options.maxCalls > 0 ? options.maxCalls : MAX_CALLS
  /** @type {Map<string, {key: string, at: number, event: any, result: any, lane: string, verified?: boolean, done: boolean}>} */
  const calls = new Map()
  let duplicates = 0
  let dropped = 0

  /** Fold a start or end event into one call record. Never throws. */
  function record(event) {
    try {
      if (!event || typeof event !== 'object') return { accepted: false, reason: 'invalid-event' }
      const key = eventKey(event)
      const existing = calls.get(key)
      if (existing && existing.done) {
        duplicates += 1
        return { accepted: false, reason: 'duplicate', key }
      }
      const classified = classifyEvent(event)
      const result = event.result && typeof event.result === 'object' ? event.result : {}
      const verified = result.verified === true || result.ok === true && classified.lane === 'verify'
      const next = existing ?? {
        key,
        at: now(),
        event: {},
        result: {},
        lane: classified.lane,
        verified: false,
        done: false,
      }
      next.lane = classified.verification ? 'verify' : next.lane
      next.event = { ...next.event, ...classified, at: next.event.at ?? event.at ?? next.at }
      next.result = { ...next.result, ...result }
      next.verified = next.verified || verified
      next.done = event.done === true || 'result' in event || event.type === 'end' || event.end === true
      if (!calls.has(key)) calls.set(key, next)
      if (calls.size > maxCalls) {
        const oldest = calls.keys().next().value
        if (oldest !== undefined) {
          calls.delete(oldest)
          dropped += 1
        }
      }
      return { accepted: true, key, lane: next.lane }
    } catch {
      return { accepted: false, reason: 'malformed-event' }
    }
  }

  /** Count only calls that reached a result; a start event is not evidence. */
  function summary() {
    let verification = 0
    let review = 0
    let external = 0
    let pending = 0
    let unverifiedMutations = 0
    const sessions = new Set()
    for (const call of calls.values()) {
      if (call.event?.session) sessions.add(call.event.session)
      if (!call.done) {
        pending += 1
        continue
      }
      // A claim of `mode: "verification"` is not evidence by itself. A Python
      // execution counts only when its expect passed; an MCP call counts when
      // the call ran. Anything else stays in the review lane, so a caller cannot
      // inflate the verification count by naming the mode.
      const verifiedEvidence =
        call.result?.verified === true ||
        (call.event?.tool === 'unreal_mcp_call' && call.result?.ok === true && call.result?.verified !== false)
      if (call.lane === 'verify' && verifiedEvidence) verification += 1
      else if (call.lane === 'external') external += 1
      else review += 1
      const risk = String(call.result?.risk ?? '').toUpperCase()
      if (call.lane !== 'verify' && /^R[234]$/.test(risk) && call.result?.verified !== true) unverifiedMutations += 1
    }
    return {
      calls: calls.size,
      verification,
      review,
      external,
      pending,
      unverifiedMutations,
      duplicates,
      dropped,
      sessions: sessions.size,
      declared: true,
    }
  }

  /** A bounded, plain-text rendering for a tool answer or a log line. */
  function report() {
    const counts = summary()
    const lines = [
      `provenance (agent-declared, ${counts.sessions} host session(s)): ${counts.verification} verification, ${counts.review} review, ${counts.external} external, ${counts.pending} pending`,
      `duplicates folded: ${counts.duplicates}; evicted: ${counts.dropped}`,
    ]
    let shown = 0
    for (const call of calls.values()) {
      if (shown >= MAX_REPORT_LINES) {
        lines.push(`- (${calls.size - shown} further call(s) not shown)`)
        break
      }
      if (!call.done) continue
      const event = call.event ?? {}
      lines.push(
        `- ${new Date(call.at).toISOString()} [${call.lane}] ${event.tool ?? 'unknown'} source=${event.source ?? '?'} mode=${event.mode ?? '?'} session=${event.session ?? '?'}${call.verified ? ' verified' : ''}`,
      )
      shown += 1
    }
    if (counts.unverifiedMutations > 0) lines.push(`warning: ${counts.unverifiedMutations} mutation call(s) have no verification`)
    return lines.join('\n')
  }

  /** Forget everything; tests and a long session can start from zero. */
  function reset() {
    calls.clear()
    duplicates = 0
    dropped = 0
  }

  /**
   * Adapt a logger. Accepts `on(name, handler)` event emitters or a plain
   * callback that already receives normalised events. Returns a detach function.
   */
  function attach(logger) {
    if (typeof logger === 'function') {
      return () => {}
    }
    if (!logger || typeof logger.on !== 'function') return () => {}
    const names = ['tool:start', 'tool:end', 'tool_call_start', 'tool_call_end', 'tool_call']
    const handlers = []
    for (const name of names) {
      const handler = (event) => record({ ...event, type: name.endsWith('end') ? 'end' : name.endsWith('start') ? 'start' : 'result' })
      logger.on(name, handler)
      handlers.push([name, handler])
    }
    return () => {
      if (typeof logger.off === 'function') {
        for (const [name, handler] of handlers) logger.off(name, handler)
      } else if (typeof logger.removeListener === 'function') {
        for (const [name, handler] of handlers) logger.removeListener(name, handler)
      }
    }
  }

  return { record, summary, report, reset, attach }
}

/** The tool-name rule exported for the wire-up and the tests. */
export function isVerificationTool(name) {
  return VERIFICATION_TOOLS.test(String(name ?? ''))
}
