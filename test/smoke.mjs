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
import { detectEngine, epicMcpEndpoint, epicStartHint } from '../lib/engine.js'
import { inspectProject } from '../lib/project.js'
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

const PROJECT = 'D:\\Projects\\MyGame'
const anywhere = resolveScope({ scope: 'anywhere' })
assert.equal(inScope('D:/anywhere/at/all', anywhere), true, 'anywhere admits every directory')
assert.equal(inScope(undefined, anywhere), true, 'anywhere admits even an unknown directory')

const listed = resolveScope({ scope: 'workspaces', workspaces: [PROJECT] })
assert.equal(inScope(join(PROJECT, 'Source'), listed), true, 'a subdirectory of a listed workspace is admitted')
assert.equal(inScope(PROJECT, listed), true, 'the workspace root is admitted')
assert.equal(inScope('D:\\Projects\\MyGame2', listed), false, 'a sibling with a shared prefix is not admitted')
assert.equal(inScope('D:\\Projects\\Plugins', listed), false, 'an unrelated directory is not admitted')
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

let fakeDirectory = PROJECT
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
assert.equal(inScope(PROJECT, excluded), true, 'other workspaces are still admitted')
assert.equal(inScope('D:\\\\HOPRELAY2', excluded), true, 'a sibling sharing the prefix stays admitted')
assert.match(describeScope(excluded), /except D:\\\\HOPRELAY/, 'the prompt text names the exclusion')

const includedThenExcluded = resolveScope({
  scope: 'workspaces',
  workspaces: [PROJECT],
  exclude: [join(PROJECT, 'Intermediate')],
})
assert.equal(inScope(join(PROJECT, 'Source'), includedThenExcluded), true, 'included paths stay admitted')
assert.equal(inScope(join(PROJECT, 'Intermediate'), includedThenExcluded), false, 'an exclusion inside an included root wins')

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

