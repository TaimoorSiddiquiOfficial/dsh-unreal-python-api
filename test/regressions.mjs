// Regression tests for defects found by reviewing shipped versions.
//
// Each case names the defect it locks down, so a future change that re-opens it
// fails here instead of in someone's editor.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveWriteTarget } from '../lib/audit.js'
import { inferRisk } from '../lib/execute.js'

const work = mkdtempSync(join(tmpdir(), 'upapi-regressions-'))
try {
  // 1.16.2: a link inside the project must not carry a write outside it.
  const project = join(work, 'Project')
  const outside = join(work, 'Outside')
  mkdirSync(join(project, 'Saved'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  symlinkSync(outside, join(project, 'link'), 'junction')

  assert.equal(
    resolveWriteTarget({ projectDir: project, target: 'Saved/report.json' }),
    join(project, 'Saved', 'report.json'),
    'a plain path inside the project still resolves',
  )
  assert.throws(
    () => resolveWriteTarget({ projectDir: project, target: 'link/report.json' }),
    /after following links/,
    'a link that leaves the project is refused',
  )
  assert.throws(
    () => resolveWriteTarget({ projectDir: project, target: '../Outside/report.json' }),
    /outside the project directory/,
    'a lexical escape is refused before any link is followed',
  )
  console.log('regressions: a link cannot carry an audit write outside the project: OK')

  // 1.16.2: destructive forms that never spell os.* or delete_* must not read R0.
  const destructive = [
    "Path('x').unlink()",
    "__import__('os').remove('x')",
    "getattr(unreal.EditorAssetLibrary, 'delete_asset')('/Game/X')",
    "os.rmdir('x')",
    "shutil.move('a', 'b')",
  ]
  for (const code of destructive) {
    assert.equal(inferRisk(code), 'R4', `${code} must be inferred as R4, not R0`)
  }
  const readOnly = [
    "print(unreal.EditorAssetLibrary.does_asset_exist('/Game/X'))",
    'value = len(list(range(10)))',
  ]
  for (const code of readOnly) {
    assert.equal(inferRisk(code), 'R0', `${code} must stay R0`)
  }
  console.log('regressions: destructive aliases are inferred as R4 and reads stay R0: OK')
  console.log('REGRESSIONS OK')
} finally {
  rmSync(work, { recursive: true, force: true })
}
