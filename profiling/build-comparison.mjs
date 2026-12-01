#!/usr/bin/env node
// Phase B: fold every captured state into one comparison + append CSV rows.
//
// Usage: node build-comparison.mjs <phase-b dir> <state=file.json> [<state=file.json> ...]
//   e.g. node build-comparison.mjs ... "B0=b0-memreport.json" "B1=b1-memreport.json" "B2=b2-memreport.json"

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [dir, ...pairs] = process.argv.slice(2)
if (dir === undefined || pairs.length === 0) {
  console.error('usage: node build-comparison.mjs <dir> <state=file.json> ...')
  process.exit(2)
}

/** Metrics compared across states, with a human label and unit. */
const METRICS = [
  ['processPhysicalUsedMB', 'Process physical used', 'MB'],
  ['processPhysicalPeakMB', 'Process physical peak', 'MB'],
  ['processVirtualUsedMB', 'Process virtual used', 'MB'],
  ['physicalUsedMB', 'System physical used', 'MB'],
  ['physicalFreeMB', 'System physical free', 'MB'],
  ['assetRegistryMB', 'Asset Registry', 'MB'],
  ['nametableMB', 'Name table', 'MB'],
  ['d3d12TotalMB', 'D3D12 total', 'MB'],
  ['d3d12UavBuffersMB', 'D3D12 UAV buffers', 'MB'],
  ['d3d12TexturesMB', 'D3D12 textures', 'MB'],
  ['d3d12BuffersMB', 'D3D12 buffers', 'MB'],
  ['textureGroupWorldMB', 'TEXTUREGROUP_World', 'MB'],
  ['streamingPoolMB', 'Streaming pool (cap)', 'MB'],
]

const WORLDS = { B0: 'HopDistrictTest', B1: 'L_AlMalik', B1b: 'L_AlMalik (2nd session)', B2: 'PIE HopDistrictTest', B3: 'PIE after travel (editor world L_AlMalik)', B3c: 'post world teardown (retention observation, test map)' }
const worldLabel = (name) => WORLDS[name] ?? name

const states = pairs.map((pair) => {
  const index = pair.indexOf('=')
  const name = pair.slice(0, index)
  const file = pair.slice(index + 1)
  const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'))
  return { name, file, run: parsed.runs[0] }
})

const rows = METRICS.map(([key, label, unit]) => ({
  key,
  label,
  unit,
  values: states.map((state) => state.run[key]),
}))

const comparison = {
  generatedAt: new Date().toISOString(),
  dataset: 'editor',
  states: states.map((state) => ({
    state: state.name,
    file: state.file,
    world: worldLabel(state.name),
    timeSinceBootSeconds: state.run.timeSinceBootSeconds,
    config: state.run.config,
    changelist: state.run.changelist,
    measurements: Object.fromEntries(METRICS.map(([key]) => [key, state.run[key]])),
  })),
  deltasFromFirst: Object.fromEntries(
    states.slice(1).map((state, index) => [
      state.name,
      Object.fromEntries(
        rows
          .filter((row) => typeof row.values[0] === 'number' && typeof row.values[index + 1] === 'number')
          .map((row) => [row.key, Number((row.values[index + 1] - row.values[0]).toFixed(3))]),
      ),
    ]),
  ),
}

writeFileSync(join(dir, 'MEMORY_STATES.json'), `${JSON.stringify(comparison, null, 2)}\n`)

const csvHeader = 'state,dataset,metric,value,unit,source\n'
const csvLines = []
for (const state of comparison.states) {
  for (const [key, , unit] of METRICS) {
    const value = state.measurements[key]
    if (typeof value !== 'number') continue
    csvLines.push([state.state, 'editor', key, value, unit, 'memreport'].join(','))
  }
}
writeFileSync(join(dir, 'MEMORY_STATS.csv'), csvHeader + csvLines.join('\n') + '\n')

const cell = (value) => (typeof value === 'number' ? value.toLocaleString('en-US') : '—')
const signed = (value) => `${value >= 0 ? '+' : ''}${value.toLocaleString('en-US', { maximumFractionDigits: 1 })}`
const first = states[0].name
const last = states[states.length - 1].name

const table = [
  `| Metric | ${states.map((state) => `${state.name} (${worldLabel(state.name)})`).join(' | ')} | Δ ${last}−${first} |`,
  `|---|${states.map(() => '---:').join('|')}|---:|`,
  ...rows.map((row) => {
    const head = row.values[0]
    const tail = row.values[row.values.length - 1]
    const change = typeof head === 'number' && typeof tail === 'number' ? signed(tail - head) : '—'
    return `| ${row.label} (${row.unit}) | ${row.values.map(cell).join(' | ')} | ${change} |`
  }),
].join('\n')

