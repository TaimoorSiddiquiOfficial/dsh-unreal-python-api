/**
 * The boundary the last audit broke: a leaked key and a bypassable policy.
 *
 * Two layers are asserted here. The monolith policy is pure, so it runs
 * everywhere. The settings guard needs the Host packages because it drives the
 * registered tool; on a machine without them it is skipped loudly rather than
 * silently passing.
 */

import { isMissingHostPackage } from './support/host-import.mjs'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'

import { assertEpicCall, assertMonolithCall } from '../lib/mcp-policy.js'

// --- policy: normalise, then deny before the opt-in -------------------------

assert.throws(
  () => assertMonolithCall('editor_query', { action: 'run_python' }, { allowMutations: true }),
  /not available through the gateway/,
  'run_python is refused even with mutations allowed',
)
assert.throws(
  () => assertMonolithCall('editor_query', { action: '  RUN_CONSOLE_COMMAND ' }, { allowMutations: true }),
  /console command is arbitrary code/,
  'whitespace and case do not reach the console command',
)
assert.throws(
  () => assertMonolithCall('editor_query', { action: 'Run_Console_Command' }, {}),
  /console command is arbitrary code/,
  'the deny runs before the read-only message, so the reason is accurate',
)
assert.doesNotThrow(
  () => assertMonolithCall('editor_query', { action: '  GET_VIEWPORT_INFO ' }, {}),
  'a padded read action is normalised and admitted',
)
assert.doesNotThrow(
  () => assertEpicCall('FabToolset.FabToolset', 'SearchFabListings', {}),
  'the Epic read check is unchanged',
)
console.log('security: policy refuses normalized code execution first: OK')

// --- settings: masked output and an explicit endpoint change ----------------

let plugin
try {
  plugin = await import('../index.js')
} catch (error) {
  if (!isMissingHostPackage(error)) throw error
  console.log('host packages (@deepseek-ai/*) are not installed here; settings guard test skipped')
  process.exit(0)
}

const NS = 'dsh-unreal-python-api'

function fakeContext(workspace, forms) {
  const registered = []
  return {
    registered,
    settings: {
      describe: async () => forms,
      mutate: async (ns, ops) => {
        const row = forms.find((form) => form.ns === ns)
        row.revision += 1
        for (const op of ops) {
          if (op.op === 'set') row.value[op.path[0]] = op.value
          else delete row.value[op.path[0]]
        }
      },
    },
    tools: { register: (definition) => registered.push(definition) },
    systemPrompt: { section: () => () => {} },
    workingDirectory: { get: () => workspace },
  }
}

const workspace = await mkdtemp(path.join(tmpdir(), 'upapi-security-'))
const forms = [{
  ns: NS,
  revision: 1,
  value: {
    scope: 'anywhere',
    workspaces: [],
    exclude: [],
    obsidianUrl: 'https://notes-api.hoptrendy.io/mcp',
    obsidianApiKey: 'stored-secret-value',
  },
}]
const ctx = fakeContext(workspace, forms)
plugin.apply(ctx, plugin.Config({}))
const tool = ctx.registered.find((definition) => definition.name === 'unreal_python_settings')
assert.ok(tool !== undefined, 'the settings tool is registered')

const call = (args) => tool.execute({ action: 'set', ...args }, { agent: {} })

// 1. A stored key plus a new endpoint is refused without confirmation.
await assert.rejects(
  () => call({ obsidianUrl: 'https://other.example/mcp' }),
  /needs confirm "apply"/,
  'an endpoint change with a stored key needs confirmation',
)
assert.equal(forms[0].value.obsidianUrl, 'https://notes-api.hoptrendy.io/mcp', 'the refused change wrote nothing')

// 2. Rotation is refused the same way.
await assert.rejects(() => call({ obsidianApiKey: 'rotated-secret' }), /needs confirm "apply"/)
assert.equal(forms[0].value.obsidianApiKey, 'stored-secret-value', 'the stored key is untouched')

// 3. Cleartext and credential-bearing URLs are refused at write time.
await assert.rejects(
  () => call({ obsidianUrl: 'http://evil.example/mcp', confirm: 'apply' }),
  /must use https/,
  'http to a remote host is refused before it is stored',
)
await assert.rejects(
  () => call({ obsidianUrl: 'https://user:pass@notes.example/mcp', confirm: 'apply' }),
  /must not carry credentials/,
  'a URL that embeds credentials is refused',
)

// 4. The confirmed change lands, and the returned value is masked.
const changed = await call({ obsidianUrl: 'https://notes.example/mcp', confirm: 'apply' })
assert.equal(changed.changed, true)
assert.equal(changed.value.obsidianApiKey, '***', 'the set response masks the key')
assert.equal(changed.value.obsidianApiKeySet, true, 'the response still says a key is stored')
assert.equal(forms[0].value.obsidianUrl, 'https://notes.example/mcp', 'the confirmed endpoint is written')

// 5. A first key (nothing stored) needs no confirmation.
delete forms[0].value.obsidianApiKey
const first = await call({ obsidianApiKey: '  fresh-secret  ' })
assert.equal(first.value.obsidianApiKey, '***', 'the first set response is masked too')
assert.equal(forms[0].value.obsidianApiKey, 'fresh-secret', 'the key is trimmed and stored')

console.log('security: settings mask the key and fence endpoint changes: OK')
