/**
 * Live full-scope asset audit against the running editor (opt-in; needs UE + Monolith).
 *
 * It asks the Asset Registry only — nothing is loaded, saved, renamed or deleted —
 * pages until every discovered package is accounted for, checks the /Game
 * dependency paths for existence, and writes the Phase A deliverables.
 *
 * Run: node test/live-audit.mjs ["/Game"] [chunkSize] [maxDependencyChecks] [outputDir]
 *
 * Writes three files: the full rows (`ASSET_MEMORY_AUDIT.json`, large), the
 * aggregate without rows (`ASSET_MEMORY_AUDIT_SUMMARY.json`, small enough to
 * commit) and the Markdown report (`ASSET_MEMORY_SUMMARY.md`).
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkPaths, phaseChecks, renderAuditSummary, scanScope, summarizeAudit, withDiskSizes } from '../lib/audit.js'
import { DEFAULT_MONOLITH_URL, createMonolithClient } from '../lib/monolith.js'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = dirname(here)
const projectDir = process.env.UPAPI_PROJECT_DIR ?? 'D:\\HOP TRENDY UNREAL\\Unreal Projects\\TDA'
const scope = process.argv[2] === undefined ? '/Game' : process.argv[2]
const chunkSize = process.argv[3] === undefined ? 200 : Number(process.argv[3])
const maxDependencyChecks = process.argv[4] === undefined ? 3000 : Number(process.argv[4])
const outputDir = process.argv[5] === undefined ? join(packageRoot, 'docs') : process.argv[5]

const client = createMonolithClient({ url: DEFAULT_MONOLITH_URL, timeoutMs: 300_000 })
const startedAt = Date.now()
const hello = await client.initialize()
console.log('editor:', hello?.serverInfo?.name ?? 'unknown', hello?.serverInfo?.version ?? '')
const status = await client.status()
console.log('status:', `running=${status.server_running} engine=${status.engine_version} project=${status.project_name}`)
if (status.server_running !== true) {
  console.error('the editor is not running; a cached status is not a measurement')
  process.exit(2)
}

console.log(`scanning ${scope} in pages of ${chunkSize}`)
const scan = await scanScope({
  client,
  paths: [scope],
  chunkSize,
  listed: 250,
  onProgress: (page) => {
    process.stdout.write(`\r  page ${page.pages}: ${page.rows}/${page.discovered} measured, ${page.failed} failed   `)
  },
})
process.stdout.write('\n')
console.log('coverage:', JSON.stringify(scan.coverage))

const rows = withDiskSizes(projectDir, scan.rows)
const dependencyPaths = new Set()
for (const row of rows) {
  for (const path of row.hardDependencies ?? []) dependencyPaths.add(path)
  for (const path of row.softDependencies ?? []) dependencyPaths.add(path)
}
const gamePaths = [...dependencyPaths].filter((path) => path.startsWith('/Game/')).sort()
const toCheck = gamePaths.slice(0, maxDependencyChecks)
console.log(`dependency paths under /Game: ${gamePaths.length}; checking ${toCheck.length}`)
const answers = toCheck.length === 0 ? new Map() : await checkPaths({ client, paths: toCheck })
const summary = summarizeAudit(rows, { resolveAnswers: answers })
const generatedAt = new Date().toISOString()
const checks = phaseChecks(rows, summary)
const dependencyChecks = { discovered: gamePaths.length, checked: toCheck.length, capped: gamePaths.length > toCheck.length }

mkdirSync(outputDir, { recursive: true })
const jsonPath = join(outputDir, 'ASSET_MEMORY_AUDIT.json')
const aggregatePath = join(outputDir, 'ASSET_MEMORY_AUDIT_SUMMARY.json')
const markdownPath = join(outputDir, 'ASSET_MEMORY_SUMMARY.md')
writeFileSync(jsonPath, `${JSON.stringify({ generatedAt, projectDir, scope, paths: [scope], coverage: scan.coverage, failed: scan.failed, skipped: scan.skipped, dependencyChecks, summary, checks, rows })}\n`, 'utf8')
writeFileSync(aggregatePath, `${JSON.stringify({ generatedAt, projectDir, scope, paths: [scope], coverage: scan.coverage, failed: scan.failed, skipped: scan.skipped, dependencyChecks, summary, checks }, null, 2)}\n`, 'utf8')
writeFileSync(
  markdownPath,
  renderAuditSummary(summary, {
    projectDir,
    generatedAt,
    coverage: scan.coverage,
    failed: scan.failed,
    skipped: scan.skipped,
    resolvedChecked: answers.size,
    scope,
    checks,
  }),
  'utf8',
)

console.log(`rows=${rows.length} failed=${scan.failed.length} duplicates=${scan.skipped.length} elapsedMs=${Date.now() - startedAt}`)
console.log(`loaded=${summary.loaded} unloaded=${summary.unloaded} unknown=${summary.unknownLoadState} sized=${summary.sized} diskBytesTotal=${summary.diskBytesTotal}`)
console.log(`edges: hard=${summary.hardEdges} soft=${summary.softEdges} combined=${summary.bothEdges} overlap=${summary.overlap}`)
console.log(`fanIn: p50=${summary.fanIn.p50} p90=${summary.fanIn.p90} p99=${summary.fanIn.p99} max=${summary.fanIn.max} threshold=${summary.fanInThreshold}`)
console.log(`selfReferences=${summary.selfReferences.length} redirectors=${summary.redirectors.length} missingFiles=${summary.missingFiles.length} unresolved=${summary.unresolved.length}`)
console.log(`written: ${jsonPath}`)
console.log(`written: ${aggregatePath}`)
console.log(`written: ${markdownPath}`)
