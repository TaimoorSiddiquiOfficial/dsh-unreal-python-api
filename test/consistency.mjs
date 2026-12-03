/**
 * Release consistency: the version, the changelog, the documented tool list and the
 * implemented scout actions must all be the same release.
 *
 * Run: node test/consistency.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const changelog = readFileSync('CHANGELOG.md', 'utf8')
const readme = readFileSync('README.md', 'utf8')
const detail = readFileSync('docs/DETAIL.md', 'utf8')
const index = readFileSync('index.js', 'utf8')
const projectIntel = readFileSync('lib/project-intel.js', 'utf8')

// 1. The published version is the newest changelog entry, not a promise.
const changelogVersion = /^## (\d+\.\d+\.\d+)/m.exec(changelog)?.[1]
assert.equal(changelogVersion, pkg.version, 'package.json version must equal the newest CHANGELOG heading')

// 2. Every registered tool is documented in both places.
const registered = [...index.matchAll(/name: '(unreal_[a-z_]+)'/g)].map((match) => match[1])
assert.equal(registered.length, 13, `the plugin registers thirteen tools, found ${registered.length}`)
assert.equal(new Set(registered).size, 13, 'a registered tool name appears twice in index.js')
assert.ok(readme.includes('**13 tools**'), 'README must state the registered tool count')
for (const tool of new Set(registered)) {
  assert.ok(readme.includes(`\`${tool}\``), `README must list ${tool}`)
  assert.ok(detail.includes(tool), `docs/DETAIL.md must describe ${tool}`)
}

// 3. The scout action list in the docs is the implemented one (base actions + audit).
const baseActions = /export const SCOUT_ACTIONS = \[([^\]]*)\]/.exec(projectIntel)?.[1]
assert.ok(baseActions !== undefined, 'SCOUT_ACTIONS must be exported')
const actions = [...baseActions.matchAll(/'([a-z]+)'/g)].map((match) => match[1])
assert.deepEqual(actions, ['type', 'stats', 'search', 'references'], 'the base scout actions changed; update the docs check')
assert.ok(index.includes("SCOUT_ACTIONS.join(', ')}, audit."), 'index.js must advertise the audit action alongside the base ones')
for (const action of [...actions, 'audit']) {
  assert.ok(detail.includes(action), `docs/DETAIL.md must name the scout action ${action}`)
}

// 4. The documented tier lines name exactly the registered tools. The runtime
// registration path is checked behaviourally in test/registration.mjs; this
// check keeps the two documents honest without re-deriving tiers from source
// text (the 1.63.0 gate made every tool conditional, so a code-side "tier"
// regex would certify an architecture the code no longer has).
const documentedTier = (label) => {
  const line = new RegExp(`${label} tier: (.+)`, 'm').exec(detail)?.[1] ?? ''
  return [...line.matchAll(/`(unreal_[a-z_]+)`/g)].map((match) => match[1])
}
const documented = new Set([...documentedTier('General'), ...documentedTier('Development')])
assert.deepEqual([...documented].sort(), [...new Set(registered)].sort(), 'docs/DETAIL.md tier lines must name exactly the registered tools')

// 5. The declared Node floor is the Host's, not a stale guess.
assert.equal(pkg.engines?.node, '>=24.9.0', 'engines.node must match the Host floor (>=24.9.0)')

// 6. The package ships what the release checklist says it ships, and does not
// leak CI-only or dev-only artifacts.
const files = pkg.files ?? []
for (const entry of ['lib', 'docs', 'client.js', 'index.js', 'Scripts/allowlist-drift.mjs', 'Scripts/epic-read-surface.mjs']) {
  assert.ok(files.includes(entry), `package files[] must include ${entry}`)
}
for (const excluded of ['profiling', 'Scripts/publish-gate.mjs', 'Scripts/verify-packed.mjs']) {
  assert.ok(!files.includes(excluded), `package files[] must not ship ${excluded}`)
}

console.log(`consistency: version ${pkg.version}, ${new Set(registered).size} tools, ${actions.length + 1} scout actions: OK`)
