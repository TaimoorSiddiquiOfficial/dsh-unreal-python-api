#!/usr/bin/env node
/**
 * A5: run the full audit against the live editor with the 1.17.0 code and write the
 * evidence files. This script is not shipped (test/ is outside files[]); it exists so
 * the same run can be repeated and compared later.
 *
 * Usage: node test/live-audit.mjs <projectDir> [outDir]
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { checkPaths, phaseChecks, renderAuditSummary, scanScope, summarizeAudit, withDiskSizes } from '../lib/audit.js'
import { createMonolithClient } from '../lib/monolith.js'

const projectDir = process.argv[2]
if (projectDir === undefined) {
  console.error('usage: node test/live-audit.mjs <projectDir> [outDir]')
  process.exit(2)
}
const outDir = resolve(process.argv[3] ?? join(projectDir, 'Saved', 'Verification'))
mkdirSync(outDir, { recursive: true })

const client = createMonolithClient({ url: 'http://127.0.0.1:9316/mcp', timeoutMs: 120_000, clientName: 'dsh-unreal-python-api/live-audit' })
const started = Date.now()
let lastPrint = 0

const scan = await scanScope({
  client,
  paths: ['/Game'],
  chunkSize: 200,
  listed: 250,
  onProgress({ pages, rows, discovered }) {
    const now = Date.now()
    if (now - lastPrint > 10_000 || rows === discovered) {
      lastPrint = now
      console.log(`page ${pages}: ${rows}/${discovered} rows, ${Math.round((now - started) / 1000)}s`)
    }
  },
})

const rows = withDiskSizes(projectDir, scan.rows)

const dependencyPaths = new Set()
for (const row of rows) {
  for (const path of row.hardDependencies ?? []) dependencyPaths.add(path)
  for (const path of row.softDependencies ?? []) dependencyPaths.add(path)
}
const toCheck = [...dependencyPaths].filter((path) => path.startsWith('/Game/')).sort().slice(0, 3000)
const answers = toCheck.length > 0 ? await checkPaths({ client, paths: toCheck }) : new Map()

const summary = summarizeAudit(rows, { resolveAnswers: answers, coverage: scan.coverage })
const checks = phaseChecks(rows, summary)
const generatedAt = new Date().toISOString()

const auditFile = join(outDir, 'ASSET_MEMORY_AUDIT_1_17_FULL.json')
writeFileSync(auditFile, `${JSON.stringify({ generatedAt, projectDir, paths: ['/Game'], coverage: scan.coverage, failed: scan.failed, skipped: scan.skipped, summary, rows }, null, 2)}\n`, 'utf8')

const summaryFile = join(outDir, 'ASSET_MEMORY_AUDIT_1_17_SUMMARY.json')
writeFileSync(summaryFile, `${JSON.stringify({ generatedAt, projectDir, scope: '/Game', coverage: scan.coverage, failed: scan.failed, skipped: scan.skipped, resolvedChecked: answers.size, summary, checks }, null, 2)}\n`, 'utf8')

const markdown = renderAuditSummary(summary, {
  projectDir,
  generatedAt,
  coverage: scan.coverage,
  failed: scan.failed,
  skipped: scan.skipped,
  resolvedChecked: answers.size,
  scope: '/Game',
  checks,
})
const markdownFile = join(outDir, 'ASSET_MEMORY_AUDIT_1_17_SUMMARY.md')
writeFileSync(markdownFile, markdown, 'utf8')

console.log('')
console.log(`elapsed ${Math.round((Date.now() - started) / 1000)}s`)
console.log(`rows ${rows.length}, coverage ${JSON.stringify(scan.coverage)}`)
console.log(`edges hard ${summary.hardEdges} soft ${summary.softEdges} combined ${summary.bothEdges} overlap ${summary.overlap} (${summary.overlapSource})`)
console.log(`self-references ${summary.selfReferences.length}, attribution ${summary.attributionConfidence}`)
console.log(`notLoadable ${summary.notLoadable}, unknownClass ${summary.unknownClass}, nullDeps ${summary.nullDependencies}, nullRefs ${summary.nullReferencers}`)
console.log(`anomalies ${summary.anomalies.length}`)
console.log(`written: ${auditFile}`)
console.log(`written: ${summaryFile}`)
console.log(`written: ${markdownFile}`)
