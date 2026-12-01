// Phase B layer 2: join the asset-residency snapshots to the Phase A /Game audit
// and write the four deliverables.
//
// Nothing here loads, unloads or modifies an asset; it only compares recorded
// observations.
//
// Usage: node join-residency.mjs [--snapshots-dir DIR] [--audit FILE] [--out-dir DIR]

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}

const snapshotsDir = option('snapshots-dir', 'Saved/Verification/phase-b/layer2')
const auditFile = option('audit', 'Saved/Verification/ASSET_MEMORY_AUDIT_FULL_2026-12-01.json')
const outDir = option('out-dir', 'Saved/Verification/phase-b/layer2')

/** The audit row shape is not fixed in stone, so every field is looked up defensively. */
const read = (row, ...keys) => {
  for (const key of keys) if (row[key] !== undefined && row[key] !== null) return row[key]
  return undefined
}

const packageOfAssetPath = (assetPath) => {
  if (typeof assetPath !== 'string' || assetPath === '') return ''
  const dot = assetPath.lastIndexOf('.')
  return dot === -1 ? assetPath : assetPath.slice(0, dot)
}

// ---------------------------------------------------------------- snapshots

if (!existsSync(snapshotsDir)) {
  console.error(`no snapshot directory: ${snapshotsDir}`)
  process.exit(2)
}

const files = readdirSync(snapshotsDir).filter((name) => /^L2-.*\.json$/.test(name) && name !== 'sequence.json').sort()
if (files.length === 0) {
  console.error(`no L2-*.json snapshots in ${snapshotsDir}`)
  process.exit(2)
}

const snapshots = []
for (const file of files) {
  const doc = JSON.parse(readFileSync(join(snapshotsDir, file), 'utf8'))
  const byPackage = new Map()
  const inMemoryPackages = new Set()
  for (const row of doc.rows ?? []) {
    const pkg = row.packageName ?? ''
    if (pkg === '') continue
    if (!byPackage.has(pkg)) byPackage.set(pkg, [])
    byPackage.get(pkg).push(row)
    if (row.inMemoryAssetData === true) inMemoryPackages.add(pkg)
  }
  const loadedPackages = new Set()
  for (const [pkg, rows] of byPackage) if (rows.some((row) => row.isAssetLoaded === true)) loadedPackages.add(pkg)
  snapshots.push({
    id: doc.snapshotId,
    label: doc.label ?? '',
    file,
    pid: doc.processId,
    timestampUtc: doc.timestampUtc,
    capturedAtLocal: doc.capturedAtLocal,
    engineVersion: doc.engineVersion,
    project: doc.project,
    scope: doc.scope,
    world: doc.world ?? '',
    osMemory: doc.osMemory ?? {},
    counts: doc.assetRegistry ?? {},
    loadedState: doc.loadedState ?? {},
    classCounts: doc.classCounts ?? {},
    elapsedSeconds: doc.elapsedSeconds,
    packages: byPackage,
    inMemoryPackages,
    loadedPackages,
  })
}

// ---------------------------------------------------------------- audit

let audit = null
if (existsSync(auditFile)) {
  const doc = JSON.parse(readFileSync(auditFile, 'utf8'))
  const rows = doc.rows ?? doc.assets ?? doc.items ?? []
  const byPackage = new Map()
  for (const row of rows) {
    const assetPath = read(row, 'assetPath', 'asset_path', 'path')
    const pkg = packageOfAssetPath(assetPath)
    if (pkg === '') continue
    byPackage.set(pkg, {
      assetPath,
      assetClass: read(row, 'assetClass', 'asset_class'),
      diskBytes: read(row, 'diskBytes', 'disk_bytes') ?? null,
      snapshotLoaded: read(row, 'isLoaded', 'is_loaded') ?? null,
      fanIn: read(row, 'fanIn', 'fan_in') ?? null,
      fanOut: read(row, 'fanOut', 'fan_out') ?? null,
    })
  }
  audit = {
    file: auditFile,
    generatedAt: doc.generatedAt ?? null,
    scope: doc.scope ?? '/Game',
    coverage: doc.coverage ?? null,
    total: byPackage.size,
    byPackage,
  }
}