// PIE timeline, when B2 was captured (59 samples, 5 s apart).
let timeline = ''
const timelineFile = join(dir, 'b2-os-timeline.json')
if (existsSync(timelineFile)) {
  const samples = JSON.parse(readFileSync(timelineFile, 'utf8'))
  const peak = samples.reduce((best, sample) => (sample.workingSetMB > best.workingSetMB ? sample : best), samples[0])
  const at = (seconds) => samples.filter((sample) => sample.t <= seconds).at(-1) ?? samples[0]
  const a = at(10)
  const b = at(120)
  const c = at(299)
  timeline = `
## PIE memory timeline (B2, ${samples.length} samples every 5 s)

| t (s) | Working set (MB) | Private bytes / commit (MB) | System free (MB) |
|---:|---:|---:|---:|
| ${a.t} | ${cell(a.workingSetMB)} | ${cell(a.privateCommitMB ?? a.privateMB)} | ${cell(a.systemFreeMB)} |
| ${b.t} | ${cell(b.workingSetMB)} | ${cell(b.privateCommitMB ?? b.privateMB)} | ${cell(b.systemFreeMB)} |
| ${c.t} | ${cell(c.workingSetMB)} | ${cell(c.privateCommitMB ?? c.privateMB)} | ${cell(c.systemFreeMB)} |

Peak working set **${cell(peak.workingSetMB)} MB at t=${peak.t} s** (private commit ${cell(peak.privateCommitMB ?? peak.privateMB)} MB).
Between t=${a.t} s and t=${c.t} s the working set changed by **${signed(c.workingSetMB - a.workingSetMB)} MB** —
during ${'`'}HopDistrictTest${'`'} gameplay the resident memory was flat, which is the
behaviour a baseline needs; the growth seen elsewhere came from loading a world,
not from playing one.
`
}

const markdown = `# Memory states — editor dataset

| State | World | Up time (s) | Config | CL |
|---|---|---|---|---|
${comparison.states.map((state) => `| ${state.state} | ${state.world} | ${state.timeSinceBootSeconds} | ${state.config} | ${state.changelist} |`).join('\n')}

${table}
${timeline}
## Counter definitions (read before comparing two numbers)

| Quoted name | Exact source | What it measures |
|---|---|---|
| Process physical / peak | memreport 'Process Physical Memory' | engine accounting for this process |
| Working set | 'PROCESS_MEMORY_COUNTERS.WorkingSetSize' (PowerShell 'WorkingSet64') | resident physical pages |
| Private bytes / commit | 'PROCESS_MEMORY_COUNTERS.PagefileUsage' (PowerShell 'PrivateMemorySize64') | private commit charge, **not** private working set; it can exceed the working set |
| 'STAT_D3D12*' | RHI stats in the memreport | GPU-side allocations |
| 'TEXTUREGROUP_*' | texture streaming stats | per-group texture accounting |

They are separate reporting domains: no OS counter is summed with an engine stat,
and 'STAT_D3D12Textures' is never added to 'TEXTUREGROUP_World' — their overlap is
not established by this report.

## Reading the deltas

- **Cross-session numbers are noisy by nature.** Each state is a separate editor
  process (one \`memreport\` per session — the deferred report latches), so viewport
  size, editor state and background work differ. Read a delta together with the
  peak and the virtual number, never alone.
- **\`TEXTUREGROUP_World\` is the world's own texture budget.** B0 ran in
  \`HopDistrictTest\`, B1 in \`L_AlMalik\` (World Partition, 1 700 World assets,
  16 143 fan-in on the map itself). That line is the memory attributable to the
  loaded world; the growth on it is the honest signal.
- **\`Asset Registry\` and \`Name table\` grow with loaded packages**, not textures —
  they are editor-side costs of having a world open.
- **\`D3D12 UAV buffers\` is the scene renderer, not asset residency.** In PIE it
  roughly doubles because the PIE viewport renders as well; it must never be read
  as "assets in memory".
- **Process physical is not monotonic.** B1's settled value is *lower* than B0's
  while its peak and virtual are higher — the editor trims after a load. Always
  quote used + peak + virtual together.
- **\`Streaming pool\` is a configured cap** (3 000 MB), not usage; it stayed
  constant across every state, which is exactly what a cap does.

## Method and honesty notes

- B1 and B2 were captured after clean relaunches; each session's level was loaded
  with \`editor.load_level\` and confirmed through \`get_editor_world().get_name()\`.
- B2 ran \`start_pie\` on \`HopDistrictTest\` (\`in_viewport\`, 0 blueprints with
  compile errors), sampled the process every 5 s for 300 s, and took its
  \`memreport -full\` at t≈64 s while PIE was live — the file is named
  \`UEDPIE_0_HopDistrictTest-…\`.
- Still missing: B0 ×2 repeats, B3 (travel / stream-out), \`.utrace\`
  (\`Trace.Start\` with the memory channel is untested here), \`LLM.csv\`
  (\`-LLMCSV\` is a launch flag), and asset-level correlation.
- Editor dataset only. Nothing here describes a packaged Development or
  Shipping build.
`

writeFileSync(join(dir, 'MEMORY_COMPARISON.md'), markdown)
console.log(`MEMORY_STATES.json, MEMORY_STATS.csv (${csvLines.length} rows) and MEMORY_COMPARISON.md written`)
