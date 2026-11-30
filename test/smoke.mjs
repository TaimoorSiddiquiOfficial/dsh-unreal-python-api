/**
 * Exercises the plugin's data path against the live documentation, without the
 * DSH runtime: download and parse the inventory, search it, list members, read
 * a page's syntax, and build a scaffold from verified symbols.
 *
 * Run: node test/smoke.mjs
 */

import assert from 'node:assert/strict'
import { listChildren, loadInventory, pageUrl, resolveCacheDir, searchSymbols, summarize } from '../lib/inventory.js'
import { readSymbolDoc } from '../lib/docs.js'
import { buildToolset } from '../lib/builder.js'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Parse a generated artifact with its own language's compiler. */
function assertParses(label, text, extension) {
  if (text === '') return
  const file = join(mkdtempSync(join(tmpdir(), 'unreal-python-api-')), `artifact.${extension}`)
  writeFileSync(file, text)
  if (extension === 'mjs') {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
  } else {
    try {
      execFileSync('python', ['-c', `import ast, pathlib; ast.parse(pathlib.Path(${JSON.stringify(file)}).read_text(encoding="utf-8"))`], { stdio: 'pipe' })
    } catch (error) {
      if (error.code === 'ENOENT') {
        console.log(`  ${label}: python is not on PATH, parse check skipped`)
        return
      }
      throw error
    }
  }
  console.log(`  ${label}: parses as ${extension}`)
}

const DOC_BASE_URL = 'https://dev.epicgames.com/documentation/en-us/unreal-engine/python-api/'
const cacheDir = resolveCacheDir()
console.log(`cache dir: ${cacheDir}`)

const startedAt = Date.now()
const loaded = await loadInventory({ docBaseUrl: DOC_BASE_URL, cacheDir, refreshHours: 24, timeoutMs: 60_000 })
const { inventory, version, source } = loaded
console.log(`inventory: version=${version} symbols=${inventory.names.length} source=${source} in ${Date.now() - startedAt}ms`)
console.log(`inventory url: ${loaded.url}`)
const counts = summarize(inventory).map((entry) => `${entry.kind}=${entry.count}`).join(' ')
console.log(`kinds: ${counts}`)

assert.equal(version, '5.8', 'published inventory reports 5.8')
assert.ok(inventory.names.length > 60_000, `expected the full inventory, saw ${inventory.names.length}`)
assert.ok(summarize(inventory).some((entry) => entry.kind === 'class'), 'inventory carries classes')

const search = searchSymbols(inventory, { query: 'set_actor_scale3d', limit: 5 })
console.log(`\nsearch "set_actor_scale3d": ${search.total} matches`)
for (const match of search.matches) console.log(`  ${match.name} [${match.kind}] ${match.url}`)
assert.ok(search.matches.some((match) => match.name === 'unreal.Actor.set_actor_scale3d'), 'exact member found')
assert.ok(search.matches[0].name === 'unreal.Actor.set_actor_scale3d', 'exact match ranks first')
assert.ok(search.matches[0].url.endsWith('#unreal.Actor.set_actor_scale3d'), `url points at the member anchor: ${search.matches[0].url}`)

const broad = searchSymbols(inventory, { query: 'save_asset', kind: 'method', limit: 5 })
console.log(`\nsearch "save_asset" (methods only): ${broad.total} matches, first=${broad.matches[0]?.name}`)
assert.ok(broad.total > 0, 'found documented save_asset methods')
assert.ok(broad.matches.every((match) => match.kind === 'method'), 'kind filter holds')

const members = listChildren(inventory, { parent: 'unreal.EditorAssetLibrary', limit: 8 })
console.log(`\nunreal.EditorAssetLibrary: ${members.total} direct members (${members.counts.map((entry) => `${entry.kind}=${entry.count}`).join(' ')})`)
for (const row of members.rows) console.log(`  ${row.name} [${row.kind}]`)
assert.ok(members.total > 20, 'EditorAssetLibrary exposes members')
assert.ok(members.rows.every((row) => !row.name.slice('unreal.EditorAssetLibrary.'.length).includes('.')), 'direct members only')

