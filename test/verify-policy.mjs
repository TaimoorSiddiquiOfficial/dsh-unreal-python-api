#!/usr/bin/env node
/**
 * Behaviour-level test for the verification-expression policy.
 *
 * The plugin's execution envelope is Python, so this test runs the envelope the
 * plugin actually generates through a real interpreter, with a stand-in `unreal`
 * module (`test/fixtures/unrealstub/unreal.py`) that prints every call it sees.
 * A refused verification must therefore fail in the real evaluator AND leave no
 * trace in the stub — the callable it named was never reached.
 *
 * No editor, no project, no destructive call: the stub is the only Unreal.
 */
import assert from 'node:assert'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildScript } from '../lib/execute.js'

const here = dirname(fileURLToPath(import.meta.url))
const stubRoot = join(here, 'fixtures', 'unrealstub')
const RESULT_PREFIX = 'UPAPI_EXEC '

function findPython() {
  for (const candidate of ['python', 'python3', 'py']) {
    const probe = spawnSync(candidate, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' })
    if (probe.status === 0 && (probe.stdout ?? '').trim() === '3') return candidate
  }
  return null
}

const python = findPython()
if (python === null) {
  console.log('verify policy: no python 3 on PATH, SKIPPED (the envelope needs a real interpreter)')
  process.exit(0)
}

const workdir = await mkdtemp(join(tmpdir(), 'upapi-verify-'))
let cases = 0

/** Run one generated envelope through the real interpreter and return its result. */
function run({ code, verify }) {
  const file = join(workdir, `case-${cases}.py`)
  cases += 1
  writeFileSync(file, buildScript({ code, verify }))
  const child = spawnSync(python, [file], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: stubRoot },
  })
  const line = (child.stdout ?? '').split('\n').find((entry) => entry.startsWith(RESULT_PREFIX))
  assert.ok(line, `the envelope printed a result line (stderr: ${(child.stderr ?? '').trim()})`)
  return { ...JSON.parse(line.slice(RESULT_PREFIX.length)), stdout: child.stdout ?? '' }
}

/** Assert a verification was refused and the refused callable never ran. */
function refused(label, call, pattern) {
  const out = run(call)
  assert.ok(out.verify !== null && typeof out.verify === 'object' && 'error' in out.verify, `${label}: the expect was refused`)
  assert.match(out.verify.error, pattern, `${label}: the refusal explains itself`)
  assert.ok(!/UPAPI_STUB delete_asset/.test(out.stdout), `${label}: the refused callable never ran`)
  console.log(`verify policy: ${label}: OK`)
}

/** Assert a verification was accepted with the expected value. */
function accepted(label, call, expected) {
  const out = run(call)
  assert.deepEqual(out.verify, expected, `${label}: the expect evaluated to the expected value`)
  assert.ok(!/UPAPI_STUB delete_asset/.test(out.stdout), `${label}: no destructive callable ran`)
  console.log(`verify policy: ${label}: OK`)
}

accepted(
  'an approved read-only query',
  { code: "result = unreal.EditorAssetLibrary.does_asset_exist('/Game/__upapi_missing_asset__')", verify: 'result is False' },
  true,
)
accepted(
  'comparisons and boolean operators',
  { code: 'result = 42', verify: 'result == 42 and len([1, 2]) == 2 and sorted([3, 1, 2]) == [1, 2, 3]' },
  true,
)
accepted(
  'indexing a value the code computed',
  { code: "names = ['first', 'second']", verify: "names[0] == 'first' and len(names) == 2" },
  true,
)

refused('a direct destructive call', { code: 'result = 1', verify: "unreal.EditorAssetLibrary.delete_asset('/Game/X')" }, /approved read-only query/)
refused(
  'a destructive callable behind a benign name',
  { code: 'mut = unreal.EditorAssetLibrary.delete_asset', verify: "mut('/Game/X') or True" },
  /may not call mut/,
)
refused(
  'a destructive callable inside a dictionary',
  { code: 'ops = {"remove": unreal.EditorAssetLibrary.delete_asset}', verify: "ops['remove']('/Game/X') or True" },
  /computed target/,
)
refused(
  'a callable resolved with getattr',
  { code: 'result = 1', verify: "getattr(unreal.EditorAssetLibrary, 'delete_asset')('/Game/X') or True" },
  /computed target/,
)
refused('eval inside the expect', { code: 'result = 1', verify: "eval('1')" }, /may not call eval/)
refused('exec inside the expect', { code: 'result = 1', verify: "exec('x = 1')" }, /may not call exec/)
refused('a lambda', { code: 'result = 1', verify: '(lambda: 1)()' }, /computed target/)
refused('an assignment expression', { code: 'result = 1', verify: '(x := 1) == 1' }, /NamedExpr/)
refused('attribute assignment', { code: 'result = 1', verify: 'unreal.SystemLibrary.marker = 1' }, /SyntaxError|invalid syntax/)
refused('invalid syntax', { code: 'result = 1', verify: 'result ==' }, /SyntaxError|invalid syntax/)
refused('a comprehension', { code: 'result = 1', verify: '[entry for entry in [1]]' }, /ListComp/)
refused('a bare alias value', { code: 'mut = unreal.EditorAssetLibrary.delete_asset', verify: 'mut' }, /may not use mut/)

const failedMain = run({ code: "raise RuntimeError('boom')", verify: "unreal.EditorAssetLibrary.delete_asset('/Game/X')" })
assert.equal(failedMain.ok, false, 'the main code failed')
assert.equal(failedMain.verify, null, 'a failed run never evaluates its expect')
assert.match(failedMain.error, /RuntimeError/, 'the main failure is reported')
assert.ok(!/UPAPI_STUB delete_asset/.test(failedMain.stdout), 'main failure leaves the destructive callable untouched')
console.log('verify policy: a failed run skips its expect: OK')

await rm(workdir, { recursive: true, force: true })
console.log(`VERIFY POLICY OK (${python}, ${cases} envelopes)`)
