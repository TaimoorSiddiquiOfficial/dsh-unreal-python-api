// The two-agent boundary: a listener that folds duplicate and out-of-order
// tool events, and refuses to let a reviewer or an unknown source satisfy the
// verification lane.
import assert from 'node:assert/strict'
import { classifyEvent, createProvenanceTracker, isVerificationTool } from '../lib/provenance.js'

const tracker = createProvenanceTracker({ now: () => 1_700_000_000_000 })

// 1. One call: start then end, same callId, verification mode on the agent lane.
tracker.record({ callId: 'c1', type: 'start', tool: 'unreal_python_execute', source: 'agent', agent: 'lead', mode: 'verification' })
tracker.record({
  callId: 'c1',
  type: 'end',
  tool: 'unreal_python_execute',
  source: 'agent',
  agent: 'lead',
  mode: 'verification',
  result: { ok: true, verified: true, risk: 'R1' },
  done: true,
})
let summary = tracker.summary()
assert.equal(summary.calls, 1, 'start and end fold onto one call')
assert.equal(summary.verification, 1, 'an agent verification run counts once')
assert.equal(summary.duplicates, 0)
console.log('provenance: one call folds start+end into one verification: OK')

// 2. A replayed end event is a duplicate, not a second verification.
tracker.record({ callId: 'c1', type: 'end', tool: 'unreal_python_execute', source: 'agent', mode: 'verification', result: { ok: true } })
summary = tracker.summary()
assert.equal(summary.calls, 1)
assert.equal(summary.verification, 1)
assert.equal(summary.duplicates, 1, 'the replay is counted as a duplicate, not evidence')
console.log('provenance: duplicate events do not inflate the count: OK')

// 3. Out-of-order events merge on the same key.
tracker.record({
  callId: 'c2',
  type: 'end',
  tool: 'unreal_python_execute',
  source: 'agent',
  mode: 'verification',
  result: { ok: true, verified: true },
  done: true,
})
tracker.record({ callId: 'c2', type: 'start', tool: 'unreal_python_execute', source: 'agent', mode: 'verification' })
summary = tracker.summary()
assert.equal(summary.calls, 2)
assert.equal(summary.verification, 2)
console.log('provenance: out-of-order start/end merge: OK')

// 4. A reviewer is never promoted, even when it claims verification mode.
const reviewer = classifyEvent({
  tool: 'unreal_python_execute',
  source: 'agent:pr-reviewer',
  agent: 'pr reviewer',
  mode: 'verification',
})
assert.equal(reviewer.reviewer, true)
assert.equal(reviewer.verification, false)
assert.equal(reviewer.lane, 'review')
tracker.record({ callId: 'c3', tool: 'unreal_python_execute', source: 'agent:pr-reviewer', agent: 'pr reviewer', mode: 'verification', result: { ok: true } })
summary = tracker.summary()
assert.equal(summary.review, 1, 'the reviewer lands in the review lane')
assert.equal(summary.verification, 2, 'the reviewer did not add verification')
console.log('provenance: agent:pr reviewer never triggers verification: OK')

// 5. A user or external source is never an agent verification.
const userEvent = classifyEvent({ tool: 'unreal_python_execute', source: 'user', mode: 'verification' })
assert.equal(userEvent.verification, false)
assert.equal(userEvent.lane, 'external')
tracker.record({ callId: 'c4', tool: 'unreal_python_execute', source: 'user', mode: 'mutation', result: { ok: true, risk: 'R3' } })
summary = tracker.summary()
assert.equal(summary.external, 1)
assert.equal(summary.unverifiedMutations, 1, 'an external mutation without verification is reported')
console.log('provenance: user mutations stay external and unverified: OK')