const position = inventory.index.get('unreal.Actor.set_actor_scale3d')
assert.ok(position !== undefined, 'inventory indexes the symbol for page lookup')
const syntax = await readSymbolDoc({
  docBaseUrl: DOC_BASE_URL,
  symbol: 'unreal.Actor.set_actor_scale3d',
  uri: inventory.uris[position],
  kind: 'method',
  timeoutMs: 60_000,
})
console.log(`\nsyntax ${syntax.symbol} (resolved=${syntax.resolved})`)
console.log(`  signature: ${syntax.signature}`)
console.log(`  summary: ${syntax.description}`)
for (const parameter of syntax.parameters) console.log(`  param: ${parameter.name} - ${parameter.text}`)
console.log(`  returns: ${syntax.returns}`)
console.log(`  url: ${syntax.url}`)
assert.equal(syntax.resolved, true, 'page carries an anchor for the symbol')
assert.ok(syntax.signature.includes('set_actor_scale3d'), 'signature names the symbol')
assert.ok(syntax.url.startsWith(DOC_BASE_URL), 'url is absolute')
assert.ok(syntax.url.endsWith('#unreal.Actor.set_actor_scale3d'), `syntax url is anchored to the symbol: ${syntax.url}`)

const missing = await readSymbolDoc({
  docBaseUrl: DOC_BASE_URL,
  symbol: 'unreal.Nothing.here',
  uri: inventory.uris[position],
  kind: 'method',
  timeoutMs: 60_000,
})
assert.equal(missing.resolved, false, 'an absent symbol is reported unresolved, never invented')
console.log(`\nabsent symbol reported unresolved: ${missing.note}`)

const resolveSymbol = (symbol) => {
  const at = inventory.index.get(symbol)
  if (at === undefined) return { found: false }
  return { found: true, kind: inventory.kinds[at].replace('py:', ''), url: pageUrl(DOC_BASE_URL, inventory.uris[at], symbol) }
}

const built = buildToolset(
  {
    toolsetName: 'SmokeTestTools',
    description: 'Smoke-test toolset for the Unreal Python API plugin.',
    tools: [
      {
        name: 'read_actor_scale',
        description: 'Reads an actor scale through the documented API.',
        parameters: [{ name: 'actor', type: 'unreal.Actor', description: 'Actor to read.' }],
        returns: 'unreal.Vector',
        symbols: ['unreal.Actor.get_actor_scale3d', 'unreal.Actor.get_actor_scale3d_nonexistent'],
      },
      {
        name: 'save_dirty',
        description: 'Saves every dirty package.',
        symbols: ['unreal.EditorAssetLibrary.save_asset'],
      },
    ],
  },
  resolveSymbol,
)

const frozen = buildToolset(
  Object.freeze({
    toolsetName: 'FrozenArgs',
    description: 'Regression: tool arguments arrive non-extensible.',
    tools: Object.freeze([
      Object.freeze({
        name: 'read_scale',
        description: 'Reads an actor scale.',
        parameters: Object.freeze([Object.freeze({ name: 'actor', type: 'unreal.Actor', description: 'Actor to read.' })]),
        returns: 'unreal.Vector',
        symbols: Object.freeze(['unreal.Actor.get_actor_scale3d']),
      }),
    ]),
  }),
  resolveSymbol,
)
assert.ok(
  frozen.code.includes('def read_scale(actor: unreal.Actor) -> unreal.Vector:'),
  'frozen tool arguments build without mutating the caller input',
)
console.log('frozen-argument regression: ok')