// --- the asset audit (read-only) -------------------------------------------
{
  const auditModule = await import('../lib/audit.js')
  const monolithModule = await import('../lib/monolith.js')

  assert.equal(auditModule.AUDIT_SCRIPT_MARKER, monolithModule.AUDIT_SCRIPT_MARKER, 'one marker string, not two')
  const script = auditModule.buildAuditScript({ paths: ['/Game/ProjectContent'], limit: 5 })
  assert.equal(script.startsWith(auditModule.AUDIT_SCRIPT_MARKER), true, 'script starts with the marker')
  assert.equal(script.includes('UPAPI_AUDIT '), true, 'script prints the result prefix')
  assert.equal(script.includes('include_hard_package_references'), true, 'script builds the struct field')
  assert.equal(script.includes('get_referencers'), true, 'script asks for reverse edges')

  const payload = { output: [{ output: 'noise' }, { output: `${auditModule.AUDIT_RESULT_PREFIX}{"mode":"scan","discovered":0,"offset":0,"rows":[],"failed":[],"truncated":false}` }] }
  assert.deepEqual(
    auditModule.parseAuditResult(payload),
    { mode: 'scan', discovered: 0, offset: 0, rows: [], failed: [], truncated: false },
    'result line parsed out of the output entries',
  )
  assert.throws(() => auditModule.parseAuditResult({ output: [] }), /no result line/, 'a silent run is an error, not an empty audit')
  assert.throws(() => auditModule.parseAuditResult({ output: [{ output: `${auditModule.AUDIT_RESULT_PREFIX}{oops` }] }), /unreadable JSON/, 'malformed json is reported')
  assert.equal(script.includes('"offset"'), true, 'the envelope is paged, so a complete scan is possible')
  assert.equal(script.includes('"resolve"'), true, 'the same envelope can check path existence')

  // Paging: every discovered package is accounted for, duplicates are rejected.
  const pages = [
    { mode: 'scan', discovered: 3, offset: 0, rows: [{ assetPath: '/Game/A' }, { assetPath: '/Game/B' }], failed: [], truncated: true },
    { mode: 'scan', discovered: 3, offset: 2, rows: [{ assetPath: '/Game/B' }, { assetPath: '/Game/C' }], failed: [{ path: '/Game/D', error: 'boom' }], truncated: false },
  ]
  const pagingClient = {
    runAudit: async () => ({ output: [{ output: `${auditModule.AUDIT_RESULT_PREFIX}${JSON.stringify(pages.shift())}` }] }),
  }
  const scanned = await auditModule.scanScope({ useManifest: false, client: pagingClient, paths: ['/Game'], chunkSize: 2 })
  assert.deepEqual(scanned.rows.map((row) => row.assetPath), ['/Game/A', '/Game/B', '/Game/C'], 'pages are merged without duplicates')
  assert.equal(scanned.skipped.length, 1, 'a duplicate path is rejected and counted')
  assert.equal(scanned.failed.length, 1, 'a failed asset is listed, never dropped silently')
  assert.equal(scanned.coverage.discovered, 3, 'coverage records what the registry reported')
  assert.equal(scanned.coverage.complete, true, 'complete means measured + failed covers discovered')
  assert.equal(scanned.coverage.truncated, false, 'a full scan is not truncated')

  // A3: coverage is counted from the envelope (registered → deduped → measured), and
  // a page that does not report it makes the metric unknown instead of a guess.
  const coveredPages = [
    { mode: 'scan', discovered: 3, offset: 0, rows: [{ assetPath: '/Game/A' }, { assetPath: '/Game/B' }], failed: [], truncated: true, coverage: { scopePaths: 1, registered: 4, deduped: 3, measured: 2, failed: 0 } },
    { mode: 'scan', discovered: 3, offset: 2, rows: [{ assetPath: '/Game/C' }], failed: [], truncated: false, coverage: { scopePaths: 1, registered: 3, deduped: 3, measured: 1, failed: 0 } },
  ]
  const coveredClient = {
    runAudit: async () => ({ output: [{ output: `${auditModule.AUDIT_RESULT_PREFIX}${JSON.stringify(coveredPages.shift())}` }] }),
  }
  const covered = await auditModule.scanScope({ useManifest: false, client: coveredClient, paths: ['/Game'], chunkSize: 2 })
  assert.equal(covered.coverage.registered, 4, 'registered is the scope size from one page, not a sum')
  assert.equal(covered.coverage.enumerated, 7, 'enumerated is the cost: every page re-reads the same scope')
  assert.equal(covered.coverage.scopePaths, 1, 'the scope path count is recorded')
  assert.equal(covered.coverage.duplicates, 0, 'duplicates come from the rejected-path list')
  const uncoveredClient = {
    runAudit: async () => ({ output: [{ output: `${auditModule.AUDIT_RESULT_PREFIX}${JSON.stringify({ mode: 'scan', discovered: 1, offset: 0, rows: [{ assetPath: '/Game/A' }], failed: [], truncated: false })}` }] }),
  }
  const uncovered = await auditModule.scanScope({ useManifest: false, client: uncoveredClient, paths: ['/Game'], chunkSize: 2 })
  assert.equal(uncovered.coverage.registered, null, 'a missing registry count is unknown, never zero')
  console.log('audit: coverage is counted from the envelope: OK')

  const coverageMarkdown = auditModule.renderAuditSummary(
    auditModule.summarizeAudit([{ assetPath: '/Game/A', assetClass: 'Blueprint', hardDependencies: [], softDependencies: [], referencers: [], fanIn: 0, fanOut: 0, isLoaded: false }], {
      coverage: { scopePaths: 1, registered: null, deduped: 1, measured: 1, failed: 0, duplicates: 0, pages: 1, complete: true, truncated: false },
    }),
    { projectDir: 'D:/Proj', generatedAt: 'now', coverage: { scopePaths: 1, registered: null, deduped: 1, measured: 1, failed: 0, duplicates: 0, pages: 1, complete: true, truncated: false } },
  )
  assert.match(coverageMarkdown, /registry entries returned by one page: unknown \(not reported by the envelope\)/, 'an unreported metric is printed as unknown')
  assert.match(coverageMarkdown, /de-duplicated asset packages: 1/, 'counted values are printed')
  // A4: a state the registry did not answer is unknown, never folded into a known one.
  console.log('audit: an unreported coverage metric prints as unknown: OK')
  const a4 = auditModule.summarizeAudit(
    [
      {
        assetPath: '/Game/NullDeps',
        assetClass: '',
        assetClassKnown: false,
        isLoaded: null,
        nullDependencies: true,
        nullReferencers: false,
        hardDependencies: [],
        softDependencies: [],
        referencers: [],
        hardDependencyCount: 0,
        softDependencyCount: 0,
        softHardOverlapCount: 0,
        fanIn: 0,
        fanOut: 0,
      },
      {
        assetPath: '/Game/Known',
        assetClass: 'Blueprint',
        assetClassKnown: true,
        isLoaded: false,
        nullDependencies: false,
        nullReferencers: true,
        hardDependencies: [],
        softDependencies: [],
        referencers: [],
        hardDependencyCount: 0,
        softDependencyCount: 0,
        softHardOverlapCount: 0,
        fanIn: 0,
        fanOut: 0,
      },
    ],
    { fanInThreshold: 25 },
  )
  assert.equal(a4.notLoadable, 1, 'a null loaded flag is not an unloaded asset')
  assert.equal(a4.unloaded, 1, 'only a false loaded flag counts as unloaded')
  assert.equal(a4.unknownClass, 1, 'an unreported class is its own bucket')
  assert.deepEqual(Object.keys(a4.byClass), ['Blueprint'], 'the unreported class never enters the distribution')
  assert.equal(a4.nullDependencies, 1, 'a null dependency read is counted separately')
  assert.equal(a4.nullReferencers, 1, 'a null referencer read is counted separately')
  assert.equal(a4.attributionConfidence, 'counted', 'counters make the attribution exact')
  assert.equal(a4.anomalies.some((entry) => entry.kind === 'dependency-read-returned-null'), true, 'the null read is exported as an anomaly')
  assert.equal(a4.anomalies.some((entry) => entry.kind === 'class-not-reported'), true, 'the unreported class is exported as an anomaly')
  const listOnly = auditModule.summarizeAudit([{ assetPath: '/Game/L', assetClass: 'Blueprint', isLoaded: false, hardDependencies: ['/Game/X'], softDependencies: [], referencers: [] }], { fanInThreshold: 25 })
  assert.equal(listOnly.attributionConfidence, 'list-derived', 'rows without counters are labelled list-derived')
  console.log('audit: unknown states stay separate from known ones: OK')

  // Named error codes, so a caller can branch without matching prose.
  assert.throws(() => auditModule.parseAuditResult({ output: [] }), (error) => error.code === 'audit-protocol')
  const stalledClient = {
    runAudit: async () => ({ output: [{ output: `${auditModule.AUDIT_RESULT_PREFIX}${JSON.stringify({ mode: 'scan', discovered: 5, offset: 0, rows: [], failed: [], truncated: true })}` }] }),
  }
  await assert.rejects(auditModule.scanScope({ useManifest: false, client: stalledClient, paths: ['/Game'] }), (error) => error.code === 'audit-incomplete')
  console.log('audit: incomplete scans fail with a named code: OK')

  const resolveClient = {
    runAudit: async () => ({
      output: [{ output: `${auditModule.AUDIT_RESULT_PREFIX}${JSON.stringify({ mode: 'resolve', answers: [{ path: '/Game/X', exists: true }, { path: '/Game/Y', exists: false }] })}` }],
    }),
  }
  const answers = await auditModule.checkPaths({ client: resolveClient, paths: ['/Game/X', '/Game/Y'] })
  assert.equal(answers.get('/Game/Y').exists, false, 'existence answers are keyed by path')

  const projectDir = join(tmpdir(), `upapi-audit-${process.pid}`)
  mkdirSync(projectDir, { recursive: true })
  assert.equal(auditModule.packageFilePath(projectDir, '/Game/A/B'), join(projectDir, 'Content', 'A', 'B.uasset'), 'game path maps to Content')
  assert.equal(auditModule.packageFilePath(projectDir, '/Engine/X/Y'), null, 'engine packages have no project file')
  const levelCandidates = auditModule.packageFileCandidates(projectDir, '/Game/Levels/L_One')
  assert.equal(levelCandidates[0].endsWith('.uasset'), true, 'a package is normally a .uasset')
  assert.equal(levelCandidates[1].endsWith('.umap'), true, 'a level can be a .umap, so both extensions are tried')

  const sizeFile = join(projectDir, 'Content', 'Sized.uasset')
  mkdirSync(join(projectDir, 'Content'), { recursive: true })
  writeFileSync(sizeFile, 'x'.repeat(1234))
  assert.equal(auditModule.diskBytes(projectDir, '/Game/Sized'), 1234, 'disk size comes from the package file')

  // A requested page larger than the envelope's clamp must not skip assets, and a
  // non-positive page must not become a one-asset crawl or a negative step.
  const clampClient = (total) => {
    let served = 0
    return {
      runAudit: async () => {
        const all = Array.from({ length: total }, (_, index) => `/Game/P${index}`)
        const start = served
        const rows = all.slice(start, start + 200).map((path) => ({ assetPath: path }))
        served = start + rows.length
        return { output: [{ output: `${auditModule.AUDIT_RESULT_PREFIX}${JSON.stringify({ mode: 'scan', discovered: total, offset: start, rows, failed: [], truncated: served < total })}` }] }
      },
    }
  }
  const clamped = await auditModule.scanScope({ useManifest: false, client: clampClient(450), paths: ['/Game'], chunkSize: 500 })
  assert.equal(clamped.rows.length, 450, 'a chunk larger than the clamp still measures every asset')
  assert.equal(clamped.coverage.complete, true, 'the clamped scan is complete')
  const zeroChunk = await auditModule.scanScope({ useManifest: false, client: clampClient(450), paths: ['/Game'], chunkSize: 0 })
  assert.equal(zeroChunk.rows.length, 450, 'a zero page size falls back instead of crawling')
  const negativeChunk = await auditModule.scanScope({ useManifest: false, client: clampClient(450), paths: ['/Game'], chunkSize: -5 })
  assert.equal(negativeChunk.rows.length, 450, 'a negative page size cannot step backwards')
  assert.equal(
    auditModule.buildAuditScript({ paths: ['/Game'], limit: 0 }).includes('\\"limit\\":200'),
    true,
    'buildAuditScript clamps a zero limit to the maximum',
  )
  const stalled = {
    runAudit: async () => ({ output: [{ output: `${auditModule.AUDIT_RESULT_PREFIX}${JSON.stringify({ mode: 'scan', discovered: 5, offset: 0, rows: [], failed: [], truncated: true })}` }] }),
  }
  await assert.rejects(
    () => auditModule.scanScope({ useManifest: false, client: stalled, paths: ['/Game'], chunkSize: 2 }),
    /made no progress/,
    'an empty page is an error, not an infinite loop',
  )

  // The scout is a read-only tool, so its two write options stay in the project.
  assert.equal(
    auditModule.resolveWriteTarget({ projectDir, target: 'docs/report.json' }),
    join(projectDir, 'docs', 'report.json'),
    'a relative target resolves inside the project',
  )
  assert.throws(
    () => auditModule.resolveWriteTarget({ projectDir, target: join(projectDir, '..', 'outside.json') }),
    /outside the project directory/,
    'a target outside the project is refused',
  )
  assert.throws(
    () => auditModule.resolveWriteTarget({ projectDir, target: join(tmpdir(), 'upapi-outside-report.json') }),
    /outside the project directory/,
    'an absolute outside target is refused',
  )
  assert.equal(auditModule.resolveWriteTarget({ projectDir, target: '' }), null, 'no target means no write')

  const rows = auditModule.withDiskSizes(projectDir, [
    { assetPath: '/Game/Sized', isLoaded: true, fanIn: 30, fanOut: 2, assetClass: 'Blueprint' },
    { assetPath: '/Game/Missing', isLoaded: false, fanIn: 1, fanOut: 1, assetClass: 'Blueprint' },
    { assetPath: '/Game/Unknown', isLoaded: null, fanIn: 0, fanOut: 0, assetClass: 'Texture2D' },
  ])
  assert.equal(rows[0].diskBytes, 1234, 'measured package size attached')
  assert.equal(rows[0].diskSource, 'filesystem', 'size provenance attached')
  assert.equal(rows[1].diskBytes, null, 'a package with no file is null, not zero')

  const summary = auditModule.summarizeAudit(rows, { fanInThreshold: 25 })
  assert.equal(summary.scanned, 3, 'scanned counts every row')
  assert.equal(summary.loaded, 1, 'loaded counted')
  assert.equal(summary.unloaded, 1, 'unloaded counted')
  assert.equal(summary.unknownLoadState, 1, 'unknown stays unknown')
  assert.equal(summary.sized, 1, 'only measured rows are sized')
  assert.equal(summary.diskBytesTotal, 1234, 'total is the sum of measured bytes')
  assert.deepEqual(summary.candidates.map((row) => row.assetPath), ['/Game/Sized'], 'a candidate needs loaded state and fan-in')
  assert.equal(summary.notes.length >= 1, true, 'null load state / size is explained, not hidden')

  const spread = auditModule.distribution([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal(spread.max, 9, 'distribution reports the max')
  assert.equal(spread.p50, 4, 'distribution reports the median')
  assert.equal(auditModule.distribution([]).max, 0, 'an empty distribution is zero, not NaN')

  const edges = auditModule.summarizeAudit([
    { assetPath: '/Game/A', isLoaded: true, fanIn: 0, fanOut: 2, assetClass: 'Blueprint', hardDependencies: ['/Game/B', '/Game/C'], softDependencies: ['/Game/C'], referencers: [] },
    { assetPath: '/Game/B', isLoaded: false, fanIn: 1, fanOut: 0, assetClass: 'Blueprint', hardDependencies: [], softDependencies: [], referencers: ['/Game/A'] },
  ])
  assert.equal(edges.hardEdges, 2, 'hard edges counted')
  assert.equal(edges.softEdges, 1, 'soft edges counted')
  assert.equal(edges.overlap, 1, 'a dependency in both lists is counted once as overlap')
  assert.equal(edges.bothEdges, 2, 'combined edges are hard + soft - overlap')
  console.log('audit: hard/soft/combined edges reconcile: OK')

  const selfRow = auditModule.summarizeAudit([
    { assetPath: '/Game/Self', isLoaded: true, fanIn: 1, fanOut: 1, hardDependencies: ['/Game/Self'], softDependencies: [], referencers: ['/Game/Self'] },
  ])
  assert.deepEqual(selfRow.selfReferences, [{ assetPath: '/Game/Self', inDependencies: true, inReferencers: true, measuredBy: 'lists' }], 'a self-reference is listed for review')
  assert.equal(selfRow.notes.some((note) => note.includes('reference themselves')), true, 'a self-reference is explained in the notes')
  console.log('audit: self-references are reported, not silently counted: OK')

  // A1: the overlap is summed from the uncapped counters; the published lists are
  // for display only, so a truncated list must never silently shrink the overlap.
  const truncatedOverlap = auditModule.summarizeAudit(
    [
      {
        assetPath: '/Game/Big',
        assetClass: 'Blueprint',
        hardDependencies: ['/Game/H1'],
        hardDependencyCount: 300,
        softDependencies: ['/Game/S1'],
        softDependencyCount: 40,
        softHardOverlapCount: 12,
        fanIn: 1,
        fanOut: 340,
        isLoaded: false,
      },
    ],
    { fanInThreshold: 25 },
  )
  assert.equal(truncatedOverlap.hardEdges, 300, 'the hard count comes from the counter, not the one listed path')
  assert.equal(truncatedOverlap.softEdges, 40, 'the soft count comes from the counter, not the one listed path')
  assert.equal(truncatedOverlap.overlap, 12, 'the overlap comes from the counter even when the lists cannot show it')
  assert.equal(truncatedOverlap.bothEdges, 300 + 40 - 12, 'combined edges use the uncapped overlap')
  assert.match(truncatedOverlap.overlapSource, /envelope counters/)
  console.log('audit: overlap comes from the uncapped counters, not the capped lists: OK')

  // A2: self-references are decided per row inside the envelope, before the lists
  // are capped, so a row whose lists cannot show the self-reference still counts.
  const selfCounters = auditModule.summarizeAudit(
    [
      {
        assetPath: '/Game/SelfBig',
        assetClass: 'Blueprint',
        hardDependencies: ['/Game/A'],
        hardDependencyCount: 300,
        softDependencies: [],
        softDependencyCount: 0,
        softHardOverlapCount: 0,
        selfReferenceInDependencies: false,
        selfReferenceInReferencers: true,
        fanIn: 1,
        fanOut: 300,
        isLoaded: false,
      },
      {
        assetPath: '/Game/SelfHidden',
        assetClass: 'Blueprint',
        hardDependencies: [],
        hardDependencyCount: 0,
        softDependencies: [],
        softDependencyCount: 0,
        softHardOverlapCount: 0,
        selfReferenceInDependencies: true,
        selfReferenceInReferencers: false,
        fanIn: 0,
        fanOut: 0,
        isLoaded: false,
      },
    ],
    { fanInThreshold: 25 },
  )
  assert.equal(selfCounters.selfReferences.length, 2, 'a self-reference hidden by the cap is still counted')
  assert.equal(selfCounters.selfReferences.every((row) => row.measuredBy === 'counters'), true, 'the counter path is used, not the lists')
  assert.equal(
    selfCounters.selfReferences.some((row) => row.assetPath === '/Game/SelfHidden' && row.inDependencies === true),
    true,
    'the dependency-side flag survives an empty list',
  )
  console.log('audit: self-references are counted before the lists are capped: OK')

  const withResolve = auditModule.summarizeAudit(rows, {
    fanInThreshold: 25,
    resolveAnswers: new Map([
      ['/Game/Sized', { path: '/Game/Sized', exists: true }],
      ['/Game/Gone', { path: '/Game/Gone', exists: false }],
    ]),
  })
  assert.deepEqual(withResolve.unresolved.map((entry) => entry.path), ['/Game/Gone'], 'an unresolved dependency path is listed')
  assert.equal(withResolve.notes.some((note) => note.includes('do not resolve')), true, 'unresolved paths are explained')

  const markdown = auditModule.renderAuditSummary(summary, {
    projectDir,
    generatedAt: '2026-12-01T00:00:00.000Z',
    coverage: { discovered: 3, measured: 3, pages: 1, complete: true, truncated: false },
    resolvedChecked: 2,
    scope: '/Game',
  })
  assert.equal(markdown.includes('# Asset memory audit summary'), true, 'markdown has a title')
  assert.equal(markdown.includes('not runtime memory'), true, 'markdown states the size definition')
  assert.equal(markdown.includes('/Game/Sized'), true, 'markdown lists the candidate')
  assert.equal(markdown.includes('truncated: no'), true, 'markdown reports coverage honestly')
  assert.equal(markdown.includes('investigation threshold used'), true, 'markdown states the derived threshold')
  assert.equal(markdown.includes('## Provenance'), true, 'markdown names every data source')
  assert.equal(markdown.includes('Investigation candidates (evidence only, not a verdict)'), true, 'markdown does not pretend to know memory')

  const guarded = monolithModule.createMonolithClient({ url: 'http://127.0.0.1:9/mcp' })
  await assert.rejects(() => guarded.runAudit('print(1)'), (error) => error.code === 'not-read-only', 'runAudit refuses a foreign script')
  console.log('audit: script, parse, paging, sizes, summary and envelope guard: OK')

  // A failed handshake must not poison the client: the next call has to retry, or
  // an agent that starts before the editor would report "not reachable" forever.
  const originalFetch = globalThis.fetch
  let attempts = 0
  globalThis.fetch = async (url, options) => {
    attempts += 1
    if (attempts === 1) throw new TypeError('fetch failed')
    const body = JSON.parse(options.body)
    if (body.method === 'initialize') {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'monolith', version: 'test' } } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (body.method === 'notifications/initialized') return new Response('', { status: 202 })
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ version: '0.25.0', server_running: true }) }] } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  try {
    const retrying = monolithModule.createMonolithClient({ url: 'http://127.0.0.1:9316/mcp', timeoutMs: 2000 })
    const first = await retrying.status().then(() => 'ok', (error) => error.code)
    assert.equal(first, 'disconnected', 'the failed handshake reports the connection error')
    const second = await retrying.status()
    assert.equal(second.server_running, true, 'the next call retries the handshake instead of caching the failure')
    console.log('monolith: a failed handshake is retried: OK')
  } finally {
    globalThis.fetch = originalFetch
  }
}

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
assert.deepEqual(plugin.inject, ['tools', 'systemPrompt', 'workingDirectory', 'settings'])
assert.equal(typeof plugin.apply, 'function')
const defaults = plugin.unwrapConfig(plugin.Config({}))
assert.equal(defaults.scope, 'anywhere', 'tools stay available everywhere by default')
assert.deepEqual(defaults.workspaces, [])
assert.deepEqual(defaults.projectMarkers, ['.uproject'])
const configured = plugin.unwrapConfig(plugin.Config({ scope: 'workspaces', workspaces: [PROJECT] }))
assert.equal(configured.scope, 'workspaces')
assert.deepEqual(configured.workspaces, [PROJECT])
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

