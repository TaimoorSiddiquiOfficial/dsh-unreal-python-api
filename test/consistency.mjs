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
assert.ok(registered.length >= 11, `expected the tool set, found ${registered.length}`)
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

// 4. The documented tiers are the implemented tiers, tool for tool — not just names
// that happen to appear somewhere in the document.
const documentedTier = (label) => {
  const line = new RegExp(`${label} tier: (.+)`, 'm').exec(detail)?.[1] ?? ''
  return [...line.matchAll(/`(unreal_[a-z_]+)`/g)].map((match) => match[1]).sort()
}
const codeTier = (fn) => {
  const pattern = new RegExp(`register${fn}\\(\\s*defineTool\\(\\{[\\s\\S]{0,400}?name: '(unreal_[a-z_]+)'`, 'g')
  return [...index.matchAll(pattern)].map((match) => match[1]).sort()
}
const generalTools = codeTier('General')
const developmentTools = codeTier('Development')
assert.equal(generalTools.length + developmentTools.length, new Set(registered).size, 'every registered tool belongs to exactly one tier')
assert.deepEqual(documentedTier('General'), generalTools, 'docs/DETAIL.md general tier must list exactly the registerGeneral tools')
assert.deepEqual(documentedTier('Development'), developmentTools, 'docs/DETAIL.md development tier must list exactly the registerDevelopment tools')
assert.deepEqual(
  developmentTools,
  ['unreal_mcp_call', 'unreal_python_execute', 'unreal_python_settings', 'unreal_python_tool_builder'],
  'the gated set is the write path, the gateway call, and its own setting',
)

// 5. The package ships what the release checklist says it ships.
const files = pkg.files ?? []
for (const entry of ['lib', 'docs', 'profiling', 'client.js', 'index.js']) {
  assert.ok(files.includes(entry), `package files[] must include ${entry}`)
}

console.log(`consistency: version ${pkg.version}, ${new Set(registered).size} tools, ${actions.length + 1} scout actions: OK`)