console.log(`\nscaffold: verified=${built.verified.length} unresolved=${built.unresolved.length}`)
for (const note of built.notes) console.log(`  note: ${note}`)
assert.equal(built.unresolved.length, 1, 'the invented symbol is reported, not written')
assert.ok(built.unresolved[0].startsWith('unreal.Actor.get_actor_scale3d_nonexistent'), 'the invented symbol is named')
assert.ok(built.code.includes('class SmokeTestTools(unreal.ToolsetDefinition)'), 'toolset class emitted')
assert.ok(built.code.includes('@tool_call'), 'tools are decorated with the UE 5.8 tool_call decorator')
assert.ok(built.code.includes('from toolset_registry import tool_call'), 'the generated import matches the shipped module')
assert.ok(built.code.includes('@tool_call') && !built.code.includes('@toolset_registry.tool_call'), 'no stale registry object decorator')
assert.ok(built.code.includes('def read_actor_scale(actor: unreal.Actor) -> unreal.Vector:'), 'annotated signature emitted')
assert.ok(built.code.includes('unreal.Actor.get_actor_scale3d https://'), 'verified symbol recorded with its page')
assert.ok(built.code.includes('#unreal.Actor.get_actor_scale3d'), 'verified symbol deep-links to its anchor')
assert.ok(!built.code.includes('nonexistent'), 'unresolved symbol kept out of the code')
assert.ok(built.code.includes('register_toolset_class'), 'registration emitted')
assert.ok(built.testCode.includes('class SmokeTestToolsTestCase(ToolCallTestCase)'), 'test skeleton emitted')

// --- the two market-facing styles: MCP descriptors and a DSH tool module -------
const builderInput = (style) => ({
  toolsetName: 'TerritoryTools',
  description: 'Manage TerritoryFramework territory state from the editor.',
  style,
  testModule: 'territory_tools',
  tools: [
    {
      name: 'save_dirty_assets',
      description: 'Save every dirty asset in the project.',
      parameters: [{ name: 'only_if_is_dirty', type: 'bool', description: 'Skip clean assets.' }],
      returns: 'bool',
      symbols: ['unreal.EditorAssetLibrary.save_asset', 'unreal.NotARealSymbol'],
    },
  ],
})

const mcp = buildToolset(builderInput('mcp_tool'), resolveSymbol)
assert.equal(mcp.style, 'mcp_tool')
const descriptor = JSON.parse(mcp.code)
assert.equal(descriptor.tools.length, 1)
assert.equal(descriptor.tools[0].name, 'save_dirty_assets')
assert.equal(descriptor.tools[0].inputSchema.additionalProperties, false)
assert.deepEqual(descriptor.tools[0].inputSchema.required, ['only_if_is_dirty'])
assert.equal(descriptor.tools[0].inputSchema.properties.only_if_is_dirty.type, 'boolean')
assert.ok(!mcp.code.includes('NotARealSymbol'), 'unverified symbol stays out of the descriptor')
assert.ok(mcp.testCode.includes('TOOL_SPEC = json.loads'), 'handler module carries the descriptors')
assert.ok(mcp.testCode.includes('raise NotImplementedError'), 'handler body is unimplemented')

const dsh = buildToolset(builderInput('dsh_tool'), resolveSymbol)
assert.equal(dsh.style, 'dsh_tool')
assert.ok(dsh.code.includes("from '@deepseek-ai/dsh-tools'"), 'DSH module imports defineTool')
assert.ok(dsh.code.includes('additionalProperties: false'), 'DSH output schema is closed')
assert.ok(dsh.code.includes('export function registerTools(ctx)'), 'DSH module registers through ctx.tools')
assert.ok(!dsh.code.includes('NotARealSymbol'), 'unverified symbol stays out of the DSH module')
assert.ok(dsh.testCode.includes('registerTools'), 'DSH test exercises registration')
assert.ok(!/object path/.test(dsh.code), 'an undescribed primitive parameter gets no invented description')
assert.ok(!/object path/.test(built.code), 'the toolset module invents no description either')

assert.throws(() => buildToolset(builderInput('nope'), resolveSymbol), /unsupported style/)

// --- workspace scope: the setting that makes the plugin workspace specific ----
import { createScopeGate, describeScope, inScope, resolveScope } from '../lib/scope.js'

const TDA = 'D:\\HOP TRENDY UNREAL\\Unreal Projects\\TDA'
const anywhere = resolveScope({ scope: 'anywhere' })
assert.equal(inScope('D:/anywhere/at/all', anywhere), true, 'anywhere admits every directory')
assert.equal(inScope(undefined, anywhere), true, 'anywhere admits even an unknown directory')