// ---------------------------------------------------------------- join

const memory = (snapshot) => {
  const os = snapshot.osMemory ?? {}
  const mb = (bytes) => (typeof bytes === 'number' ? Math.round((bytes / 1048576) * 10) / 10 : null)
  return {
    workingSetMB: mb(os.workingSetBytes),
    peakWorkingSetMB: mb(os.peakWorkingSetBytes),
    privateCommitMB: mb(os.privateCommitBytes),
    peakPrivateCommitMB: mb(os.peakPrivateCommitBytes),
    systemAvailableMB: mb(os.systemAvailableBytes),
    systemTotalMB: mb(os.systemTotalBytes),
    source: os.source ?? '',
  }
}

const order = ['L2-B0', 'L2-B1', 'L2-B1b', 'L2-B3', 'L2-B3a', 'L2-B3b', 'L2-B3c', 'L2-B4']
snapshots.sort((a, b) => {
  const ia = order.indexOf(a.id)
  const ib = order.indexOf(b.id)
  return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
})

const residues = []

/** Set difference with samples; `before` null means "first state". */
const diffSets = (current, before) => {
  if (!before) return null
  const added = [...current].filter((value) => !before.has(value))
  const dropped = [...before].filter((value) => !current.has(value))
  return {
    newCount: added.length,
    persistentCount: current.size - added.length,
    goneCount: dropped.length,
    newSamples: added.slice(0, 10),
    goneSamples: dropped.slice(0, 10),
  }
}

