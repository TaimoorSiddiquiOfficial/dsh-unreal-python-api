/**
 * Re-render the Phase A deliverables from a full audit JSON that a live run
 * already wrote (no editor needed).
 *
 * Run: node test/render-audit.mjs <ASSET_MEMORY_AUDIT.json> [outputDir]
 *
 * It never invents a measurement: the summary comes from the stored rows, and
 * the three named checks are recomputed from those same rows.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { phaseChecks, renderAuditSummary, summarizeAudit } from '../lib/audit.js'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = dirname(here)
const inputPath = process.argv[2]
const outputDir = process.argv[3] === undefined ? join(packageRoot, 'docs') : process.argv[3]
if (inputPath === undefined) {
  console.error('usage: node test/render-audit.mjs <ASSET_MEMORY_AUDIT.json> [outputDir]')
  process.exit(2)
}

const audit = JSON.parse(readFileSync(inputPath, 'utf8'))
const rows = audit.rows ?? []
const summary = summarizeAudit(rows)
// Keep the unresolved list the live run measured; it cannot be recomputed here.
if (Array.isArray(audit.summary?.unresolved)) summary.unresolved = audit.summary.unresolved
if (typeof audit.summary?.fanInThreshold === 'number') summary.fanInThreshold = audit.summary.fanInThreshold
const checks = phaseChecks(rows, summary)

mkdirSync(outputDir, { recursive: true })
const aggregatePath = join(outputDir, 'ASSET_MEMORY_AUDIT_SUMMARY.json')
const markdownPath = join(outputDir, 'ASSET_MEMORY_SUMMARY.md')
const aggregate = { ...audit, rows: undefined, summary, checks }
writeFileSync(aggregatePath, `${JSON.stringify(aggregate, null, 2)}\n`, 'utf8')
writeFileSync(
  markdownPath,
  renderAuditSummary(summary, {
    projectDir: audit.projectDir ?? '',
    generatedAt: audit.generatedAt ?? new Date().toISOString(),
    coverage: audit.coverage,
    failed: audit.failed ?? [],
    skipped: audit.skipped ?? [],
    resolvedChecked: audit.dependencyChecks?.checked ?? 0,
    scope: audit.scope ?? '/Game',
    checks,
  }),
  'utf8',
)
console.log(`rows: ${rows.length}`)
console.log(`written: ${aggregatePath}`)
console.log(`written: ${markdownPath}`)
