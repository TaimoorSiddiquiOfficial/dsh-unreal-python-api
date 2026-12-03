/**
 * The registration truth: apply() is driven with a fake Host and the tools it
 * actually registers are compared with the documented tier lines. This is the
 * behavioural half of the docs contract; test/consistency.mjs only checks that
 * the two documents name the same set as the static scan.
 *
 * Run: node test/registration.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const plugin = await import('../index.js')
const detail = readFileSync('docs/DETAIL.md', 'utf8')

function fakeContext(directoryOf) {
  const registered = []
  const sections = []
  return {
    registered,
    sections,
    tools: {
      register(definition, options = {}) {
        registered.push({ definition, options })
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
    workingDirectory: { get: directoryOf },
  }
}

const open = fakeContext(() => process.cwd())
plugin.apply(open, plugin.Config({}))
assert.equal(typeof plugin.queueRetriesForTest, 'function', 'apply exposes the retry watcher')
assert.equal(await plugin.queueRetriesForTest({ obsidianRetryMinutes: 0 }, '/tmp/anywhere'), null,
  'retry off starts no scheduler')
const names = open.registered.map((entry) => entry.definition.name)
assert.equal(open.registered.length, 13, 'the default install registers thirteen tools')
assert.equal(new Set(names).size, names.length, 'no tool is registered twice')
assert.ok(open.registered.every((entry) => entry.options.when === undefined), 'an open install attaches no condition')

const documentedTier = (label) => {
  const line = new RegExp(`${label} tier: (.+)`, 'm').exec(detail)?.[1] ?? ''
  return [...line.matchAll(/`(unreal_[a-z_]+)`/g)].map((match) => match[1])
}
const documented = [...documentedTier('General'), ...documentedTier('Development')]
assert.deepEqual([...new Set(documented)].sort(), [...names].sort(), 'the documented tier lines are exactly the registered tools')

// A failure crossing the tool boundary carries its category and retryability.
const executeTool = open.registered.find((entry) => entry.definition.name === 'unreal_python_execute')
await assert.rejects(
  executeTool.definition.execute({ code: 'print(1)', risk: 'R9' }, {}),
  (error) => error.errorCode === 'invalid-request' && error.retryable === false,
  'a refused risk class is invalid-request, not a retryable outage',
)

const project = mkdtempSync(join(tmpdir(), 'upapi-registration-'))
try {
  writeFileSync(join(project, 'Registration.uproject'), '{}')
  const scoped = fakeContext((session) => (session.id === 'inside' ? join(project, 'Source') : join(tmpdir(), 'elsewhere')))
  plugin.apply(scoped, plugin.Config({ scope: 'workspaces', workspaces: [project] }))
  assert.equal(scoped.registered.length, 13, 'a scoped install still registers thirteen tools')
  const gated = scoped.registered.filter((entry) => typeof entry.options.when === 'function')
  assert.equal(gated.length, 13, 'every tool is conditional in a scoped install')
  const conditions = await Promise.all(gated.map((entry) => entry.options.when({ agent: { session: { id: 'inside' } } })))
  assert.ok(conditions.every(Boolean), 'the condition admits the configured project')
  for (const entry of gated) {
    assert.equal(await entry.options.when({ agent: { session: { id: 'outside' } } }), false, `${entry.definition.name} is refused outside the scope`)
  }
  assert.equal(scoped.sections.length, 1, 'a scoped install registers one prompt section')
  assert.match(scoped.sections[0].text, /available only inside/, 'the prompt says where the tools apply')
  for (const name of names) assert.ok(scoped.sections[0].text.includes(name), `the prompt names ${name}`)
} finally {
  rmSync(project, { recursive: true, force: true })
}
console.log('REGISTRATION OK (13 tools, docs = runtime, every tool gated)')