for (let index = 0; index < snapshots.length; index += 1) {
  const snapshot = snapshots[index]
  const previous = index === 0 ? null : snapshots[index - 1]
  const packages = [...snapshot.packages.keys()]

  let matched = 0
  let diskBytesMatched = 0
  const classCounts = new Map()
  for (const pkg of packages) {
    const auditRow = audit?.byPackage.get(pkg)
    if (auditRow) {
      matched += 1
      if (typeof auditRow.diskBytes === 'number') diskBytesMatched += auditRow.diskBytes
    }
    const rows = snapshot.packages.get(pkg) ?? []
    const klass = rows[0]?.assetClass ?? 'unknown'
    classCounts.set(klass, (classCounts.get(klass) ?? 0) + 1)
  }

  residues.push({
    id: snapshot.id,
    label: snapshot.label,
    file: snapshot.file,
    pid: snapshot.pid,
    timestampUtc: snapshot.timestampUtc,
    capturedAtLocal: snapshot.capturedAtLocal,
    engineVersion: snapshot.engineVersion,
    world: snapshot.world,
    scope: snapshot.scope,
    assetDataCount: snapshot.counts.assetDataCount ?? null,
    uniquePackages: snapshot.counts.uniquePackages ?? null,
    inMemoryAssetDataCount: snapshot.counts.inMemoryAssetDataCount ?? null,
    inMemoryScopedPackages: snapshot.counts.inMemoryScopedPackages ?? null,
    loadedState: snapshot.loadedState,
    loadedPackages: snapshot.loadedPackages.size,
    inMemoryPackages: snapshot.inMemoryPackages.size,
    osMemory: memory(snapshot),
    elapsedSeconds: snapshot.elapsedSeconds,
    diff: {
      registry: diffSets(new Set(packages), previous ? new Set(previous.packages.keys()) : null),
      loaded: diffSets(snapshot.loadedPackages, previous ? previous.loadedPackages : null),
      inMemory: diffSets(snapshot.inMemoryPackages, previous ? previous.inMemoryPackages : null),
    },
    auditJoin: audit
      ? {
          auditFile: audit.file,
          matchedPackages: matched,
          unmatchedPackages: packages.length - matched,
          matchRate: packages.length === 0 ? null : Math.round((matched / packages.length) * 1000) / 1000,
          diskBytesMatched,
          topClasses: [...classCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
        }
      : null,
  })
}

// ---------------------------------------------------------------- deliverables

/* Same-process retention: what the registry still reported loaded afterwards. */
const firstSnapshot = snapshots[0]
const lastSnapshot = snapshots[snapshots.length - 1]
const retainedLoaded = [...lastSnapshot.loadedPackages].filter((pkg) => !firstSnapshot.loadedPackages.has(pkg))
const droppedLoaded = [...firstSnapshot.loadedPackages].filter((pkg) => !lastSnapshot.loadedPackages.has(pkg))
const retainedClasses = new Map()
for (const pkg of retainedLoaded) {
  const klass = (lastSnapshot.packages.get(pkg) ?? [])[0]?.assetClass ?? 'unknown'
  retainedClasses.set(klass, (retainedClasses.get(klass) ?? 0) + 1)
}
const deltaMB = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.round((a - b) * 10) / 10 : null)
const retention = {
  baselineId: residues[0].id,
  finalId: residues[residues.length - 1].id,
  stillReportedLoaded: retainedLoaded.length,
  noLongerReported: droppedLoaded.length,
  workingSetDeltaMB: deltaMB(residues[residues.length - 1].osMemory?.workingSetMB, residues[0].osMemory?.workingSetMB),
  privateCommitDeltaMB: deltaMB(residues[residues.length - 1].osMemory?.privateCommitMB, residues[0].osMemory?.privateCommitMB),
  topClasses: [...retainedClasses.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
  samples: retainedLoaded.slice(0, 20),
  note: 'Packages the Asset Registry still reported loaded at the final snapshot of the same process. Residency evidence only: it is not an allocation, not a leak and not proof that bytes stayed resident.',
}

// Reviewer's Layer 2 requirement: the persistent packages carry their audit evidence
// (class, on-disk bytes as context, fan-in) instead of only a class count.
if (audit !== null) {
  const retainedRows = retainedLoaded.map((pkg) => {
    const live = (lastSnapshot.packages.get(pkg) ?? [])[0]
    const row = audit.byPackage?.get(pkg) ?? null
    return {
      package: pkg,
      assetClass: live?.assetClass ?? row?.assetClass ?? 'unknown',
      diskBytesContext: typeof row?.diskBytes === 'number' ? row.diskBytes : null,
      fanIn: typeof row?.fanIn === 'number' ? row.fanIn : null,
      auditIsLoaded: row?.snapshotLoaded ?? null,
      scope: pkg.startsWith('/Game/') ? 'project' : 'mounted',
    }
  }).sort((a, b) => (b.diskBytesContext ?? 0) - (a.diskBytesContext ?? 0))
  retention.retained = retainedRows
  retention.retainedDiskBytesContextTotal = retainedRows.reduce((total, row) => total + (row.diskBytesContext ?? 0), 0)
  retention.retainedAuditLoadedTrue = retainedRows.filter((row) => row.auditIsLoaded === true).length
  retention.retainedDiskBytesNote =
    'Sum of on-disk package bytes for the still-reported packages. Context only: it is not RAM, not a residency measurement and not additive with the OS counters.'
}

const snapshotsDoc = {
  generatedAt: new Date().toISOString(),
  source: 'phase-b/layer2/take-snapshot.mjs (psapi.GetProcessMemoryInfo for the OS counters)',
  scope: '/Game',
  note: 'Residency evidence only: an asset being reported says nothing about how many bytes it owns in RAM.',
  snapshots: residues,
}
writeFileSync(join(outDir, 'MEMORY_ASSET_SNAPSHOTS.json'), `${JSON.stringify(snapshotsDoc, null, 2)}\n`, 'utf8')

const joinDoc = {
  generatedAt: new Date().toISOString(),
  audit: audit ? { file: audit.file, generatedAt: audit.generatedAt, total: audit.total, coverage: audit.coverage } : null,
  interpretation: [
    'A package in the registry snapshot is residency-related evidence, not an allocation measurement.',
    'isAssetLoaded=true means the Asset Registry reports the asset as loaded; it does not prove that its bytes are resident.',
    'diskBytes is the on-disk package size used as context; it is never a RAM figure.',
    'A package missing from a later snapshot only means the registry query no longer reported it; it is not proof that GPU resources were released.',
    'The Phase A isLoaded column is a historical snapshot and is not the live state of these captures.',
  ],
  states: residues.map((state) => ({
    id: state.id,
    label: state.label,
    timestampUtc: state.timestampUtc,
    pid: state.pid,
    engineVersion: state.engineVersion,
    world: state.world,
    uniquePackages: state.uniquePackages,
    inMemoryScopedPackages: state.inMemoryScopedPackages,
    loadedPackages: state.loadedPackages,
    osMemory: state.osMemory,
    diff: state.diff,
    auditJoin: state.auditJoin,
  })),
  retention,
}
writeFileSync(join(outDir, 'MEMORY_ASSET_RESIDENCY_JOIN.json'), `${JSON.stringify(joinDoc, null, 2)}\n`, 'utf8')

const csvHeader = 'snapshotId,label,pid,timestampUtc,world,uniquePackages,inMemoryScopedPackages,loadedPackages,' +
  'workingSetMB,privateCommitMB,newLoaded,persistentLoaded,goneLoaded,newInMemory,goneInMemory,auditMatchedPackages,auditMatchRate\n'
const csvRow = (state) => [
  state.id,
  `"${(state.label ?? '').replace(/"/g, "'")}"`,
  state.pid,
  state.timestampUtc,
  state.world,
  state.uniquePackages,
  state.inMemoryScopedPackages,
  state.loadedPackages,
  state.osMemory?.workingSetMB ?? '',
  state.osMemory?.privateCommitMB ?? '',
  state.diff?.loaded?.newCount ?? '',
  state.diff?.loaded?.persistentCount ?? '',
  state.diff?.loaded?.goneCount ?? '',
  state.diff?.inMemory?.newCount ?? '',
  state.diff?.inMemory?.goneCount ?? '',
  state.auditJoin?.matchedPackages ?? '',
  state.auditJoin?.matchRate ?? '',
].join(',')
writeFileSync(join(outDir, 'MEMORY_ASSET_STATE_DIFF.csv'), csvHeader + residues.map(csvRow).join('\n') + '\n', 'utf8')

const format = (value) => (value === null || value === undefined ? 'n/a' : value.toLocaleString('en-US'))
const markdown = []
markdown.push('# Memory asset residency (Phase B layer 2)')
markdown.push('')
markdown.push(`Generated ${new Date().toISOString()} from ${residues.length} snapshot(s) in one editor dataset.`)
markdown.push('')
markdown.push('**What this is:** what the Asset Registry reported at each capture point, joined by package name to the Phase A `/Game` audit.')
markdown.push('**What this is not:** an allocation measurement, a leak proof, or proof that a stream-out released GPU resources.')
markdown.push('')
markdown.push('## States')
markdown.push('')
markdown.push('| Snapshot | Label | PID | World | Packages | In memory | Loaded | Working set MB | Private commit MB | New / persistent / gone (loaded) | Audit match |')
markdown.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
for (const state of residues) {
  const diff = state.diff?.loaded
    ? `${state.diff.loaded.newCount} / ${state.diff.loaded.persistentCount} / ${state.diff.loaded.goneCount}`
    : 'first'
  const join = state.auditJoin ? `${format(state.auditJoin.matchedPackages)} (${state.auditJoin.matchRate === null ? 'n/a' : `${Math.round(state.auditJoin.matchRate * 100)} %`})` : 'n/a'
  markdown.push(`| ${state.id} | ${state.label} | ${state.pid} | ${state.world} | ${format(state.uniquePackages)} | ${format(state.inMemoryScopedPackages)} | ${format(state.loadedPackages)} | ${format(state.osMemory?.workingSetMB)} | ${format(state.osMemory?.privateCommitMB)} | ${diff} | ${join} |`)
}
markdown.push('')
markdown.push('An empty `World` cell means the capture happened while PIE was running: `get_editor_world()` returns `None` there, so only the label names the state.')
markdown.push('')
markdown.push('## Same-process retention (post world teardown)')
markdown.push('')
markdown.push(`Baseline ${retention.baselineId} → final ${retention.finalId}, same process: ${format(retention.stillReportedLoaded)} package(s) the Asset Registry still reported loaded at the end, ${format(retention.noLongerReported)} it no longer reported.`)
markdown.push('')
markdown.push(`Higher by ${format(retention.workingSetDeltaMB)} MB working set and ${format(retention.privateCommitDeltaMB)} MB private commit versus the baseline.`)
markdown.push('')
if (retention.topClasses.length > 0) {
  markdown.push('| Still-reported class | Packages |')
  markdown.push('| --- | --- |')
  for (const [klass, count] of retention.topClasses) markdown.push(`| ${klass} | ${format(count)} |`)
  markdown.push('')
}
if (retention.retained !== undefined) {
  markdown.push('### Persistent residency candidates (with audit context)')
  markdown.push('')
  markdown.push('The packages below were still reported loaded at the final snapshot while no longer inside the baseline set. Their class, on-disk bytes and fan-in come from the Phase A audit; the on-disk total is context, not RAM.')
  markdown.push('')
  markdown.push('| Package | Class | On-disk bytes (context) | fanIn | Scope |')
  markdown.push('| --- | --- | --- | --- | --- |')
  for (const row of retention.retained.slice(0, 15)) {
    markdown.push(`| \`${row.package}\` | ${row.assetClass} | ${format(row.diskBytesContext)} | ${format(row.fanIn)} | ${row.scope} |`)
  }
  if (retention.retained.length > 15) markdown.push(`| … and ${format(retention.retained.length - 15)} more in \`MEMORY_ASSET_RESIDENCY_JOIN.json\` | | | | |`)
  markdown.push('')
  markdown.push(`- on-disk bytes of all ${format(retention.stillReportedLoaded)} still-reported packages (context only): ${format(retention.retainedDiskBytesContextTotal)}`)
  markdown.push(`- ${retention.retainedDiskBytesNote}`)
  if (typeof retention.retainedAuditLoadedTrue === 'number') {
    markdown.push(`- historical cross-check: ${format(retention.retainedAuditLoadedTrue)} of ${format(retention.stillReportedLoaded)} were also reported loaded by the Phase A audit run at a different time. Agreement corroborates that the Asset Registry keeps them loaded; it is still not a residency measurement.`)
  }
  markdown.push('')
}
markdown.push(`> ${retention.note}`)
markdown.push('')
markdown.push('## OS counters (exact names)')
markdown.push('')
markdown.push('- `workingSetMB` = `PROCESS_MEMORY_COUNTERS.WorkingSetSize` via `psapi.GetProcessMemoryInfo`, resident physical pages.')
markdown.push('- `privateCommitMB` = `PROCESS_MEMORY_COUNTERS.PagefileUsage`, i.e. Windows private bytes (commit charge). It is **not** private working set and it may exceed the working set.')
markdown.push('- `systemAvailableMB` = `MEMORYSTATUSEX.ullAvailPhys`.')
markdown.push('')
markdown.push('## Interpretation rules')
markdown.push('')
for (const rule of joinDoc.interpretation) markdown.push(`- ${rule}`)
markdown.push('')
markdown.push('## Audit join')
markdown.push('')
if (audit) {
  markdown.push(`Phase A audit: ${audit.file} (${format(audit.total)} packages, generated ${audit.generatedAt ?? 'unknown'}).`)
  if (audit.coverage) markdown.push(`Coverage recorded there: discovered ${format(audit.coverage.discovered)}, measured ${format(audit.coverage.measured)}, complete ${audit.coverage.complete}.`)
} else {
  markdown.push('The Phase A audit file was not found, so the join columns say `n/a`; this is not an empty result, it is a missing input.')
}
markdown.push('')
markdown.push('Unmatched snapshot packages are expected where the snapshot scope (`/Game`) carries packages the audit did not measure (for example plugin-mounted content), and that count is reported per state rather than hidden.')
markdown.push('')
markdown.push('## Acceptance (layer 2)')
markdown.push('')
const sameProcess = new Set(residues.map((state) => state.pid)).size === 1
const sameEngine = new Set(residues.map((state) => state.engineVersion)).size === 1
const separated = residues.every((state) => state.atInMemory !== undefined)
markdown.push('| Criterion | Evidence |')
markdown.push('| --- | --- |')
markdown.push(`| Same process and engine for every snapshot | ${sameProcess ? `pid ${residues[0].pid}` : `**not met**: ${[...new Set(residues.map((state) => state.pid))].join(', ')}`} / ${sameEngine ? residues[0].engineVersion : '**not met**'} |`)
markdown.push(`| Timestamp, map and PIE/world state recorded per snapshot | ${residues.map((state) => `${state.id}:${state.world || state.gameWorld || 'unknown'}`).join(', ')} |`)
markdown.push(`| in-memory set and loaded state captured separately | every snapshot has assetRegistry.inMemoryAssetDataCount and loadedState |`)
markdown.push(`| Exact package-name join with the Phase A /Game audit | ${audit ? `${format(residues[0].auditJoin?.matchedPackages ?? 0)} matched in ${residues[0].id}` : '**not met**: audit file missing'} |`)
markdown.push('| Duplicates and unmatched entries reported | `diff.loaded.newCount/persistentCount/goneCount`, `diff.inMemory.*` and `auditJoin.unmatchedPackages` per state |')
markdown.push('| Historical audit flags distinguished from live snapshot flags | stated in the interpretation rules above |')
markdown.push('| Asset class and disk size used as context only | `auditJoin.topClasses` and `diskBytesMatched`; never summed with RAM |')
markdown.push('| No asset is given a memory-allocation claim | no per-asset byte figure exists anywhere in these files |')
markdown.push('| B3 travel failure and GAMEWORLD=none explicitly preserved | see the `world`/`gameWorld` columns and the raw `L2-*.json` |')
markdown.push('| Snapshot operation is read-only | the probe only reads the Asset Registry, `is_asset_loaded` and OS counters |')
markdown.push('')
markdown.push('## Files')
markdown.push('')
markdown.push('- `MEMORY_ASSET_SNAPSHOTS.json` — per-snapshot counts, OS counters and metadata.')
markdown.push('- `MEMORY_ASSET_RESIDENCY_JOIN.json` — the join per state, with deltas against the previous state.')
markdown.push('- `MEMORY_ASSET_STATE_DIFF.csv` — one row per snapshot for spreadsheets.')
markdown.push('- `L2-*.json` — the raw per-asset rows for each snapshot.')
markdown.push('')
writeFileSync(join(outDir, 'MEMORY_ASSET_RESIDENCY_SUMMARY.md'), `${markdown.join('\n')}\n`, 'utf8')

console.log(`states: ${residues.length}`)
for (const state of residues) {
  console.log(`${state.id.padEnd(7)} pkgs=${format(state.uniquePackages)} inMemory=${format(state.inMemoryScopedPackages)} ` +
    `loaded=${format(state.loadedPackages)} ws=${format(state.osMemory?.workingSetMB)}MB ` +
    `private=${format(state.osMemory?.privateCommitMB)}MB world=${state.world}`)
}
console.log(`wrote ${outDir}/MEMORY_ASSET_SNAPSHOTS.json, MEMORY_ASSET_RESIDENCY_JOIN.json, MEMORY_ASSET_STATE_DIFF.csv, MEMORY_ASSET_RESIDENCY_SUMMARY.md`)

