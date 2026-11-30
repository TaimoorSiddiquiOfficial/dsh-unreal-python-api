/**
 * Live asset audit against the running editor (opt-in; needs UE + Monolith).
 *
 * It asks the Asset Registry only — nothing is loaded, saved or modified — and
 * writes the two Phase A deliverables beside the design dossier.
 *
 * Run: node test/live-audit.mjs ["/Game/HOPTRENDY"] [limit]
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildAuditScript, parseAuditResult, renderAuditSummary, summarizeAudit, withDiskSizes } from '../lib/audit.js'
import { DEFAULT_MONOLITH_URL, createMonolithClient } from '../lib/monolith.js'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = dirname(here)
const projectDir = process.env.UPAPI_PROJECT_DIR ?? 'D:\\HOP TRENDY UNREAL\\Unreal Projects\\TDA'
const paths = process.argv[2] === undefined ? ['/Game/HOPTRENDY'] : [process.argv[2]]
const limit = process.argv[3] === undefined ? 200 : Number(process.argv[3])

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

const payload = await client.runAudit(buildAuditScript({ paths, limit }))
const measured = parseAuditResult(payload)
const rows = withDiskSizes(projectDir, measured.rows)
const summary = summarizeAudit(rows)
const generatedAt = new Date().toISOString()

const jsonPath = join(packageRoot, 'docs', 'ASSET_MEMORY_AUDIT.json')
const markdownPath = join(packageRoot, 'docs', 'ASSET_MEMORY_SUMMARY.md')
mkdirSync(dirname(jsonPath), { recursive: true })
writeFileSync(
  jsonPath,
  `${JSON.stringify({ generatedAt, projectDir, paths, limit, scanned: measured.scanned, truncated: measured.truncated, summary, rows }, null, 2)}\n`,
  'utf8',
)
writeFileSync(markdownPath, renderAuditSummary(summary, { projectDir, generatedAt }), 'utf8')

console.log(`rows=${rows.length} truncated=${measured.truncated} elapsedMs=${Date.now() - startedAt}`)
console.log(
  `loaded=${summary.loaded} unloaded=${summary.unloaded} unknown=${summary.unknownLoadState} sized=${summary.sized} diskBytesTotal=${summary.diskBytesTotal}`,
)
console.log(`hardEdges=${summary.hardEdges} softEdges=${summary.softEdges} bothEdges=${summary.bothEdges} overlap=${summary.overlap}`)
console.log(`candidates=${summary.candidates.length} notes=${summary.notes.length}`)
console.log(`written: ${jsonPath}`)
console.log(`written: ${markdownPath}`)
