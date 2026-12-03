// Every plugin tool is gated on the workspace being an Unreal workspace.
// The gate is pure; this test proves the three answers that matter:
// a project (or a folder inside it) is admitted, a plain folder is refused,
// and an excluded folder stays refused even when it holds a project.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createScopeGate, resolveScope } from '../lib/scope.js'

const root = mkdtempSync(path.join(tmpdir(), 'upapi-scope-'))
const project = path.join(root, 'Game')
const worktree = path.join(project, '.agents', 'worktrees', 'run')
const plain = path.join(root, 'plain')
const excluded = path.join(root, 'Excluded')
mkdirSync(worktree, { recursive: true })
mkdirSync(plain, { recursive: true })
mkdirSync(excluded, { recursive: true })
writeFileSync(path.join(project, 'Game.uproject'), '{}')
writeFileSync(path.join(excluded, 'Other.uproject'), '{}')

function admitsAt(directory, scope, exclude = []) {
  const resolved = resolveScope({ scope, exclude })
  const gate = createScopeGate({ resolved, directoryOf: () => directory })
  return gate.admits({})
}

// A project root and a folder deep inside it are Unreal workspaces.
assert.equal(admitsAt(project, 'unreal-project'), true)
assert.equal(admitsAt(worktree, 'unreal-project'), true)
// A plain folder has no project marker anywhere above it.
assert.equal(admitsAt(path.join(root, 'nowhere'), 'unreal-project'), false)
// An excluded folder is refused even though it carries a project.
assert.equal(admitsAt(excluded, 'unreal-project', [excluded]), false)
// `anywhere` with no exclusion is the explicit opt-out.
assert.equal(admitsAt(plain, 'anywhere'), true)
// `workspaces` admits the listed root's tree and nothing else.
const other = resolveScope({ scope: 'workspaces', workspaces: [plain] })
assert.equal(createScopeGate({ resolved: other, directoryOf: () => worktree }).admits({}), false)
const listed = resolveScope({ scope: 'workspaces', workspaces: [project] })
assert.equal(createScopeGate({ resolved: listed, directoryOf: () => worktree }).admits({}), true)

console.log('SCOPE GATE OK')