const listed = resolveScope({ scope: 'workspaces', workspaces: [TDA] })
assert.equal(inScope(join(TDA, 'Source'), listed), true, 'a subdirectory of a listed workspace is admitted')
assert.equal(inScope(TDA, listed), true, 'the workspace root is admitted')
assert.equal(inScope('D:\\HOP TRENDY UNREAL\\Unreal Projects\\TDA2', listed), false, 'a sibling with a shared prefix is not admitted')
assert.equal(inScope('D:\\HOP TRENDY UNREAL\\DSH Plugins', listed), false, 'an unrelated directory is not admitted')
assert.equal(inScope(undefined, listed), false, 'an unknown directory is not admitted')
assert.throws(() => resolveScope({ scope: 'workspaces' }), /needs at least one entry/, 'workspaces scope needs roots')
assert.throws(() => resolveScope({ scope: 'sometimes' }), /unsupported scope/, 'unknown scopes are rejected')

const projectRoot = mkdtempSync(join(tmpdir(), 'unreal-project-'))
writeFileSync(join(projectRoot, 'Smoke.uproject'), '{}')
const nested = join(projectRoot, 'Source', 'Smoke')
mkdirSync(nested, { recursive: true })
const projectScope = resolveScope({ scope: 'unreal-project' })
assert.equal(inScope(nested, projectScope), true, 'a directory inside an Unreal project is admitted')
assert.equal(inScope(projectRoot, projectScope), true, 'the project root is admitted')
assert.equal(inScope(mkdtempSync(join(tmpdir(), 'unreal-plain-')), projectScope), false, 'a directory without a .uproject is not admitted')
assert.equal(inScope(projectRoot, resolveScope({ scope: 'unreal-project', projectMarkers: ['MyPlugin.uplugin'] })), false, 'a configured marker list replaces the default')

let fakeDirectory = TDA
const gate = createScopeGate({ resolved: listed, directoryOf: () => fakeDirectory })
const agent = { session: { id: 'smoke' } }
assert.equal(gate.admits(agent), true, 'the gate admits the configured workspace')
fakeDirectory = 'D:\\somewhere\\else'
assert.equal(gate.admits(agent), false, 'the gate rejects another workspace')
const broken = createScopeGate({
  resolved: listed,
  directoryOf: () => {
    throw new Error('no directory')
  },
})
assert.equal(broken.admits(agent), false, 'a failing directory lookup rejects instead of throwing')
console.log(`scope: ${describeScope(projectScope)}`)

// --- exclusions: a named workspace is never offered the development tier -----
const excluded = resolveScope({ scope: 'anywhere', exclude: ['D:\\\\HOPRELAY'] })
assert.equal(inScope('D:\\\\HOPRELAY', excluded), false, 'an excluded root is not admitted even when scope is anywhere')
assert.equal(inScope('D:\\\\HOPRELAY\\\\Install', excluded), false, 'an excluded subdirectory is not admitted')
assert.equal(inScope(TDA, excluded), true, 'other workspaces are still admitted')
assert.equal(inScope('D:\\\\HOPRELAY2', excluded), true, 'a sibling sharing the prefix stays admitted')
assert.match(describeScope(excluded), /except D:\\\\HOPRELAY/, 'the prompt text names the exclusion')

const includedThenExcluded = resolveScope({
  scope: 'workspaces',
  workspaces: [TDA],
  exclude: [join(TDA, 'Intermediate')],
})
assert.equal(inScope(join(TDA, 'Source'), includedThenExcluded), true, 'included paths stay admitted')
assert.equal(inScope(join(TDA, 'Intermediate'), includedThenExcluded), false, 'an exclusion inside an included root wins')

const projectExcluded = resolveScope({ scope: 'unreal-project', exclude: [projectRoot] })
assert.equal(inScope(nested, projectExcluded), false, 'an exclusion beats Unreal project detection')

const noStatGate = createScopeGate({
  resolved: excluded,
  directoryOf: () => 'D:\\\\HOPRELAY',
  fs: {
    readdirSync: () => {
      throw new Error('must not list the disk')
    },
  },
})
assert.equal(noStatGate.admits(agent), false, 'an exclusion rejects without listing the disk')
assert.equal(describeScope(excluded), 'every workspace except D:\\\\HOPRELAY', 'the exclusion is described plainly')