// 6. A logger with on/off is plug-and-play, and detaching stops the flow.
const listeners = new Map()
let removed = 0
const logger = {
  on(name, handler) {
    if (!listeners.has(name)) listeners.set(name, new Set())
    listeners.get(name).add(handler)
  },
  off(name, handler) {
    removed += 1
    listeners.get(name)?.delete(handler)
  },
}
tracker.reset()
const detach = tracker.attach(logger)
const fire = (name, event) => {
  for (const handler of listeners.get(name) ?? []) handler(event)
}
fire('tool:start', { callId: 'L1', tool: 'unreal_python_execute', source: 'agent', mode: 'verification' })
fire('tool:end', { callId: 'L1', tool: 'unreal_python_execute', source: 'agent', mode: 'verification', result: { ok: true, verified: true } })
assert.equal(tracker.summary().verification, 1, 'the attached logger feeds the tracker')
detach()
assert.ok(removed >= 5, 'detach removes every handler it registered')
fire('tool:end', { callId: 'L2', tool: 'unreal_python_execute', source: 'agent', mode: 'verification', result: { ok: true } })
assert.equal(tracker.summary().calls, 1, 'nothing is recorded after detach')
console.log('provenance: attach/detach works on a plain emitter: OK')

// 7. Malformed input is refused, never thrown.
assert.deepEqual(tracker.record(null), { accepted: false, reason: 'invalid-event' })
assert.deepEqual(tracker.record('nope'), { accepted: false, reason: 'invalid-event' })
assert.equal(typeof tracker.report(), 'string')
assert.match(tracker.report(), /duplicates folded/)
assert.equal(isVerificationTool('pie_test'), false || isVerificationTool('editor_pie_test'))
console.log('provenance: malformed events and the report stay bounded: OK')

// 8. A caller's verification mode is not evidence on its own.
{
  tracker.reset()
  tracker.record({ callId: 'V1', type: 'start', tool: 'unreal_python_execute', source: 'agent', mode: 'verification' })
  tracker.record({ callId: 'V1', type: 'end', tool: 'unreal_python_execute', source: 'agent', mode: 'verification', result: { ok: true, executed: true, verified: false, risk: 'R1' } })
  assert.equal(tracker.summary().verification, 0, 'executed without an assertion is not verification')
  assert.equal(tracker.summary().review, 1, 'it stays in the review lane')

  tracker.reset()
  tracker.record({ callId: 'V2', type: 'start', tool: 'unreal_mcp_call', source: 'agent', mode: 'verification' })
  tracker.record({ callId: 'V2', type: 'end', tool: 'unreal_mcp_call', source: 'agent', mode: 'verification', result: { ok: true } })
  assert.equal(tracker.summary().verification, 1, 'an MCP verification call that ran counts')
}
console.log('provenance: mode alone cannot claim verification: OK')


// 9. The Host session anchors the declared identity: two sessions stay apart,
// and a call without a session is reported as unknown, never invented.
{
  tracker.reset()
  tracker.record({ callId: 'S1', type: 'start', tool: 'unreal_python_execute', source: 'agent', mode: 'verification', session: 'session-a' })
  tracker.record({ callId: 'S1', type: 'end', tool: 'unreal_python_execute', source: 'agent', mode: 'verification', session: 'session-a', result: { ok: true, verified: true }, done: true })
  tracker.record({ callId: 'S2', type: 'end', tool: 'unreal_mcp_call', source: 'agent', mode: 'verification', session: 'session-b', result: { ok: true }, done: true })
  tracker.record({ callId: 'S3', type: 'end', tool: 'unreal_mcp_call', source: 'agent', mode: 'inspection', result: { ok: true }, done: true })
  summary = tracker.summary()
  assert.equal(summary.sessions, 2, 'two distinct Host sessions are counted')
  assert.equal(summary.declared, true, 'the summary marks the counts as agent-declared')
  assert.equal(classifyEvent({ tool: 'x', source: 'agent', session: 'session-a' }).session, 'session-a')
  assert.equal(classifyEvent({ tool: 'x', source: 'agent' }).session, null, 'a missing session is null, not guessed')
  assert.match(tracker.report(), /session=session-a/, 'the report names the anchoring session')
  assert.match(tracker.report(), /agent-declared/, 'the header says the identity is declared')
}
console.log('provenance: host session anchors the declared identity: OK')

console.log('PROVENANCE OK')
