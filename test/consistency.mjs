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

// 4. The development tier in the docs is the development tier in the code.
const developmentTools = ['unreal_python_tool_builder', 'unreal_python_execute', 'unreal_python_settings']
for (const tool of developmentTools) {
  const registration = new RegExp(`registerDevelopment\\(\\s*defineTool\\(\\{\\s*name: '${tool}'`, 's')
  assert.match(index, registration, `${tool} must be registered on the development tier`)
}
assert.match(detail, /development tier/i, 'docs/DETAIL.md must name the development tier')

// 5. The package ships what the release checklist says it ships.
const files = pkg.files ?? []
for (const entry of ['lib', 'docs', 'profiling', 'client.js', 'index.js']) {
  assert.ok(files.includes(entry), `package files[] must include ${entry}`)
}

console.log(`consistency: version ${pkg.version}, ${new Set(registered).size} tools, ${actions.length + 1} scout actions: OK`)
