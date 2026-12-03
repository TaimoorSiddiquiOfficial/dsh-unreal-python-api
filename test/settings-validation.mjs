/**
 * The settings tool's set action must range-check the numeric fields it writes,
 * so a value the card clamps with min/max cannot be smuggled in through the
 * tool path (the two write surfaces used to disagree: mcpTimeoutMs was checked
 * while obsidianTimeoutMs was not).
 *
 * Run: node test/settings-validation.mjs
 */

import assert from 'node:assert/strict'

const plugin = await import('../index.js')

const NS = 'dsh-unreal-python-api'

function fakeContext() {
  const registered = []
  return {
    registered,
    settings: {
      describe: async () => [{ ns: NS, revision: 1, value: {} }],
      mutate: async () => {},
    },
    tools: { register: (definition) => registered.push(definition) },
    systemPrompt: { section: () => () => {} },
    workingDirectory: { get: () => process.cwd() },
  }
}

const ctx = fakeContext()
plugin.apply(ctx, plugin.Config({}))
const settingsTool = ctx.registered.find((entry) => entry.name === 'unreal_python_settings')
assert.ok(settingsTool, 'the settings tool is registered')

const execute = (args) => settingsTool.execute(args)

// Out-of-range values are refused before they reach the settings service.
await assert.rejects(
  execute({ action: 'set', obsidianTimeoutMs: 999 }),
  /obsidianTimeoutMs must be between 1000 and 60000/,
)
await assert.rejects(
  execute({ action: 'set', obsidianTimeoutMs: 60001 }),
  /obsidianTimeoutMs must be between 1000 and 60000/,
)
await assert.rejects(
  execute({ action: 'set', mcpTimeoutMs: 1 }),
  /mcpTimeoutMs must be between 5000 and 110000/,
)
await assert.rejects(
  execute({ action: 'set', mcpTimeoutMs: 110001 }),
  /mcpTimeoutMs must be between 5000 and 110000/,
)

// The retry interval keeps its existing bound.
await assert.rejects(
  execute({ action: 'set', obsidianRetryMinutes: 1441 }),
  /obsidianRetryMinutes must be 0 to 1440/,
)

// A valid timeout still reaches the write path (mutate is a no-op here), so the
// range check is the only new gate, not a blanket refusal.
const result = await execute({ action: 'set', obsidianTimeoutMs: 5000 })
assert.equal(result.changed, true)

console.log('SETTINGS VALIDATION OK')
