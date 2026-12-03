// Tools are offered only when the workspace folder itself is an Unreal project
// (.uproject) or plugin (.uplugin). A parent project does NOT count, and a plain
// folder never counts.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createScopeGate, resolveScope } from '../lib/scope.js'

const root = mkdtempSync(path.join(tmpdir(), 'upapi-scope-'))
const project = path.join(root, 'Game')
const plugin = path.join(root, 'MyPlugin')
const nested = path.join(project, 'Source', 'Game')
const plain = path.join(root, 'plain')
const excluded = path.join(root, 'Excluded')
mkdirSync(nested, { recursive: true })
mkdirSync(plugin, { recursive: true })
mkdirSync(plain, { recursive: true })
mkdirSync(excluded, { recursive: true })
writeFileSync(path.join(project, 'Game.uproject'), '{}')
writeFileSync(path.join(plugin, 'MyPlugin.uplugin'), '{}')
writeFileSync(path.join(excluded, 'Other.uproject'), '{}')

function admitsAt(directory, scope, exclude = []) {
  const resolved = resolveScope({ scope, exclude })
  const gate = createScopeGate({ resolved, directoryOf: () => directory })
  return gate.admits({})
}

// The workspace folder itself must hold the marker.
assert.equal(admitsAt(project, 'unreal-project'), true, 'a project root is admitted')
assert.equal(admitsAt(plugin, 'unreal-project'), true, 'a plugin root is admitted')
// A folder inside a project is not the project root: no marker of its own.
assert.equal(admitsAt(nested, 'unreal-project'), false, 'a nested folder inside a project is not admitted')
assert.equal(admitsAt(path.join(root, 'nowhere'), 'unreal-project'), false, 'a plain folder is not admitted')
// Exclusions still win over a marker.
assert.equal(admitsAt(excluded, 'unreal-project', [excluded]), false, 'an excluded project folder is refused')
// `anywhere` with no exclusion remains the explicit opt-out.
assert.equal(admitsAt(plain, 'anywhere'), true, 'anywhere admits a plain folder')
// `workspaces` admits the listed root's tree and nothing else.
const other = resolveScope({ scope: 'workspaces', workspaces: [plain] })
assert.equal(createScopeGate({ resolved: other, directoryOf: () => project }).admits({}), false)
const listed = resolveScope({ scope: 'workspaces', workspaces: [project] })
assert.equal(createScopeGate({ resolved: listed, directoryOf: () => nested }).admits({}), true)

console.log('SCOPE GATE OK')
