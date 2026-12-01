/**
 * Contract tests for the process-lifetime counters.
 *
 * Nothing here touches the editor: the point is that the counters stay bounded,
 * never throw, and render exactly what they counted.
 */

import assert from 'node:assert/strict'
import { createTelemetry, renderMetrics, KNOWN_COUNTERS } from '../lib/telemetry.js'

let clock = 1_000
const telemetry = createTelemetry({ now: () => clock })

assert.equal(telemetry.snapshot().counters['mcp.rpc'], undefined)

telemetry.bump('mcp.rpc')
telemetry.bump('mcp.rpc', 2)
clock += 500
telemetry.bump('audit.pages', 3)
assert.equal(telemetry.snapshot().counters['mcp.rpc'], 3, 'counters accumulate')
assert.equal(telemetry.snapshot().counters['audit.pages'], 3, 'a weight is honoured')
assert.equal(telemetry.snapshot().uptimeMs, 500, 'uptime comes from the injected clock')

// A counter must never be able to break the call it measures.
telemetry.bump(undefined)
telemetry.bump('mcp.rpc', Number.NaN)
assert.equal(telemetry.snapshot().counters.unknown, 1, 'a non-string name is counted, not thrown on')
assert.equal(telemetry.snapshot().counters['mcp.rpc'], 4, 'a non-finite weight counts as one')

// Bounded names: past the cap the rest is summarised, not silently lost.
for (let index = 0; index < 80; index += 1) telemetry.bump(`custom.${index}`)
const bounded = telemetry.snapshot()
assert.ok(Object.keys(bounded.counters).length <= 64, 'the counter map stays bounded')
assert.ok(bounded.overflow > 0, 'overflowed names are counted as overflow')

// Failures are a bounded ring, newest last.
for (let index = 0; index < 30; index += 1) telemetry.fail('mcp.timeout', { code: `E${index}` })
const failures = telemetry.snapshot().failures
assert.equal(failures.length, 20, 'only the newest failures are kept')
assert.equal(failures.at(-1).code, 'E29', 'the newest failure is last')
assert.match(failures.at(-1).at, /^\d{4}-\d{2}-\d{2}T/, 'failures carry an ISO timestamp')

// Rendering names what was counted.
const rendered = renderMetrics(telemetry.snapshot())
assert.match(rendered, /metrics: \d+ counter\(s\) since/, 'the header counts the counters')
assert.match(rendered, /- mcp\.rpc: 4/, 'a known counter is rendered')
assert.match(rendered, /last 20 failure\(s\)/, 'failures are summarised')
assert.match(rendered, /further counter name\(s\) dropped at the cap/, 'overflow is stated, not hidden')

// reset() really clears.
telemetry.reset()
assert.deepEqual(telemetry.snapshot().counters, {}, 'reset clears the counters')
assert.deepEqual(telemetry.snapshot().failures, [], 'reset clears the failures')

// The known list is a fixed, bounded vocabulary.
assert.ok(KNOWN_COUNTERS.length <= 32, 'the known counter list stays small')
assert.equal(new Set(KNOWN_COUNTERS).size, KNOWN_COUNTERS.length, 'known counters are unique')

console.log('TELEMETRY SMOKE OK')