const openContext = fakeContext(() => PROJECT)
plugin.apply(openContext, plugin.Config({}))
assert.equal(openContext.registered.length, 13, 'default scope registers thirteen tools')
const registeredNames = openContext.registered.map((entry) => entry.definition.name)
for (const expected of [
  'unreal_python_tools_list',
  'unreal_python_search',
  'unreal_python_syntax',
  'unreal_python_tool_builder',
  'unreal_engine_detect',
  'unreal_project_inspect',
  'unreal_runtime_capabilities',
  'unreal_python_settings',
  'unreal_project_scout',
  'unreal_knowledge_note',
  'unreal_mcp',
  'unreal_mcp_call',
]) {
  assert.ok(registeredNames.includes(expected), `${expected} is registered`)
}
assert.ok(openContext.registered.every((entry) => entry.options.when === undefined), 'default scope attaches no condition')
assert.equal(openContext.sections.length, 1, 'default scope registers one prompt section')

const scopedContext = fakeContext((session) => (session.id === 'inside' ? join(PROJECT, 'Source') : 'D:\\elsewhere'))
plugin.apply(scopedContext, plugin.Config({ scope: 'workspaces', workspaces: [PROJECT] }))
assert.equal(scopedContext.registered.length, 13, 'a scoped install still registers thirteen tools')
const gated = scopedContext.registered.filter((entry) => typeof entry.options.when === 'function')
assert.equal(gated.length, 4, 'only the development tier is gated')
assert.deepEqual(gated.map((entry) => entry.definition.name).sort(), ['unreal_mcp_call', 'unreal_python_execute', 'unreal_python_settings', 'unreal_python_tool_builder'], 'every development tool is gated')
const general = scopedContext.registered
  .filter((entry) => entry.options.when === undefined)
  .map((entry) => entry.definition.name)
  .sort()
assert.deepEqual(
  general,
  [
    'unreal_engine_detect',
    'unreal_knowledge_note',
    'unreal_mcp',
    'unreal_project_inspect',
    'unreal_project_scout',
    'unreal_python_search',
    'unreal_python_syntax',
    'unreal_python_tools_list',
    'unreal_runtime_capabilities',
  ],
  'the general tier carries no condition',
)
const condition = gated[0].options.when
assert.equal(await condition({ agent: { session: { id: 'inside' } } }), true, 'the condition admits the configured workspace')
assert.equal(await condition({ agent: { session: { id: 'outside' } } }), false, 'the condition rejects another workspace')
assert.match(scopedContext.sections[0].text, /admitted only inside/, 'the prompt section says where the development tool applies')
console.log('apply(): general tier always on, development tier scoped: OK')

// `exclude` alone (the documented "everywhere except this folder" form) gates too.
const excludedContext = fakeContext((session) => (session.id === 'inside' ? join(PROJECT, 'Source') : 'D:\\HOPRELAY'))
plugin.apply(excludedContext, plugin.Config({ scope: 'anywhere', exclude: ['D:\\HOPRELAY'] }))
const excludedGated = excludedContext.registered.filter((entry) => typeof entry.options.when === 'function')
assert.equal(excludedGated.length, 4, 'exclude alone gates the development tier')
const excludedCondition = excludedGated[0].options.when
assert.equal(await excludedCondition({ agent: { session: { id: 'inside' } } }), true, 'exclude still admits another workspace')
assert.equal(await excludedCondition({ agent: { session: { id: 'outside' } } }), false, 'exclude rejects the excluded workspace')
console.log('apply(): exclude alone gates the development tier: OK')
// --- the settings tool: revision-fenced writes through the settings service ----
const settingsWrites = []
const settingsService = {
  forms: [{ ns: 'dsh-unreal-python-api', autoGenerate: true, revision: 4, value: { scope: 'workspaces', workspaces: [PROJECT] } }],
  describe() {
    return this.forms
  },
  async mutate(ns, ops, revision) {
    settingsWrites.push({ ns, ops, revision })
    this.forms = [{ ...this.forms[0], revision: revision + 1, value: { scope: 'anywhere', workspaces: [], exclude: [] } }]
  },
}
const settingsContext = fakeContext(() => PROJECT)
settingsContext.settings = settingsService
plugin.apply(settingsContext, plugin.Config({}))
const settingsTool = settingsContext.registered.find((entry) => entry.definition.name === 'unreal_python_settings')
assert.ok(settingsTool !== undefined, 'the settings tool is registered')
const shown = await settingsTool.definition.execute({ action: 'show' }, {})
assert.equal(shown.exposed, true, 'show reports the exposed row')
assert.equal(shown.revision, 4, 'show reports the current revision')
const written = await settingsTool.definition.execute({ action: 'set', scope: 'anywhere', exclude: ['D:/HOPRELAY'] }, {})
assert.equal(written.changed, true, 'set reports the write')
assert.equal(settingsWrites.length, 1, 'set performed one revision-fenced write')
assert.equal(settingsWrites[0].revision, 4, 'the write carries the revision it read')
assert.deepEqual(settingsWrites[0].ops, [
  { op: 'set', path: ['scope'], value: 'anywhere' },
  { op: 'set', path: ['exclude'], value: ['D:/HOPRELAY'] },
], 'set writes exactly the fields it was given')

// The counters answer through the same tool, without touching the settings row.
const metricsAnswer = await settingsTool.definition.execute({ action: 'metrics' }, { agent: { session: {} } })
assert.equal(typeof metricsAnswer.metrics.counters, 'object', 'the counters come back as data')
assert.match(metricsAnswer.note, /process-lifetime counters/, 'the answer says what the numbers are')
assert.equal(metricsAnswer.changed, false, 'reading metrics writes nothing')
console.log('settings tool: show + revision-fenced set: OK')
// --- the execution ladder: the class is enforced, and success is verified ------
// --- references: the walk is ours, so its depth, caps and cycles are testable ---
{
  const { projectReferences } = await import('../lib/project-intel.js')
  const graphClient = (map) => ({
    async callReadOnly(_tool, { params }) {
      const entry = map[params.asset_path] ?? { depends_on: [], referenced_by: [] }
      return {
        success: true,
        asset_path: params.asset_path,
        references: {
          depends_on: entry.depends_on.map((path) => ({ package_path: path })),
          referenced_by: entry.referenced_by.map((path) => ({ package_path: path })),
        },
      }
    },
  })
  const map = {
    '/A': { depends_on: ['/B'], referenced_by: ['/X'] },
    '/B': { depends_on: ['/C'], referenced_by: [] },
    '/C': { depends_on: ['/A'], referenced_by: [] },
    '/X': { depends_on: [], referenced_by: [] },
  }
  const one = await projectReferences({ client: graphClient(map), assetPath: '/A' })
  assert.deepEqual(one.graph.nodes.map((node) => `${node.path}@${node.depth}`).sort(), ['/A@0', '/B@1', '/X@1'])
  assert.equal(one.graph.calls, 1, 'one hop is one lookup')
  const two = await projectReferences({ client: graphClient(map), assetPath: '/A', depth: 2 })
  assert.deepEqual(two.graph.nodes.map((node) => `${node.path}@${node.depth}`).sort(), ['/A@0', '/B@1', '/C@2', '/X@1'])
  const loop = await projectReferences({ client: graphClient(map), assetPath: '/A', depth: 3 })
  assert.equal(loop.graph.nodes.length, 4, 'the A -> B -> C -> A cycle adds no duplicate node')
  assert.equal(loop.graph.truncated, false)
  const used = await projectReferences({ client: graphClient(map), assetPath: '/A', direction: 'referenced_by' })
  assert.deepEqual(used.graph.nodes.map((node) => node.path).sort(), ['/A', '/X'])
  const uses = await projectReferences({ client: graphClient(map), assetPath: '/A', direction: 'depends_on' })
  assert.deepEqual(uses.graph.nodes.map((node) => node.path).sort(), ['/A', '/B'])
  await assert.rejects(() => projectReferences({ client: graphClient(map), assetPath: '/A', depth: 9 }), /depth must be a whole number/)
  await assert.rejects(() => projectReferences({ client: graphClient(map), assetPath: '/A', direction: 'sideways' }), /direction must be both/)
  console.log('scout: reference depth, direction and cycles: OK')
}