// --- the plugin module itself: exports and configuration defaults -------------
// The module imports the host-provided '@deepseek-ai/*' packages, which are not
// present on a bare checkout or in CI, so these checks run only where the harness
// is installed.
import { createRequire } from 'node:module'

const requireHost = createRequire(import.meta.url)

/** Whether the host packages this module imports can be resolved. */
function hostPackagesAvailable() {
  try {
    requireHost.resolve('@deepseek-ai/dsh-tools/package.json')
    requireHost.resolve('@deepseek-ai/schemastery/package.json')
    return true
  } catch {
    return false
  }
}

const hostReady = hostPackagesAvailable()
if (!hostReady) {
  console.log('host packages (@deepseek-ai/*) are not installed here; export, configuration and apply() checks skipped')
}

if (hostReady) {
const plugin = await import('../index.js')
assert.equal(plugin.name, 'unreal-python-api')
assert.deepEqual(plugin.inject, ['tools', 'systemPrompt', 'workingDirectory'])
assert.equal(typeof plugin.apply, 'function')
const defaults = plugin.Config({})
assert.equal(defaults.scope, 'anywhere', 'tools stay available everywhere by default')
assert.deepEqual(defaults.workspaces, [])
assert.deepEqual(defaults.projectMarkers, ['.uproject'])
const configured = plugin.Config({ scope: 'workspaces', workspaces: [TDA] })
assert.equal(configured.scope, 'workspaces')
assert.deepEqual(configured.workspaces, [TDA])
console.log('scope + configuration defaults: OK')

// --- apply(): the registration path, with and without a scope ----------------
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

const openContext = fakeContext(() => TDA)
plugin.apply(openContext, plugin.Config({}))
assert.equal(openContext.registered.length, 4, 'default scope registers four tools')
assert.ok(openContext.registered.every((entry) => entry.options.when === undefined), 'default scope attaches no condition')
assert.equal(openContext.sections.length, 1, 'default scope registers one prompt section')

const scopedContext = fakeContext((session) => (session.id === 'inside' ? join(TDA, 'Source') : 'D:\\elsewhere'))
plugin.apply(scopedContext, plugin.Config({ scope: 'workspaces', workspaces: [TDA] }))
assert.equal(scopedContext.registered.length, 4, 'a scoped install still registers four tools')
const gated = scopedContext.registered.filter((entry) => typeof entry.options.when === 'function')
assert.equal(gated.length, 1, 'only the development tier is gated')
assert.equal(gated[0].definition.name, 'unreal_python_tool_builder', 'the development tier is the tool builder')
const general = scopedContext.registered
  .filter((entry) => entry.options.when === undefined)
  .map((entry) => entry.definition.name)
  .sort()
assert.deepEqual(general, ['unreal_python_search', 'unreal_python_syntax', 'unreal_python_tools_list'], 'the general tier carries no condition')
const condition = gated[0].options.when
assert.equal(await condition({ agent: { session: { id: 'inside' } } }), true, 'the condition admits the configured workspace')
assert.equal(await condition({ agent: { session: { id: 'outside' } } }), false, 'the condition rejects another workspace')
assert.match(scopedContext.sections[0].text, /admitted only inside/, 'the prompt section says where the development tool applies')
console.log('apply(): general tier always on, development tier scoped: OK')
}

// --- every generated artifact must parse in its own language -------------------
console.log('parse checks:')
assertParses('toolset module', built.code, 'py')
assertParses('toolset test module', built.testCode, 'py')
assertParses('mcp handler module', mcp.testCode, 'py')
assertParses('dsh tool module', dsh.code, 'mjs')
assertParses('dsh test module', dsh.testCode, 'mjs')
console.log('extra styles: mcp_tool + dsh_tool OK')
console.log('\n--- generated MCP descriptors ---')
console.log(mcp.code)
console.log('--- generated DSH tool module ---')
console.log(dsh.code)

console.log('\n--- generated toolset code ---')
console.log(built.code)
console.log('--- generated test code ---')
console.log(built.testCode)
console.log('\nSMOKE OK')
