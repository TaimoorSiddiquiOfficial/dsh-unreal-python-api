import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ERROR_CLASSES, InventoryUnavailableError, classifyError, failureOf } from '../lib/errors.js'
import { loadInventory } from '../lib/inventory.js'
import { McpError } from '../lib/mcp-client.js'
import { executePython } from '../lib/execute.js'

// The categories are the contract: a caller reads the word, not the sentence.
assert.deepEqual(Object.keys(ERROR_CLASSES).sort(), [
  'aborted', 'conflict', 'internal', 'invalid-request', 'missing-source',
  'not-found', 'refused', 'timeout', 'transport', 'unauthorized', 'unavailable',
])

const cases = [
  [new McpError('timeout', 'the server did not answer in time'), 'timeout', true],
  [new McpError('aborted', 'the caller stopped the request'), 'aborted', true],
  [new McpError('disconnected', 'fetch failed'), 'transport', true],
  [new McpError('session-expired', 'gone'), 'transport', true],
  [new McpError('session-invalid', 'the session is gone'), 'transport', true],
  [new McpError('http', 'the endpoint answered HTTP 401'), 'unauthorized', false],
  [new McpError('unknown-tool', 'no such tool'), 'invalid-request', false],
  [Object.assign(new Error('open ENOENT'), { code: 'ENOENT' }), 'missing-source', false],
  [new Error('the operation was aborted'), 'aborted', true],
  [new Error('editor_query.run_python is not available through the gateway'), 'refused', false],
  [new Error('remote-changed: the note changed since the last sync'), 'conflict', false],
  [new Error('symbols must contain at least one symbol name'), 'invalid-request', false],
  [new Error('something odd happened'), 'internal', false],
]
for (const [error, category, retryable] of cases) {
  const classified = classifyError(error)
  assert.equal(classified.category, category, `${String(error.message)} -> ${category}`)
  assert.equal(classified.retryable, retryable, `${String(error.message)} retryable`)
}

const failure = failureOf(new McpError('timeout', 'timed out at 9316'))
assert.deepEqual(failure, { ok: false, error: 'timed out at 9316', errorCode: 'timeout', retryable: true })

// A missing inventory is not the same failure as an unreachable editor: the
// caller must be able to say "docs are absent" without reading the text.
const cacheDir = await mkdtemp(join(tmpdir(), 'upapi-taxonomy-'))
try {
  await assert.rejects(
    loadInventory({ docBaseUrl: 'http://127.0.0.1:9/', cacheDir, refreshHours: 0, timeoutMs: 400 }),
    (error) => error.code === 'inventory-unavailable' && classifyError(error).category === 'unavailable',
  )
} finally {
  await rm(cacheDir, { recursive: true, force: true })
}

// The classifier runs on the real validation path, not only on test doubles.
await assert.rejects(
  executePython({ client: {}, code: 'print(1)', risk: 'R9' }),
  (error) => classifyError(error).category === 'invalid-request',
)

console.log('ERROR TAXONOMY OK')