// --- the caps must hold even when one lookup returns a thousand references ---
{
  const { projectReferences, MAX_GRAPH_NODES, MAX_GRAPH_EDGES } = await import('../lib/project-intel.js')
  const huge = Array.from({ length: 1000 }, (_, index) => ({ package_path: `/Game/Bulk/Asset_${index}` }))
  const bulkClient = {
    async callReadOnly() {
      return { success: true, asset_path: '/Root', references: { depends_on: huge, referenced_by: [] } }
    },
  }
  const out = await projectReferences({ client: bulkClient, assetPath: '/Root', depth: 2 })
  assert.equal(out.graph.truncated, true, 'a 1000-reference asset must report truncation')
  assert.ok(out.graph.nodes.length <= MAX_GRAPH_NODES, `nodes stayed inside the cap: ${out.graph.nodes.length}`)
  assert.ok(out.graph.edges.length <= MAX_GRAPH_EDGES, `edges stayed inside the cap: ${out.graph.edges.length}`)
  assert.equal(out.graph.nodes.length, MAX_GRAPH_NODES, 'the walk stops exactly at the node cap')
  const cappedPaths = new Set(out.graph.nodes.map((node) => node.path))
  for (const edge of out.graph.edges) {
    assert.ok(cappedPaths.has(edge.from), `an edge leaves a returned node: ${edge.from}`)
    assert.ok(cappedPaths.has(edge.to), `an edge enters a returned node: ${edge.to}`)
  }
  console.log('scout: hard caps hold on a 1000-reference asset: OK')
}

// --- graph endpoints, caps and determinism across the capacity fixtures -------
{
  const { projectReferences, MAX_GRAPH_NODES, MAX_GRAPH_EDGES } = await import('../lib/project-intel.js')

  /** A client whose answers come from a `path -> [uses, usedBy]` resolver. */
  const graphClient = (resolve) => ({
    calls: 0,
    async callReadOnly(_category, params) {
      this.calls += 1
      const path = params.params.asset_path
      const [uses, usedBy] = resolve(path)
      const row = (entry) => ({ package_path: entry })
      return { success: true, asset_path: path, references: { depends_on: uses.map(row), referenced_by: usedBy.map(row) } }
    },
  })

  const checkGraph = (out, label) => {
    const paths = out.graph.nodes.map((node) => node.path)
    const nodePaths = new Set(paths)
    assert.equal(nodePaths.size, paths.length, `${label}: no duplicate nodes`)
    const keys = out.graph.edges.map((edge) => `${edge.from} -> ${edge.to}`)
    assert.equal(new Set(keys).size, keys.length, `${label}: no duplicate edges`)
    assert.ok(out.graph.nodes.length <= MAX_GRAPH_NODES, `${label}: node cap`)
    assert.ok(out.graph.edges.length <= MAX_GRAPH_EDGES, `${label}: edge cap`)
    for (const edge of out.graph.edges) {
      assert.ok(nodePaths.has(edge.from), `${label}: edge from a returned node (${edge.from})`)
      assert.ok(nodePaths.has(edge.to), `${label}: edge into a returned node (${edge.to})`)
    }
    return out.graph
  }

  const star = (count) => graphClient((path) => (path === '/Root'
    ? [Array.from({ length: count }, (_, index) => `/N${index}`), []]
    : [[], []]))

  const nearlyFull = checkGraph(await projectReferences({ client: star(190), assetPath: '/Root', depth: 1 }), 'near the node cap')
  assert.equal(nearlyFull.nodes.length, 191, 'a star under the cap keeps every node')
  assert.equal(nearlyFull.truncated, false, 'a graph under the cap is not truncated')

  const overNodes = checkGraph(await projectReferences({ client: star(400), assetPath: '/Root', depth: 1 }), 'past the node cap')
  assert.equal(overNodes.nodes.length, MAX_GRAPH_NODES, 'the node cap is exact')
  assert.equal(overNodes.truncated, true, 'a graph past the node cap is truncated')

  // Few nodes, many edges: every node references the same forty targets.
  const dense = graphClient(() => [Array.from({ length: 40 }, (_, index) => `/D${index + 1}`), []])
  const overEdges = checkGraph(await projectReferences({ client: dense, assetPath: '/D0', depth: 3 }), 'past the edge cap')
  assert.equal(overEdges.edges.length, MAX_GRAPH_EDGES, 'the edge cap is exact')
  assert.ok(overEdges.nodes.length < MAX_GRAPH_NODES, 'the edge cap can arrive before the node cap')
  assert.equal(overEdges.truncated, true, 'a graph past the edge cap is truncated')

  const hub = graphClient((path) => (path === '/Hub'
    ? [['/Uses/1', '/Uses/2'], ['/Used/1', '/Used/2']]
    : [[], []]))
  const both = checkGraph(await projectReferences({ client: hub, assetPath: '/Hub', depth: 2, direction: 'both' }), 'both directions')
  assert.deepEqual(
    both.nodes.map((node) => `${node.path}@${node.depth}`),
    ['/Hub@0', '/Uses/1@1', '/Uses/2@1', '/Used/1@1', '/Used/2@1'],
    'both directions visit uses and usedBy in one stable order',
  )

  const repeats = graphClient((path) => (path === '/Root' ? [['/Target', '/Target', '/Target'], []] : [[], ['/Root']]))
  const deduped = checkGraph(await projectReferences({ client: repeats, assetPath: '/Root', depth: 2 }), 'duplicate references')
  assert.equal(deduped.edges.length, 1, 'a repeated reference is one edge')
  assert.equal(deduped.nodes.length, 2, 'a repeated target is one node')

  const blank = graphClient(() => [['', null], []])
  const skipped = checkGraph(await projectReferences({ client: blank, assetPath: '/Root', depth: 2 }), 'blank paths')
  assert.equal(skipped.nodes.length, 1, 'a blank reference never becomes a node')
  assert.equal(skipped.edges.length, 0, 'a blank reference never becomes an edge')

  const first = await projectReferences({ client: star(120), assetPath: '/Root', depth: 2 })
  const second = await projectReferences({ client: star(120), assetPath: '/Root', depth: 2 })
  assert.deepEqual(first.graph, second.graph, 'identical input yields an identical graph')

  console.log('scout: graph endpoints, caps and determinism across the fixtures: OK')
}

// --- the expect expression cannot smuggle a mutation past the ladder ---
{
  const { buildScript, checkCall, inferRisk } = await import('../lib/execute.js')
  // The ordinary APIs an earlier ladder accepted as R0 (external review, 2026-12-01).
  const destructive = [
    "unreal.EditorAssetLibrary.delete_directory('/Game/X')",
    'unreal.EditorAssetLibrary.delete_loaded_asset(asset)',
    'os.unlink("/tmp/x")',
    'shutil.move("a", "b")',
    'subprocess.run(["rm", "-rf", "x"])',
    // 1.27.0: the console and dynamic Unreal lookup are back doors around the
    // named-call patterns (external review, 2026-12-02).
    "unreal.SystemLibrary.execute_console_command(None, 'SaveAll')",
    "unreal.SystemLibrary.execute_console_command(None, 'QUIT_EDITOR')",
    "name = 'save' + '_asset'\ngetattr(unreal.EditorAssetLibrary, name)('/Game/X')",
    "getattr(unreal, 'System' + 'Library')",
    "unreal.EditorAssetLibrary.__dict__['save_asset']('/Game/X')",
  ]
  for (const code of destructive) {
    assert.equal(inferRisk(code), 'R4', `${code} is destructive, not R0`)
  }
  const persisting = [
    "unreal.EditorAssetLibrary.save_directory('/Game/X', true)",
    'open("notes.txt", "a").write("x")',
    // A persisting mutator referenced without a direct call is still R3, so a
    // save cannot ride in as R0 through a partial, __call__ or a type-held name.
    `f = type(unreal.EditorAssetLibrary).save_asset
f(unreal.EditorAssetLibrary, "/Game/X")`,
    'unreal.EditorAssetLibrary.save_asset.__call__(unreal.EditorAssetLibrary, "/Game/X")',
    `import functools
f = functools.partial(unreal.EditorAssetLibrary.save_asset)
f("/Game/X")`,
  ]
  for (const code of persisting) {
    assert.equal(inferRisk(code), 'R3', `${code} persists state, not R0`)
  }
  assert.equal(inferRisk('unreal.Actor.get_actor_label(actor)'), 'R0', 'a plain read stays R0')
  console.log('execute: ordinary delete/save/os APIs are classified: OK')
  assert.throws(
    () => checkCall({ code: 'result = 1', risk: 'R2', verify: "unreal.EditorAssetLibrary.delete_asset('/Game/X') or True" }),
    (error) => error.code === 'risk-mismatch',
    'a destructive expect must raise the inferred class',
  )
  assert.equal(checkCall({ code: 'result = 41 + 1', risk: 'R2', verify: 'result == 42' }).risk, 'R2')
  const script = buildScript({ code: 'result = 1', verify: 'result == 1' })
  for (const needle of ['_upapi_eval(', 'may not call a computed target', 'approved read-only query', 'and _upapi_result["ok"]', 'mode="eval"']) {
    assert.ok(script.includes(needle), `the envelope must carry the expect policy: ${needle}`)
  }
  for (const forbidden of ['eval(compile', '_upapi_check_verify', 'getattr(node']) {
    assert.ok(!script.includes(forbidden), `the envelope must not evaluate the expect as Python: ${forbidden}`)
  }
  console.log('execute: a destructive expect cannot ride in on a low risk class: OK')
}

const { executePython, buildScript } = await import('../lib/execute.js')

const envelope = buildScript({ code: 'result = 41 + 1', verify: 'result == 42' })
assert.equal((envelope.match(/_upapi_ns/g) ?? []).length, 4, 'the envelope shares one namespace between the code and the expect, and then clears it')
assert.ok(envelope.includes('_upapi_ns.clear()'), 'the envelope releases the run namespace before returning, so no Python-held UObject outlives the call')
assert.ok(!envelope.includes('"__dsh_verify__"'), 'the expect must run in the same namespace as the code')
console.log('execute: code and expect share one namespace: OK')
// The envelope is token-scoped: the fake editor answers with the token the
// script generated, the way the real envelope prints it at the end.
const tokenOf = (script) => {
  const match = /_upapi_token = "([0-9a-f]+)"/.exec(script)
  assert.ok(match, 'the envelope carries a per-call token')
  return match[1]
}
const ladder = (payload) => ({
  runScript: async (script) => ({ output: [{ type: 'info', output: `UPAPI_EXEC ${tokenOf(script)} ${JSON.stringify(payload)}` }] }),
})

