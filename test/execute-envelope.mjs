/**
 * The execution envelope is evidence only when it carries this call's token.
 *
 * A script can print anything, including a line that looks like a result, so the
 * parser must ignore unmarked lines and accept only the envelope printed for the
 * token this call generated. These tests run the real builder and parser without
 * an editor.
 */

import assert from 'node:assert/strict'
import { buildScript, executePython, parseExecutionResult } from '../lib/execute.js'

const tokenOf = (script) => {
  const match = /_upapi_token = "([0-9a-f]+)"/.exec(script)
  assert.ok(match, 'the envelope script carries a per-call token')
  return match[1]
}

const envelope = (token, result) => `UPAPI_EXEC ${token} ${JSON.stringify(result)}`

// 1. A forged line without the token is not a result.
{
  const script = buildScript({ code: 'print(1)', token: 'a'.repeat(32) })
  assert.throws(
    () => parseExecutionResult({ output: [{ output: 'UPAPI_EXEC {"ok":true,"verify":true}' }] }, tokenOf(script)),
    (error) => error.code === 'protocol',
    'an unmarked line is refused, not parsed',
  )
}

// 2. The marked line wins even when a forged line comes first.
{
  const script = buildScript({ code: 'print(1)', token: 'b'.repeat(32) })
  const token = tokenOf(script)
  const parsed = parseExecutionResult(
    { output: [{ output: ['UPAPI_EXEC {"ok":true,"verify":true}', envelope(token, { ok: false, error: 'boom' })].join('\n') }] },
    token,
  )
  assert.equal(parsed.ok, false, 'the forged success did not become the result')
  assert.equal(parsed.error, 'boom')
}

// 3. Two marked lines resolve to the last one, the envelope printed at the end.
{
  const script = buildScript({ code: 'print(1)', token: 'c'.repeat(32) })
  const token = tokenOf(script)
  const parsed = parseExecutionResult(
    { output: [{ output: [envelope(token, { ok: false }), envelope(token, { ok: true })].join('\n') }] },
    token,
  )
  assert.equal(parsed.ok, true, 'the final envelope is the result')
}

// 4. A token from another call is not this call's evidence.
{
  assert.throws(
    () => parseExecutionResult({ output: [{ output: envelope('d'.repeat(32), { ok: true }) }] }, 'e'.repeat(32)),
    (error) => error.code === 'protocol',
  )
}

// 5. Every call gets its own token.
{
  const seen = []
  const capture = { runScript: async (script) => { seen.push(tokenOf(script)); return { output: [{ output: envelope(tokenOf(script), { ok: true }) }] } } }
  await executePython({ client: capture, code: 'print(1)', risk: 'R0' })
  await executePython({ client: capture, code: 'print(1)', risk: 'R0' })
  assert.equal(seen.length, 2)
  assert.notEqual(seen[0], seen[1], 'two calls cannot share a token')
}

// A fake client answers with the envelope for the token it was handed.
const fakeClient = (result) => ({
  runScript: async (script) => ({ output: [{ output: envelope(tokenOf(script), result) }] }),
})

// 6. Successful code with no expect is executed, not verified.
{
  const answer = await executePython({ client: fakeClient({ ok: true }), code: 'print(1)', risk: 'R0' })
  assert.equal(answer.ok, true)
  assert.equal(answer.executed, true, 'the code ran')
  assert.equal(answer.verified, false, 'without an assertion there is nothing to verify')
}

// 7. An expect that passed is the only path to verified.
{
  const answer = await executePython({ client: fakeClient({ ok: true, verify: true }), code: 'print(1)', risk: 'R2', verify: 'True' })
  assert.equal(answer.verified, true)
}

// 8. An expect that failed is not verified.
{
  const answer = await executePython({ client: fakeClient({ ok: true, verify: false }), code: 'print(1)', risk: 'R2', verify: 'False' })
  assert.equal(answer.ok, true)
  assert.equal(answer.executed, true)
  assert.equal(answer.verified, false)
}

console.log('EXECUTE ENVELOPE OK')
