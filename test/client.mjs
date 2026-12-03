/**
 * Smoke test for the browser half (`client.js`) without a browser.
 *
 * It stands in for the Web module loader and for React, then asserts the three
 * things that fail silently in a real deployment: the module id, the slot the
 * page registers into, and the atomic write the form submits.
 */
import assert from 'node:assert/strict'

// --- stand-ins for the browser runtime -------------------------------------

/** Element stub returned by the fake createElement. */
function element(type, props, children) {
  return { type, props: { ...(props ?? {}), children } }
}

const react = {
  createElement: (type, props, ...children) => element(type, props, children),
  // Hooks work outside a component tree because none of them own state here.
  useMemo: (factory) => factory(),
  useSyncExternalStore: (_subscribe, read) => read(),
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
}

let captured

globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      captured = spec
    },
  },
}

await import('../client.js')

/** The fake `require` the loader hands to the factory. */
const require = (specifier) => {
  if (specifier === 'react') return react
  throw new Error(`unexpected require: ${specifier}`)
}

/** Depth-first search through the element stub tree. */
function find(node, predicate) {
  if (node === null || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (predicate(node)) return node
  return find(node.props?.children, predicate)
}

/** Every element of a type in the stub tree. */
function findAll(node, type) {
  const hits = []
  const walk = (current) => {
    if (current === null || typeof current !== 'object') return
    if (Array.isArray(current)) {
      current.forEach(walk)
      return
    }
    if (current.type === type) hits.push(current)
    walk(current.props?.children)
  }
  walk(node)
  return hits
}

// --- module identity -------------------------------------------------------

assert.ok(captured !== undefined, 'the module loader received a registration')
assert.equal(captured.id, 'dsh-unreal-python-api', 'module id is the package name, as the loader requires')
assert.equal(typeof captured.factory, 'function')
console.log('client: module id and factory shape: OK')

const plugin = captured.factory(require)

assert.deepEqual(plugin.inject, ['slots', 'configForms'])
assert.equal(typeof plugin.apply, 'function')
assert.equal(plugin.internals.PACKAGE_NAME, 'dsh-unreal-python-api')
assert.deepEqual(plugin.internals.SCOPES, ['anywhere', 'unreal-project', 'workspaces'])
console.log('client: declared services and constants: OK')

// --- pure helpers ----------------------------------------------------------

const { parseLines, formatLines, buildOps, resetOps } = plugin.internals

assert.deepEqual(parseLines('  D:/a \n\n D:/b, D:/c \r\n'), ['D:/a', 'D:/b', 'D:/c'])
assert.deepEqual(parseLines(undefined), [])
assert.equal(formatLines(['D:/a', 'D:/b']), 'D:/a\nD:/b')
assert.equal(formatLines(undefined), '')

const ops = buildOps({ scope: 'workspaces', workspaces: 'D:/a\nD:/b', exclude: 'D:/no' })
assert.deepEqual(ops, [
  { op: 'set', path: ['scope'], value: 'workspaces' },
  { op: 'set', path: ['workspaces'], value: ['D:/a', 'D:/b'] },
  { op: 'set', path: ['exclude'], value: ['D:/no'] },
])
assert.deepEqual(resetOps(), [
  { op: 'unset', path: ['scope'] },
  { op: 'unset', path: ['workspaces'] },
  { op: 'unset', path: ['exclude'] },
  { op: 'unset', path: ['knowledgeEnabled'] },
  { op: 'unset', path: ['knowledgeDir'] },
  { op: 'unset', path: ['workspaceScopedStorage'] },
  { op: 'unset', path: ['obsidianUrl'] },
  { op: 'unset', path: ['obsidianApiKey'] },
  { op: 'unset', path: ['obsidianAuthHeader'] },
  { op: 'unset', path: ['obsidianAuthScheme'] },
  { op: 'unset', path: ['obsidianVaultPath'] },
  { op: 'unset', path: ['obsidianMirror'] },
  { op: 'unset', path: ['obsidianAppendTool'] },
  { op: 'unset', path: ['obsidianAllowReplace'] },
  { op: 'unset', path: ['obsidianTimeoutMs'] },
  { op: 'unset', path: ['obsidianRetryMinutes'] },
  { op: 'unset', path: ['mcpAllowMutations'] },
  { op: 'unset', path: ['mcpTimeoutMs'] },
])
// A draft that carries the knowledge fields writes them; one that does not must
// never switch the layer off by omission.
const knowledgeOps = buildOps({
  scope: 'anywhere',
  workspaces: '',
  exclude: '',
  knowledgeEnabled: true,
  knowledgeDir: '  D:/Notes/Unreal  ',
})
assert.deepEqual(knowledgeOps.slice(3), [
  { op: 'set', path: ['knowledgeEnabled'], value: true },
  { op: 'set', path: ['knowledgeDir'], value: 'D:/Notes/Unreal' },
])
assert.equal(buildOps({ scope: 'anywhere', workspaces: '', exclude: '' }).length, 3)
// The Obsidian fields are written only when the draft carries them, and an empty
// key must never clear a stored one.
const obsidianOps = buildOps({
  scope: 'anywhere',
  workspaces: '',
  exclude: '',
  obsidianUrl: ' https://notes-api.example.com/mcp ',
  obsidianApiKey: '',
  obsidianAuthHeader: 'x-api-key',
  obsidianAuthScheme: 'Bearer',
  obsidianVaultPath: ' DSH/Unreal ',
  obsidianMirror: 'readwrite',
  obsidianAppendTool: ' vault_append ',
  obsidianAllowReplace: true,
  obsidianTimeoutMs: 15000,
  obsidianRetryMinutes: 30,
  mcpAllowMutations: true,
  mcpTimeoutMs: 70000,
})
assert.deepEqual(obsidianOps.slice(3), [
  { op: 'set', path: ['obsidianUrl'], value: 'https://notes-api.example.com/mcp' },
  { op: 'set', path: ['obsidianAuthHeader'], value: 'x-api-key' },
  { op: 'set', path: ['obsidianAuthScheme'], value: 'Bearer' },
  { op: 'set', path: ['obsidianVaultPath'], value: 'DSH/Unreal' },
  { op: 'set', path: ['obsidianMirror'], value: 'readwrite' },
  { op: 'set', path: ['obsidianAppendTool'], value: 'vault_append' },
  { op: 'set', path: ['obsidianAllowReplace'], value: true },
  { op: 'set', path: ['obsidianTimeoutMs'], value: 15000 },
  { op: 'set', path: ['obsidianRetryMinutes'], value: 30 },
  { op: 'set', path: ['mcpAllowMutations'], value: true },
  { op: 'set', path: ['mcpTimeoutMs'], value: 70000 },
])
// A retry value of 0 means "no timer", which is stored as an unset, not a 0.
assert.deepEqual(buildOps({
  scope: 'anywhere',
  workspaces: '',
  exclude: '',
  obsidianRetryMinutes: 0,
}).slice(3), [{ op: 'unset', path: ['obsidianRetryMinutes'] }])
const withKey = buildOps({
  scope: 'anywhere',
  workspaces: '',
  exclude: '',
  obsidianApiKey: '  secret-value  ',
})
assert.deepEqual(withKey.slice(3), [{ op: 'set', path: ['obsidianApiKey'], value: 'secret-value' }])
assert.equal(buildOps({ scope: 'anywhere', workspaces: '', exclude: '', obsidianMirror: 'sideways' }).length, 3)
console.log('client: draft to atomic write ops: OK')

// --- slot registration -----------------------------------------------------

const registered = []
let injection
let watched

const fakeForm = {
  getSnapshot: () => ({
    status: 'ready',
    value: {
      scope: 'workspaces',
      workspaces: ['D:/Projects/MyGame'],
      exclude: ['D:/HOPRELAY'],
      knowledgeEnabled: true,
      knowledgeDir: 'C:/Users/Example/AppData/Local/dsh-unreal-python-api/knowledge',
    },
    base: undefined,
    user: { scope: 'workspaces' },
    revision: 7,
    writable: true,
  }),
  subscribe: () => () => {},
  mutate: async () => true,
  set: async () => true,
  unset: async () => true,
}

const ctx = {
  configForms: {
    get: (namespace) => {
      assert.ok(
        ['dsh-unreal-python-api', 'unreal-python-api'].includes(namespace),
        'the page edits a bundle row namespace',
      )
      return fakeForm
    },
    whileServed: (namespaces, register) => {
      watched = namespaces
      const dispose = register(new Set(namespaces))
      return dispose
    },
  },
  slots: {
    inject: (name, callback) => {
      injection = name
      return callback()
    },
    register: (options, component) => {
      registered.push({ options, component })
      return () => {}
    },
  },
}

plugin.apply(ctx)

assert.equal(injection, 'plugins.bundle.config', 'the page waits for the bundle configuration slot')
assert.equal(watched, undefined, 'registration no longer waits for whileServed')
assert.equal(registered.length, 1)
assert.equal(registered[0].options.name, 'plugins.bundle.config')
assert.equal(registered[0].options.key, 'dsh-unreal-python-api', 'keyed by the bundle package name')
assert.equal(typeof registered[0].component, 'function')
console.log('client: registration into the bundle configuration slot: OK')

// --- rendering -------------------------------------------------------------

const page = registered[0].component

const summary = page({ view: 'summary' })
assert.equal(find(summary, (node) => node.type === 'p') !== undefined, true)
assert.equal(
  find(summary, (node) => typeof node.props?.children?.[0] === 'string')?.props.children[0],
  'Scope: workspaces',
)
console.log('client: summary view: OK')

const detail = page({ view: 'page' })
const selects = findAll(detail, 'select')
const areas = findAll(detail, 'textarea')
const buttons = findAll(detail, 'button')

assert.equal(selects.length, 3, 'scope, the auth header and the mirror mode')
assert.equal(selects[0].props.value, 'workspaces')
assert.deepEqual(
  selects[0].props.children.flat().map((option) => option.props.value),
  ['anywhere', 'unreal-project', 'workspaces'],
)
assert.deepEqual(
  selects[1].props.children.flat().map((option) => option.props.value),
  ['Authorization', 'x-api-key'],
)
assert.equal(selects[2].props.value, 'off')
assert.deepEqual(
  selects[2].props.children.flat().map((option) => option.props.value),
  ['off', 'append', 'readwrite'],
  'the card offers every mode the server accepts, so sync can be turned on here',
)
assert.equal(areas.length, 2, 'workspaces and exclude are both editable')
assert.equal(areas[0].props.value, 'D:/Projects/MyGame')
assert.equal(areas[1].props.value, 'D:/HOPRELAY')
assert.deepEqual(buttons.map((entry) => entry.props.children[0]), ['Use default location', 'Save', 'Reset to defaults'])
const inputs = findAll(detail, 'input')
assert.equal(inputs.length, 13, 'the three switches, the notes folder, eight Obsidian controls, and two gateway controls')
assert.equal(inputs[0].props.type, 'checkbox')
assert.equal(inputs[0].props.checked, true)
assert.equal(inputs[1].props.type, 'text')
assert.equal(inputs[1].props.value, 'C:/Users/Example/AppData/Local/dsh-unreal-python-api/knowledge')
assert.equal(inputs[2].props.type, 'text', 'the endpoint URL')
assert.equal(inputs[3].props.type, 'password', 'the key is never echoed back')
assert.equal(inputs[3].props.value, '', 'the stored key does not come back to the page')
assert.equal(inputs[4].props.value, 'Bearer')
assert.equal(inputs[5].props.value, 'DSH/Unreal')
assert.equal(inputs[6].props.type, 'checkbox', 'the workspace-folder switch')
assert.equal(inputs[6].props.id, 'upapi-workspace-folders')
assert.equal(inputs[6].props.checked, true, 'workspace folders are on by default')
assert.equal(inputs[7].props.type, 'text', 'the exact write-tool name')
assert.equal(inputs[7].props.id, 'upapi-obsidian-append-tool')
assert.equal(inputs[7].props.value, '')
assert.equal(inputs[7].props.placeholder, 'vault_append')
assert.equal(inputs[8].props.type, 'checkbox', 'the whole-note replace opt-in')
assert.equal(inputs[8].props.id, 'upapi-obsidian-allow-replace')
assert.equal(inputs[8].props.checked, false, 'a replace tool is refused by default')
assert.equal(inputs[9].props.type, 'number')
assert.equal(inputs[9].props.value, 10000)
assert.equal(inputs[10].props.type, 'number', 'the automatic retry interval')
assert.equal(inputs[10].props.id, 'upapi-obsidian-retry')
assert.equal(inputs[10].props.value, 0, 'retries are off by default')
assert.equal(inputs[11].props.type, 'checkbox', 'the MCP mutation opt-in')
assert.equal(inputs[11].props.id, 'upapi-mcp-allow-mutations')
assert.equal(inputs[11].props.checked, false, 'the gateway is read-only by default')
assert.equal(inputs[12].props.id, 'upapi-mcp-timeout')
assert.equal(inputs[12].props.value, 60000)
console.log('client: page view fields and controls: OK')

// A read-only profile must disable the write controls.
const unwritable = page({ view: 'page', })
assert.ok(selects[0].props.disabled === false, 'a writable form leaves the select enabled')
void unwritable

const originalSnapshot = fakeForm.getSnapshot
fakeForm.getSnapshot = () => ({ ...originalSnapshot(), writable: false })
const locked = page({ view: 'page' })
for (const control of [...findAll(locked, 'select'), ...findAll(locked, 'textarea'), ...findAll(locked, 'input')]) {
  assert.equal(control.props.disabled, true, 'a non-writable form disables its fields')
}
for (const control of findAll(locked, 'button')) {
  assert.equal(control.props.disabled, true, 'a non-writable form disables its buttons')
}
fakeForm.getSnapshot = originalSnapshot
console.log('client: read-only profile disables every control: OK')

console.log('CLIENT SMOKE OK')