const readOnly = await executePython({ client: ladder({ ok: true, error: null, verify: null }), code: 'print(unreal.SystemLibrary.get_engine_version())', risk: 'R0' })
assert.equal(readOnly.ok, true, 'R0 ran')
assert.equal(readOnly.executed, true, 'R0 executed')
assert.equal(readOnly.verified, false, 'a successful read without an expect is executed, not verified')

const mutated = await executePython({ client: ladder({ ok: true, error: null, verify: true }), code: "actor.set_actor_label('X')", risk: 'R2', verify: 'True' })
assert.equal(mutated.verified, true, 'R2 with a true expect is verified')

const unproven = await executePython({ client: ladder({ ok: true, error: null, verify: false }), code: "actor.set_actor_label('X')", risk: 'R2', verify: 'False' })
assert.equal(unproven.ok, true, 'the call itself succeeded')
assert.equal(unproven.verified, false, 'a failing expect is never reported as success')

const raised = await executePython({ client: ladder({ ok: false, error: 'Traceback (most recent call last): ...', verify: null }), code: 'raise RuntimeError("boom")', risk: 'R1' })
assert.equal(raised.ok, false, 'the exception is reported')
assert.equal(raised.verified, false, 'a raised call is not verified')

for (const [label, call, code] of [
  ['a save cannot claim R0', { code: "unreal.EditorAssetLibrary.save_asset('/Game/X')", risk: 'R0' }, 'risk-mismatch'],
  ['a delete cannot claim R2', { code: "unreal.EditorAssetLibrary.delete_asset('/Game/X')", risk: 'R2', verify: 'True' }, 'risk-mismatch'],
  ['R3 needs confirmation', { code: "unreal.EditorAssetLibrary.save_asset('/Game/X')", risk: 'R3' }, 'confirmation-required'],
  ['R2 needs an expect', { code: "actor.set_actor_label('X')", risk: 'R2' }, 'verification-required'],
]) {
  await assert.rejects(() => executePython({ client: ladder({ ok: true, verify: true }), ...call }), (error) => error.code === code, label)
}
await assert.rejects(
  () => executePython({ client: { runScript: async () => ({ output: [] }) }, code: 'print(1)', risk: 'R0' }),
  /no result line/,
  'a missing result line is a protocol error, not a success',
)
console.log('execution ladder: classes enforced, expect required, unverified never reported as success: OK')
// --- project scouting: params pinned to what a live index answered with --------
const { findByTypeParams, normalizeAssetList, projectStats, projectTypes, scout } = await import('../lib/project-intel.js')
assert.deepEqual(findByTypeParams({ assetType: 'Blueprint', limit: 25 }), { asset_type: 'Blueprint', limit: 25 }, 'find_by_type params')
assert.deepEqual(findByTypeParams({ assetType: 'StaticMesh', module: 'PROJECT', limit: 9999 }), { asset_type: 'StaticMesh', module: 'PROJECT', limit: 500 }, 'module narrowing and the cap')
assert.throws(() => findByTypeParams({ assetType: '  ' }), /assetType is required/, 'an empty class is refused')
const shaped = normalizeAssetList({ assets: [{ asset_path: '/Game/A', asset_name: 'A', asset_class: 'Blueprint' }] })
assert.equal(shaped.total, 1, 'a known shape keeps its count')
assert.equal(shaped.items[0].path, '/Game/A', 'the path is normalised')
assert.equal(normalizeAssetList(['/Game/B']).items[0].name, 'B', 'a bare array of paths is accepted')
assert.equal(normalizeAssetList({ unexpected: true }).shape.join(','), 'unexpected', 'an unknown shape is reported, not invented')

const calls = []
const indexClient = {
  async callReadOnly(tool, params) {
    calls.push({ tool, params })
    if (params.action === 'find_by_type') return { results: [{ path: '/Game/T', name: 'T', class: 'Blueprint' }] }
    return { indexing: false, stats: { assets: 5, tags: 2, level_index_state: 'degraded: 1/2' } }
  },
}
const listed = await projectTypes({ client: indexClient, assetType: 'Blueprint', limit: 5 })
assert.equal(calls[0].tool, 'project_query', 'the first call goes to project_query')
assert.equal(calls[0].params.action, 'find_by_type', 'with find_by_type')
assert.deepEqual(calls[0].params.params, { asset_type: 'Blueprint', limit: 5 }, 'and the pinned parameters')
assert.equal(listed.total, 1, 'the listing is normalised')
const stats = await projectStats({ client: indexClient })
assert.equal(stats.counts.assets, 5, 'numeric counts survive')
assert.equal(stats.levelIndexState, 'degraded: 1/2', 'index health survives')
await assert.rejects(() => scout({ client: indexClient, action: 'nope' }), /action must be one of type, stats/, 'an unknown action is refused')
console.log('project scout: pinned params, tolerant normalisation, unknown action refused: OK')
// --- scout: search and reference tracing, shaped like the live answers ---------
const { searchParams, referencesParams, normalizeReferences, projectSearch, projectReferences } = await import('../lib/project-intel.js')
assert.deepEqual(searchParams({ query: 'Achievement' }), { query: 'Achievement', limit: 50 }, 'search defaults its page')
assert.equal(searchParams({ query: 'x', assetClass: 'Blueprint' }).asset_class, 'Blueprint', 'one class stays a string')
assert.deepEqual(searchParams({ query: 'x', assetClass: ['Blueprint', 'Material'] }).asset_class, ['Blueprint', 'Material'], 'several classes travel as a list')
assert.throws(() => searchParams({ query: '   ' }), /query is required/, 'an empty query is refused')
assert.throws(() => referencesParams({ assetPath: 'Game/No' }), /package path/, 'a relative path is refused for references')
assert.deepEqual(referencesParams({ assetPath: '/Game/A' }), { asset_path: '/Game/A' }, 'reference params')
const cited = normalizeReferences({ success: true, asset_path: '/Game/A', references: { depends_on: ['/Game/B'], referenced_by: ['/Game/C', '/Game/D'] } })
assert.equal(cited.counts.depends_on, 1, 'depends_on is counted')
assert.equal(cited.counts.referenced_by, 2, 'referenced_by is counted')
assert.deepEqual(cited.items.map((item) => item.path), ['/Game/C', '/Game/D'], 'the page lists what references the asset')

