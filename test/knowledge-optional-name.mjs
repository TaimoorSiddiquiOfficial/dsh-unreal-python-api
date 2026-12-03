/**
 * Diagnostics, test, health and tombstones do not address a note, so the tool
 * schema must not demand a name for them. sync/append/read/queue still do — and
 * must refuse before any vault call, not with a TypeError mid-flight.
 */

import { isMissingHostPackage } from './support/host-import.mjs'
import assert from 'node:assert/strict'

let plugin
try {
  plugin = await import('../index.js')
} catch (error) {
  if (!isMissingHostPackage(error)) throw error
  console.log('host packages (@deepseek-ai/*) are not installed here; optional-name test skipped')
  process.exit(0)
}

const registered = []
plugin.apply({
  tools: { register: (definition) => registered.push(definition) },
  systemPrompt: { section: () => () => {} },
  workingDirectory: { get: () => process.cwd() },
}, plugin.Config({}))

const tool = registered.find((definition) => definition.name === 'unreal_knowledge_note')
assert.ok(tool !== undefined, 'the knowledge tool is registered')
assert.equal(tool.parameters.required.includes('name'), false, 'the note name is not in the schema required list')

for (const action of ['sync', 'append', 'read', 'queue']) {
  await assert.rejects(
    () => tool.execute({ action }, { agent: { session: {} } }),
    /needs a note name/,
    `${action} without a name is refused before any vault call`,
  )
}
console.log('knowledge: name is optional for name-less actions and still required for note actions: OK')