const shapeCalls = []
const searchClient = {
  async callReadOnly(tool, params) {
    shapeCalls.push({ tool, params })
    if (params.action === 'search') return { success: true, count: 2, results: [{ asset_path: '/Game/S1', asset_name: 'S1', asset_class: 'Blueprint' }] }
    return { success: true, asset_path: '/Game/A', references: { depends_on: [], referenced_by: [{ asset_path: '/Game/R' }] } }
  },
}
const found = await projectSearch({ client: searchClient, query: 'Achievement', limit: 7 })
assert.deepEqual(shapeCalls[0].params.params, { query: 'Achievement', limit: 7 }, 'search parameters are pinned')
assert.equal(found.items[0].path, '/Game/S1', 'search results normalise their asset_path')
const traced = await projectReferences({ client: searchClient, assetPath: '/Game/A' })
assert.equal(traced.counts.referenced_by, 1, 'references normalise from the live shape')
console.log('scout: search and references pinned to the live schema: OK')
// --- knowledge notes: append-only, confined to the configured directory --------
const { resolveNotePath, appendNote, readNote } = await import('../lib/knowledge.js')
const { mkdtemp, rm } = await import('node:fs/promises')
const { tmpdir } = await import('node:os')
const { join: joinPath } = await import('node:path')
const vault = await mkdtemp(join(tmpdir(), 'upapi-vault-'))
assert.throws(() => resolveNotePath('', 'x'), /knowledge layer is off/, 'an empty directory turns the layer off')
assert.ok(resolveNotePath(vault, 'learnings').endsWith('learnings.md'), 'the extension is added')
assert.throws(() => resolveNotePath(vault, '../../escape'), /must stay inside knowledgeDir/, 'a traversal is refused')
const absoluteNote = process.platform === 'win32' ? 'C:/Windows/evil' : '/etc/evil'
assert.throws(() => resolveNotePath(vault, absoluteNote), /must stay inside knowledgeDir/, 'an absolute path is refused')
const first = await appendNote({ root: vault, name: 'learnings', title: 'Editor probe', body: 'run_python returned 17 576 attributes', tags: ['unreal'], source: 'PROJECT' })
assert.equal(first.created, true, 'the first append creates the note')
const second = await appendNote({ root: vault, name: 'learnings', body: 'second entry' })
assert.equal(second.created, false, 'the second append keeps the note')
const noted = await readNote({ root: vault, name: 'learnings' })
assert.match(noted.content, /## Editor probe/, 'the heading is written')
assert.match(noted.content, /## \d{4}-\d{2}-\d{2}/, 'a default heading is a date')
assert.equal((noted.content.match(/## /g) ?? []).length, 2, 'both blocks are present')
assert.match(noted.content, /tags: unreal \| source: PROJECT/, 'the metadata comment is written')
await rm(vault, { recursive: true, force: true })
console.log('knowledge notes: append-only, extension added, traversal and absolute paths refused: OK')

// The default folder is absolute, OS-specific, and a link cannot escape it.
const { defaultKnowledgeDirectory, knowledgeStatus } = await import('../lib/knowledge.js')
const nodePath = await import('node:path')
const { mkdir, symlink } = await import('node:fs/promises')
const fallbackDir = defaultKnowledgeDirectory()
assert.ok(nodePath.isAbsolute(fallbackDir), `the default knowledge directory is absolute: ${fallbackDir}`)
assert.ok(
  fallbackDir.replace(/\\/g, '/').endsWith('dsh-unreal-python-api/knowledge'),
  `the default knowledge directory lives in the app folder: ${fallbackDir}`,
)
const defaultsWithKnowledge = plugin.unwrapConfig(plugin.Config({}))
assert.equal(defaultsWithKnowledge.knowledgeEnabled, true, 'knowledge is on by default')
assert.equal(defaultsWithKnowledge.knowledgeDir, fallbackDir, 'the default folder is pre-filled, not empty')
assert.equal(knowledgeStatus({ enabled: false, dir: fallbackDir }).active, false)
assert.equal(knowledgeStatus({ enabled: true, dir: '' }).active, false)

const linkedRoot = join(await mkdtemp(join(tmpdir(), 'upapi-linked-')), 'notes')
const outsideRoot = await mkdtemp(join(tmpdir(), 'upapi-outside-'))
await mkdir(linkedRoot, { recursive: true })
await mkdir(outsideRoot, { recursive: true })
try {
  await symlink(outsideRoot, join(linkedRoot, 'leak.md'), 'junction')
  assert.throws(
    () => resolveNotePath(linkedRoot, 'leak'),
    /after following links/,
    'a link inside the folder cannot become a way out of it',
  )
  console.log('knowledge notes: default location and symlink containment: OK')
} catch (error) {
  if (error.code !== 'EPERM' && error.code !== 'EEXIST') throw error
  console.log(`knowledge notes: default location OK; symlink check skipped (${error.code})`)
}
}

// --- the runtime probe: a fixed script, parsed defensively ---------------------
const { MAX_PROBE_SYMBOLS, PROBE_MARKER, PROBE_RESULT_PREFIX, parseProbeResult, probeRuntime, probeScript } =
  await import('../lib/runtime.js')

const script = probeScript({ symbols: ['unreal.Actor', 'unreal.Ghost'], includeToolsets: true })
assert.ok(script.startsWith(PROBE_MARKER), 'the probe starts with the marker the client checks')
assert.ok(script.includes('json.loads('), 'the probe parses its request as data')
assert.equal((script.match(/unreal\.Ghost/g) ?? []).length, 1, 'the symbol name appears once, inside the JSON request literal')

const many = probeScript({ symbols: Array.from({ length: 30 }, (_, index) => `unreal.S${index}`) })
assert.ok(!/unreal\.S29/.test(many), 'symbols beyond the probe limit are not even sent')

const probePayload = {
  output: [
    { type: 'info', output: 'noise that is not a result line' },
    {
      type: 'info',
      output: `${PROBE_RESULT_PREFIX}${JSON.stringify({
        python: '3.11.8',
        attributes: 17576,
        symbols: [
          { name: 'unreal.Actor', available: true, kind: 'type', problem: null },
          { name: 'unreal.Ghost', available: false, kind: null, problem: "AttributeError: module 'unreal' has no attribute 'Ghost'" },
        ],
        toolsets: { count: 65, names: ['AutomationTestToolset.AutomationTestToolset'], truncated: 2, error: null },
      })}`,
    },
  ],
}
const parsed = parseProbeResult(probePayload)
assert.equal(parsed.python, '3.11.8', 'the probe reports the editor python version')
assert.equal(parsed.attributes, 17576, 'the probe reports the attribute count')
assert.equal(parsed.symbols[1].available, false, 'a missing symbol is reported as missing')
assert.match(parsed.symbols[1].problem, /has no attribute 'Ghost'/, 'the parser keeps the AttributeError text')
assert.equal(parsed.toolsets.count, 65, 'the toolset count is read')
assert.equal(parsed.toolsets.truncated, true, 'the toolset overflow count is normalised to a boolean')
assert.throws(() => parseProbeResult({ output: [] }), /no result line/, 'a payload without the line is a protocol error')
assert.throws(() => parseProbeResult({ output: [{ type: 'info', output: `${PROBE_RESULT_PREFIX}{not json` }] }), SyntaxError, 'malformed JSON is reported, not guessed')

const probed = await probeRuntime({
  client: { runProbe: async () => probePayload },
  symbols: [' unreal.Actor ', ''],
  includeToolsets: true,
})
assert.equal(probed.requested, 1, 'blank symbols are dropped before the request')
assert.equal(probed.symbols[0].name, 'unreal.Actor', 'requested symbols come back in order')

const capped = await probeRuntime({
  client: { runProbe: async () => probePayload },
  symbols: Array.from({ length: MAX_PROBE_SYMBOLS + 3 }, (_, index) => `unreal.S${index}`),
  includeToolsets: false,
})
assert.equal(capped.requested, MAX_PROBE_SYMBOLS, 'the probe sends at most the limit')
assert.equal(capped.skipped, 3, 'symbols beyond the limit are reported as skipped')

const { createMonolithClient } = await import('../lib/monolith.js')
const guarded = createMonolithClient({ url: 'http://127.0.0.1:1/mcp' })
await assert.rejects(
  () => guarded.runProbe('import os\nprint(os.getcwd())'),
  (error) => error.code === 'not-read-only' && /fixed runtime probe/.test(error.message),
  'runProbe refuses any script that is not the fixed probe',
)
console.log('runtime: fixed probe, parse and the runProbe allowlist: OK')

// --- engine detection and project inspection, without a running editor --------
const fixture = mkdtempSync(join(tmpdir(), 'unreal-engine-detect-'))
const engineRoot = join(fixture, 'UE_5.4')
mkdirSync(join(engineRoot, 'Engine', 'Build'), { recursive: true })
writeFileSync(
  join(engineRoot, 'Engine', 'Build', 'Build.version'),
  JSON.stringify({ MajorVersion: 5, MinorVersion: 4, PatchVersion: 4, Changelist: 35576357, BranchName: '++UE5+Release-5.4' }),
)
const launcherManifest = join(fixture, 'LauncherInstalled.dat')
writeFileSync(
  launcherManifest,
  JSON.stringify({ InstallationList: [{ InstallLocation: engineRoot, AppName: 'UE_5.4', AppVersion: '5.4.4-35576357' }] }),
)
const projectDir = join(fixture, 'ShopifyApp')
mkdirSync(join(projectDir, 'Source', 'ShopifyApp'), { recursive: true })
writeFileSync(
  join(projectDir, 'ShopifyApp.uproject'),
  JSON.stringify({
    FileVersion: 3,
    EngineAssociation: '5.4',
    Modules: [{ Name: 'ShopifyApp', Type: 'Runtime' }],
    Plugins: [{ Name: 'PythonScriptPlugin' }, { Name: 'DisabledThing', Enabled: false }],
  }),
)
writeFileSync(join(projectDir, 'Source', 'ShopifyApp', 'ShopifyApp.h'), '// header\n')
writeFileSync(join(projectDir, 'Source', 'ShopifyApp', 'ShopifyApp.cpp'), '// source\n')
mkdirSync(join(projectDir, 'Plugins', 'LocalThing'), { recursive: true })
writeFileSync(join(projectDir, 'Plugins', 'LocalThing', 'LocalThing.uplugin'), '{}')

/** A Monolith client that cannot connect: every call reports the connection error. */
function offlineClient() {
  const refuse = async () => {
    throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9316'), { code: 'disconnected' })
  }
  return { status: refuse, callTool: refuse, callReadOnly: refuse }
}

const detected = await detectEngine({
  directory: projectDir,
  engines: { '5.4': engineRoot },
  launcherManifestPath: launcherManifest,
  client: offlineClient(),
  docBaseUrl: DOC_BASE_URL,
})
assert.equal(detected.project.engineAssociation, '5.4', 'the association is reported as written in the .uproject')
assert.equal(detected.installation.path, engineRoot, 'the installation resolves from the launcher manifest entry')
assert.ok(/^5\.4/.test(detected.installation.build.version), `the installation build version is read, saw ${detected.installation.build.version}`)
assert.equal(detected.editor.connected, false, 'an unreachable editor is reported, not invented')
assert.equal(detected.editor.error.code, 'disconnected', 'the connection error is preserved')
assert.equal(detected.documentation.status, 'unavailable_for_version', 'a 5.4 project has no published Python API inventory')
assert.ok(detected.documentation.note.includes('5.8'), 'the note names the version that does have documentation')
assert.deepEqual(detected.conflicts, [], 'agreeing sources report no conflict')
console.log('  engine: 5.4 project, 5.4 installation, editor unreachable, documentation unavailable_for_version: OK')

const conflicted = await detectEngine({
  directory: projectDir,
  engines: { '5.4': engineRoot },
  launcherManifestPath: launcherManifest,
  client: { status: async () => ({ engine_version: '++UE5+Release-5.8-CL-58902052', project_name: 'ShopifyApp', version: '0.25.0', total_actions: 1570 }) },
  docBaseUrl: DOC_BASE_URL,
})
assert.ok(conflicted.conflicts.length > 0, 'a 5.4 project with a 5.8 editor reports a conflict')
assert.equal(conflicted.editor.version, '5.8', 'the editor keeps its own version value')
assert.ok(/^5\.4/.test(conflicted.installation.build.version), 'the installation keeps its own version value')
console.log(`  engine conflict reported: ${conflicted.conflicts.join(' | ')}`)

// The Epic MCP port is recorded by the editor, not guessed by the plugin.
{
  const epicDir = mkdtempSync(join(tmpdir(), 'upapi-epic-'))
  writeFileSync(join(epicDir, 'EpicProj.uproject'), '{ "FileVersion": 3 }', 'utf8')
  mkdirSync(join(epicDir, 'Saved', 'Config', 'WindowsEditor'), { recursive: true })
  writeFileSync(
    join(epicDir, 'Saved', 'Config', 'WindowsEditor', 'EditorPerProjectUserSettings.ini'),
    '[ModelContextProtocol]\nServerPortNumber=8123\nbAutoStartServer=True\n',
    'utf8',
  )
  const endpoint = epicMcpEndpoint(epicDir)
  assert.equal(endpoint.port, 8123, 'the port is read from EditorPerProjectUserSettings.ini')
  assert.equal(endpoint.autoStart, true, 'the autostart flag is read with it')
  const absent = epicMcpEndpoint(projectDir)
  assert.equal(absent, null, 'a project without the setting reports null instead of guessing 8000')
  console.log('  epic: the MCP port and autostart flag are read from project settings: OK')

  // The hint names the port and the two real ways to start the server.
  const off = epicStartHint({ reachable: false }, { port: 8123, autoStart: false })
  assert.match(off, /bAutoStartServer=False/)
  assert.match(off, /ModelContextProtocol\.StartServer 8123/)
  assert.match(epicStartHint({ reachable: false }, { port: 8123, autoStart: true }), /auto-starts it/)
  assert.match(epicStartHint({ reachable: true }, { port: 8123, autoStart: false }), /will not return after an editor restart/)
  assert.match(epicStartHint({ reachable: false }, null), /StartServer 8000/)
  console.log('  epic: the start hint names the port and the setting: OK')
}

const inspected = await inspectProject({ directory: projectDir, client: offlineClient() })
assert.equal(inspected.project.modules[0].name, 'ShopifyApp', 'the declared module is reported')
assert.equal(inspected.project.modules[0].sourceFiles, 2, 'the module source files are counted')
assert.equal(inspected.project.modules[0].sourceLayout, 'directory', 'the per-module directory layout is reported')
assert.equal(inspected.project.modules[0].sourceDirectory, join(projectDir, 'Source', 'ShopifyApp'), 'the module source directory is reported')
assert.equal(inspected.plugins.onDisk.count, 1, 'the local plugin descriptor is found')
assert.deepEqual(inspected.plugins.onDisk.unlisted, ['LocalThing'], 'a plugin on disk that the .uproject does not declare is reported')
assert.equal(inspected.editor.connected, false, 'the editor half reports the connection error')
assert.equal(inspected.index, null, 'no indexed counts are reported without an editor')
assert.equal(inspected.readOnly, true, 'the inventory is read-only')
console.log('  project: declared modules/plugins counted, no indexed counts without an editor: OK')

const fakeEditor = {
  status: async () => ({
    project_name: 'ShopifyApp',
    engine_version: '++UE5+Release-5.8-CL-58902052',
    version: '0.25.0',
    total_actions: 1570,
  }),
  callReadOnly: async () => ({
    success: true,
    stats: { assets: 12, nodes: 34, tags: 5, level_index_state: 'degraded: processed 1/2 levels' },
  }),
}
const indexed = await inspectProject({ directory: projectDir, client: fakeEditor })
assert.equal(indexed.index.assets, 12, 'indexed asset count comes from Monolith')
assert.equal(indexed.index.tags, 5, 'indexed tag count comes from Monolith')
assert.deepEqual(indexed.indexHealth, { state: 'degraded', detail: 'processed 1/2 levels' }, 'the index health degrades verbatim')
assert.equal(indexed.provenance.contentCounts, 'monolith index', 'the indexed half is labelled with its provenance')
console.log('  project: indexed counts and health separated from declared facts: OK')

// A module may also live flat in Source/ (Source/<Module>.cpp), which is how PROJECT
// itself is laid out; the count must follow the layout the project uses.
const flatProject = join(fixture, 'FlatProject')
mkdirSync(join(flatProject, 'Source'), { recursive: true })
writeFileSync(join(flatProject, 'FlatProject.uproject'), JSON.stringify({ FileVersion: 3, EngineAssociation: '5.8', Modules: [{ Name: 'FlatProject', Type: 'Runtime' }] }))
writeFileSync(join(flatProject, 'Source', 'FlatProject.cpp'), '// source\n')
writeFileSync(join(flatProject, 'Source', 'FlatProject.h'), '// header\n')
writeFileSync(join(flatProject, 'Source', 'FlatProject.Build.cs'), '// build\n')
const flatInspected = await inspectProject({ directory: flatProject, client: offlineClient() })
assert.equal(flatInspected.project.modules[0].sourceLayout, 'flat', 'a flat Source/ layout is detected')
assert.equal(flatInspected.project.modules[0].sourceFiles, 3, 'flat module files are counted')
assert.equal(flatInspected.project.modules[0].sourceDirectory, join(flatProject, 'Source'), 'the flat layout reports the Source directory')
console.log('  project: flat Source/ layout counted too: OK')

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

// A description can contain the docstring delimiter or a trailing backslash; the
// generated module must still be one well-formed docstring. The full ast.parse
// matrix lives in test/docstring-parse.mjs; this is the cheap shape check.
const escaped = buildToolset({
  toolsetName: 'EscapedDocTools',
  description: 'Toolset with """ inside and a trailing backslash \\',
  tools: [
    {
      name: 'noop_tool',
      description: 'Does nothing """ badly \\',
      parameters: [],
      returns: 'None',
      symbols: [],
    },
  ],
}, new Map())
assert.ok(escaped.code.includes('\\"'), 'every quote is escaped, so no raw delimiter can close the docstring')
assert.ok(!escaped.code.includes('Does nothing """ badly'), 'the tool docstring keeps no raw delimiter')
assert.ok(escaped.code.includes('backslash \\\\'), 'a trailing backslash is escaped too')
console.log('builder: a docstring delimiter in the text cannot break the module: OK')
// --- the MCP transport must read both a JSON body and an SSE stream ----------
{
  const { decodeMessage } = await import('../lib/mcp-client.js')
  const plain = decodeMessage('{"jsonrpc":"2.0","id":7,"result":{"ok":true}}')
  assert.equal(plain.id, 7)
  assert.equal(plain.result.ok, true)

  const streamed = decodeMessage('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/x"}\n\ndata: {"jsonrpc":"2.0","id":9,"result":{"protocolVersion":"2025-06-18"}}\n\n')
  assert.equal(streamed.id, 9, 'the reply with an id wins over a notification')
  assert.equal(streamed.result.protocolVersion, '2025-06-18')
  assert.throws(() => decodeMessage('event: ping\n\n'), /no data: line/)
  assert.throws(() => decodeMessage('   '), /empty body/)
  console.log('transport: a plain body and an SSE stream both decode: OK')
}

// --- workspace-scoped storage: two projects must never share one note ---------
{
  const { workspaceSlug } = await import('../lib/scope.js')
  const { resolveKnowledgeDirectory } = await import('../lib/knowledge.js')
  const { vaultPathFor } = await import('../lib/obsidian.js')

  const alpha = 'D:/Projects/Alpha'
  const beta = 'D:/Projects/Beta'
  const twin = 'E:/Backup/Alpha'
  assert.equal(workspaceSlug(alpha), workspaceSlug('D:/Projects/Alpha'))
  assert.match(workspaceSlug(alpha), /^alpha-[0-9a-f]{8}$/)
  assert.match(workspaceSlug(twin), /^alpha-[0-9a-f]{8}$/)
  assert.notEqual(workspaceSlug(alpha), workspaceSlug(twin), 'same folder name, different path, different folder')
  assert.notEqual(workspaceSlug(alpha), workspaceSlug(beta))
  assert.equal(workspaceSlug(''), '')

  const scoped = resolveKnowledgeDirectory({ enabled: true, dir: 'C:/notes', directory: alpha, workspaceFolders: true })
  assert.equal(scoped.workspace, workspaceSlug(alpha))
  const { sep } = await import('node:path')
  assert.equal(scoped.dir, ['C:/notes', workspaceSlug(alpha)].join('/').split('/').join(sep))
  const flat = resolveKnowledgeDirectory({ enabled: true, dir: 'C:/notes', directory: alpha, workspaceFolders: false })
  assert.equal(flat.workspace, '')
  assert.equal(flat.dir, 'C:/notes')
  const off = resolveKnowledgeDirectory({ enabled: false, dir: 'C:/notes', directory: alpha })
  assert.equal(off.enabled, false)

  assert.equal(vaultPathFor({ vaultPath: 'DSH/Unreal', directory: alpha }), `DSH/Unreal/${workspaceSlug(alpha)}`)
  assert.equal(vaultPathFor({ vaultPath: 'DSH/Unreal', directory: alpha, workspaceFolders: false }), 'DSH/Unreal')
  assert.equal(vaultPathFor({ vaultPath: '', directory: '' }), 'DSH/Unreal')
  assert.notEqual(
    vaultPathFor({ vaultPath: 'DSH/Unreal', directory: alpha }),
    vaultPathFor({ vaultPath: 'DSH/Unreal', directory: twin }),
    'two workspaces mirrored into one vault stay in separate folders',
  )
  console.log('storage: every workspace gets its own notes and vault folder: OK')
}

// --- review 2026-12-01: pages that contain failures, filtered listing, appends --
{
  const { scanScope } = await import('../lib/audit.js')
  const { listChildren } = await import('../lib/inventory.js')
  const { appendNote } = await import('../lib/knowledge.js')

  // A page may carry measured rows AND failures; the offset must advance by both,
  // or the failed entries are requested again on the next page.
  const pages = [
    { mode: 'scan', discovered: 4, offset: 0, rows: [{ assetPath: '/Game/A' }], failed: [{ path: '/Game/BOOM', error: 'boom' }] },
    { mode: 'scan', discovered: 4, offset: 2, rows: [{ assetPath: '/Game/B' }, { assetPath: '/Game/C' }], failed: [] },
  ]
  let call = 0
  const fakeClient = {
    async runAudit() {
      const page = pages[call]
      call += 1
      if (page === undefined) throw new Error('the scan asked for a page that should not exist')
      return JSON.stringify({ output: [{ output: `UPAPI_AUDIT ${JSON.stringify(page)}` }] }).length > 0
        ? { output: [{ output: `UPAPI_AUDIT ${JSON.stringify(page)}` }] }
        : {}
    },
  }
  const scanned = await scanScope({ useManifest: false, client: fakeClient, paths: ['/Game'], chunkSize: 2 })
  assert.equal(scanned.rows.length, 3, 'three measured assets')
  assert.equal(scanned.failed.length, 1, 'the failed asset is kept once')
  assert.equal(scanned.coverage.complete, true)
  assert.equal(scanned.coverage.pages, 2, 'a failed entry must not cost an extra page')
  assert.equal(scanned.coverage.stable, true)

  // A registry that changes size mid-scan is reported, not silently averaged.
  const drifting = [
    { mode: 'scan', discovered: 2, offset: 0, rows: [{ assetPath: '/Game/A' }], failed: [] },
    { mode: 'scan', discovered: 3, offset: 1, rows: [{ assetPath: '/Game/B' }], failed: [] },
    { mode: 'scan', discovered: 3, offset: 2, rows: [{ assetPath: '/Game/C' }], failed: [] },
  ]
  let drift = 0
  const driftClient = { async runAudit() { const page = drifting[drift]; drift += 1; return { output: [{ output: `UPAPI_AUDIT ${JSON.stringify(page)}` }] } } }
  const drifted = await scanScope({ useManifest: false, client: driftClient, paths: ['/Game'], chunkSize: 2 })
  assert.equal(drifted.coverage.stable, false, 'a changed registry size is not called stable')
  assert.equal(drifted.coverage.discoveryDrift.first, 2)
  assert.equal(drifted.coverage.discoveryDrift.later, 3)
  assert.equal(drifted.coverage.discoveryDrift.page, 2, 'the drift names the page that reported it')

  // An empty scope is a complete audit, not a stall.
  const emptyClient = {
    async runAudit() {
      return { output: [{ output: `UPAPI_AUDIT ${JSON.stringify({ mode: 'scan', discovered: 0, offset: 0, rows: [], failed: [] })}` }] }
    },
  }
  const empty = await scanScope({ useManifest: false, client: emptyClient, paths: ['/Game/Empty'], chunkSize: 200 })
  assert.equal(empty.rows.length, 0, 'no assets is a valid answer')
  assert.equal(empty.coverage.complete, true, 'zero of zero is complete')
  assert.equal(empty.coverage.truncated, false)
  assert.equal(empty.coverage.pages, 1, 'one page was enough to learn the scope is empty')

  // Filtering by kind must not report the unfiltered total or a false truncation.
  const inventory = {
    names: ['unreal.Actor', 'unreal.Actor.get_actor_location', 'unreal.Actor.set_actor_location', 'unreal.Actor.RootComponent'],
    kinds: ['py:class', 'py:method', 'py:method', 'py:property'],
    uris: ['a', 'b', 'c', 'd'],
    lower: ['unreal.actor', 'unreal.actor.get_actor_location', 'unreal.actor.set_actor_location', 'unreal.actor.rootcomponent'],
    docBaseUrl: 'https://docs.example/api/',
    index: new Map(),
  }
  const onlyMethods = listChildren(inventory, { parent: 'unreal.Actor', kind: 'method', limit: 10 })
  assert.equal(onlyMethods.total, 2, 'the filtered total counts only methods')
  assert.equal(onlyMethods.rows.length, 2)
  assert.equal(onlyMethods.truncated, false, 'two of two is not truncated')
  assert.deepEqual(
    onlyMethods.counts.map((entry) => entry.kind).sort(),
    ['method', 'property'],
    'the per-kind histogram still describes every direct member',
  )
  const allMembers = listChildren(inventory, { parent: 'unreal.Actor', limit: 10 })
  assert.equal(allMembers.total, 3, 'unfiltered listing still counts every direct member')

  // Two concurrent appends into one note must both land, separated by exactly one
  // blank line: the per-path queue serialises the read-then-append.
  const root = mkdtempSync(join(tmpdir(), 'upapi-append-'))
  const [first, second] = await Promise.all([
    appendNote({ root, name: 'Race', title: 'one', body: 'first block' }),
    appendNote({ root, name: 'Race', title: 'two', body: 'second block' }),
  ])
  assert.equal(first.created, true, 'the first append creates the note')
  assert.equal(second.created, false, 'the second append finds it')
  const { readFileSync } = await import('node:fs')
  const written = readFileSync(join(root, 'Race.md'), 'utf8')
  assert.ok(written.includes('first block') && written.includes('second block'), 'both blocks are present')
  assert.equal(written.split('\n\n\n').length - 1, 0, 'no doubled blank line from a stale separator')
  console.log('review: failed pages, filtered totals and concurrent appends: OK')
}

// --- manifest scan: one enumeration, explicit name batches, resumable ----------
{
  const { tmpdir } = await import('node:os')
  const { join: joinPath } = await import('node:path')
  const audit = await import('../lib/audit.js')
  const packages = Array.from({ length: 5 }, (_, index) => `/Game/M${index}`)
  const modes = []
  const requestOf = (script) => {
    const match = /_upapi_json\.loads\("((?:[^"\\]|\\.)*)"\)/.exec(script)
    return JSON.parse(JSON.parse('"' + match[1] + '"'))
  }
  const fakeRows = (list) => list.map((path) => ({
    assetPath: path,
    assetClass: 'Texture2D',
    assetClassKnown: true,
    hardDependencyCount: 1,
    softDependencyCount: 0,
    fanIn: 0,
    isLoaded: true,
  }))
  const manifestPayload = () => ({
    output: [{
      output: `UPAPI_AUDIT ${JSON.stringify({
        mode: 'manifest',
        discovered: packages.length,
        sha256: 'manifest-digest-abcdef',
        packages,
        coverage: { scopePaths: 1, registered: 7, deduped: packages.length },
      })}`,
    }],
  })
  const manifestClient = {
    async runAudit(script) {
      const mode = requestOf(script).mode
      modes.push(mode)
      if (mode === 'manifest') return manifestPayload()
      const slice = requestOf(script).packages
      return { output: [{ output: `UPAPI_AUDIT ${JSON.stringify({ mode: 'rows', delivered: slice.length, rows: fakeRows(slice), failed: [] })}` }] }
    },
  }
  const scanned = await audit.scanScope({ client: manifestClient, paths: ['/Game'], chunkSize: 2 })
  assert.equal(scanned.rows.length, packages.length, 'every package is measured through the manifest path')
  assert.equal(scanned.coverage.measures.enumerations, 1, 'one enumeration for the whole scan, not one per page')
  assert.equal(scanned.coverage.enumerated, packages.length, 'enumeration cost equals the package count')
  assert.equal(scanned.coverage.pages, 3, 'five names in pages of two is three pages')
  assert.equal(modes.filter((mode) => mode === 'rows').length, 3, 'the package list was sent three times, the registry was read once')
  assert.equal(scanned.manifest.sha256, 'manifest-digest-abcdef')

  // Running out of page budget is a partial answer with a reason, never a lie.
  const budgetDir = mkdtempSync(joinPath(tmpdir(), 'upapi-budget-'))
  const partial = await audit.scanScope({ client: manifestClient, paths: ['/Game'], chunkSize: 2, checkpointDir: budgetDir, maxPages: 2 })
  assert.equal(partial.coverage.complete, false, 'a budget stop is not complete')
  assert.equal(partial.coverage.truncated, true, 'a budget stop is truncated')
  assert.match(partial.reason, /stopped after 2 page\(s\).*resume/, 'the answer says how far it got and how to continue')
  assert.equal(partial.rows.length, 4, 'the pages that ran are returned')
  assert.equal(partial.coverage.checkpoint.enabled, true, 'the checkpoint was written before the stop')

  // A crash mid-scan must leave a checkpoint that resumes after the committed page.
  const checkpointDir = mkdtempSync(joinPath(tmpdir(), 'upapi-ck-'))
  let rowsCalls = 0
  const flakyClient = {
    async runAudit(script) {
      const mode = requestOf(script).mode
      if (mode === 'manifest') return manifestPayload()
      rowsCalls += 1
      if (rowsCalls === 2) throw new Error('the editor went away mid-scan')
      const slice = requestOf(script).packages
      return { output: [{ output: `UPAPI_AUDIT ${JSON.stringify({ mode: 'rows', delivered: slice.length, rows: fakeRows(slice), failed: [] })}` }] }
    },
  }
  await assert.rejects(
    audit.scanScope({ client: flakyClient, paths: ['/Game'], chunkSize: 2, checkpointDir }),
    /the editor went away/,
    'a mid-scan failure is reported, not silently completed',
  )
  const resumed = await audit.scanScope({ client: flakyClient, paths: ['/Game'], chunkSize: 2, checkpointDir, resume: true })
  assert.equal(resumed.rows.length, packages.length, 'the resumed scan measures every package exactly once')
  assert.equal(resumed.manifest.resumedFrom.index, 2, 'it resumed after the last committed page')
  assert.equal(resumed.coverage.checkpoint.rejected, null, 'the checkpoint was accepted, not refused')

  // A checkpoint from another scope is refused, never merged.
  const otherScope = {
    async runAudit(script) {
      const mode = requestOf(script).mode
      if (mode === 'manifest') {
        return { output: [{ output: `UPAPI_AUDIT ${JSON.stringify({ mode: 'manifest', discovered: 1, sha256: 'a-different-scope', packages: ['/Game/Only'], coverage: { scopePaths: 1, registered: 1, deduped: 1 } })}` }] }
      }
      return { output: [{ output: `UPAPI_AUDIT ${JSON.stringify({ mode: 'rows', delivered: 1, rows: fakeRows(['/Game/Only']), failed: [] })}` }] }
    },
  }
  const refused = await audit.scanScope({ client: otherScope, paths: ['/Game/Other'], chunkSize: 2, checkpointDir, resume: true })
  assert.equal(refused.rows.length, 1, 'the scan still runs fresh instead of merging a foreign checkpoint')
  assert.equal(refused.coverage.checkpoint.rejected, null, 'a different digest simply maps to a different checkpoint file')

  // An unreadable checkpoint for the current scope is refused out loud.
  const brokenPaths = audit.checkpointPaths(checkpointDir, 'a-different-scope')
  writeFileSync(brokenPaths.meta, `${JSON.stringify({ schema: 2, index: 1 })}\n`)
  const broken = await audit.scanScope({ client: otherScope, paths: ['/Game/Other'], chunkSize: 2, checkpointDir, resume: true })
  assert.match(broken.coverage.checkpoint.rejected, /unknown schema/, 'a checkpoint this plugin cannot read is refused, not trusted')
  assert.equal(broken.rows.length, 1, 'and the scan still completes from a fresh start')

  // Comparison is by package path and refuses two different scopes.
  const baselineRows = [
    { assetPath: '/Game/A', assetClass: 'Texture2D', assetClassKnown: true, hardDependencyCount: 1, softDependencyCount: 0, fanIn: 2, diskBytes: 10 },
    { assetPath: '/Game/B', assetClass: 'Material', assetClassKnown: true, hardDependencyCount: 0, softDependencyCount: 0, fanIn: 1, diskBytes: 5 },
  ]
  const currentRows = [
    { assetPath: '/Game/A', assetClass: 'Material', assetClassKnown: true, hardDependencyCount: 3, softDependencyCount: 0, fanIn: 4, diskBytes: 20 },
    { assetPath: '/Game/C', assetClass: 'StaticMesh', assetClassKnown: true, hardDependencyCount: 0, softDependencyCount: 0, fanIn: 0, diskBytes: 7 },
  ]
  const comparison = audit.compareAuditRuns({ rows: baselineRows, manifestSha256: 'same' }, { rows: currentRows, manifestSha256: 'same' })
  assert.equal(comparison.comparable, true, 'the same scope is comparable')
  assert.deepEqual(comparison.added, ['/Game/C'], 'a new package is an addition')
  assert.deepEqual(comparison.removed, ['/Game/B'], 'a missing package is a removal')
  assert.deepEqual(comparison.classChanged.map((entry) => entry.after), ['Material'], 'a class change is reported')
  assert.equal(comparison.diskBytes.delta, 10, 'disk bytes are compared only where both runs have the package')
  const mismatch = audit.compareAuditRuns({ rows: baselineRows, manifestSha256: 'one' }, { rows: currentRows, manifestSha256: 'two' })
  assert.equal(mismatch.comparable, false, 'two scopes are never diffed into one misleading result')
  assert.match(mismatch.reason, /different scopes/)
  console.log('audit: manifest scan, checkpoint resume and run comparison: OK')
}

// --- versioned inventory cache: one engine version cannot overwrite another -----
{
  const { DEFAULT_DOC_BASE_URL, DOCUMENTED_VERSION, cacheFileName, loadInventory } = await import('../lib/inventory.js')
  const { deflateSync } = await import('node:zlib')
  const { writeFileSync: write } = await import('node:fs')
  const { join: joinPath } = await import('node:path')
  const { tmpdir } = await import('node:os')
  assert.equal(DOCUMENTED_VERSION, '5.8', 'the plugin names the version it documents')
  assert.equal(cacheFileName(), 'unreal-python-objects-5.8.inv', 'the default cache file is version-keyed')
  assert.equal(cacheFileName('5.9'), 'unreal-python-objects-5.9.inv', 'another version gets another file')
  const cacheDir = mkdtempSync(joinPath(tmpdir(), 'upapi-inv-'))
  const body = [
    '# Sphinx inventory version 2',
    '# Project: Unreal Python',
    '# Version: 5.8',
    '# The remainder of this file is compressed using zlib.',
  ].join('\n')
  const entry = 'unreal.Actor py:class 1 class/Actor.html#$ -\n'
  write(joinPath(cacheDir, cacheFileName('5.8')), Buffer.concat([Buffer.from(`${body}\n`), deflateSync(Buffer.from(entry))]))
  const loaded = await loadInventory({ docBaseUrl: DEFAULT_DOC_BASE_URL, cacheDir, refreshHours: 9999 })
  assert.equal(loaded.source, 'cache', 'a version-keyed cache file is reused')
  assert.equal(loaded.documentedVersion, '5.8', 'the loader says which documentation it read')
  assert.equal(loaded.inventory.version, '5.8', 'the inventory keeps its own version header')
}

console.log('\nSMOKE OK')






