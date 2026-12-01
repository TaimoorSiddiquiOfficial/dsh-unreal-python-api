#!/usr/bin/env node
// Phase B baseline: parse `memreport -full` output into normalized numbers.
//
// Usage:
//   node parse-memreport.mjs <file.memreport> [more.memreport ...] [--json out.json]
//
// The parser only reads fixed, named lines from the report. Anything it cannot
// find is reported as null instead of being guessed, so a missing section in a
// future engine version shows up as null rather than a wrong number.

import { readFileSync, writeFileSync } from 'node:fs'

/** Lines the report always carries, keyed for the JSON output. */
const HEADER = [
  ['changelist', /^Changelist:\s*(\d+)\s*$/m],
  ['config', /^Config:\s*(.+?)\s*$/m],
  ['deviceName', /^Device Name:\s*(.+?)\s*$/m],
  ['deviceProfile', /^Device Profile:\s*(.+?)\s*$/m],
  ['timeSinceBootSeconds', /^Time Since Boot:\s*([\d.]+)\s*Seconds/m],
]

const MEMORY = [
  ['processPhysicalUsedMB', /^Process Physical Memory:\s*([\d.]+)\s*MB used/m],
  ['processPhysicalPeakMB', /^Process Physical Memory:[\d.\s]*MB used,\s*([\d.]+)\s*MB peak/m],
  ['processVirtualUsedMB', /^Process Virtual Memory:\s*([\d.]+)\s*MB used/m],
  ['physicalUsedMB', /^Physical Memory:\s*([\d.]+)\s*MB used/m],
  ['physicalFreeMB', /^Physical Memory:[\d.\s]*MB used,\s*([\d.]+)\s*MB free/m],
  ['physicalTotalMB', /^Physical Memory:[\d.\s]*MB used,[\d.\s]*MB free,\s*([\d.]+)\s*MB total/m],
  ['assetRegistryMB', /^AssetRegistry memory usage =\s*([\d.]+)\s*MB/m],
  ['nametableMB', /^Nametable memory usage =\s*([\d.]+)\s*MB/m],
]

/** Stat rows look like `14373.063MB  -  TOTAL - STAT_D3D12MemoryCurrentTotal - ...`. */
const STATS = [
  ['d3d12TotalMB', 'STAT_D3D12MemoryCurrentTotal'],
  ['d3d12TexturesMB', 'STAT_D3D12Textures'],
  ['d3d12UavBuffersMB', 'STAT_D3D12UAVBuffers'],
  ['d3d12UavTexturesMB', 'STAT_D3D12UAVTextures'],
  ['d3d12RenderTargetsMB', 'STAT_D3D12RenderTargets'],
  ['d3d12BuffersMB', 'STAT_D3D12Buffer'],
  ['textureGroupWorldMB', 'STAT_TEXTUREGROUP_World'],
  ['streamingPoolMB', 'STAT_Streaming03_StreamingPool'],
  ['llmOverheadMB', 'STAT_LLMOverheadTotal'],
  ['uavTextureMemoryMB', 'STAT_UAVTextureMemory'],
]

/** One stat row: `12.345MB  -  Label - STAT_Name - ...` (or KB/B units). */
function statValue(text, statName) {
  const pattern = new RegExp(
    `^\\s*([\\d.]+)\\s*(GB|MB|KB|B)\\s+-\\s+.*-\\s+${statName}\\s+-`,
    'm',
  )
  const match = text.match(pattern)
  if (match === null) return null
  const value = Number(match[1])
  const unit = match[2]
  const scale = unit === 'GB' ? 1024 : unit === 'KB' ? 1 / 1024 : unit === 'B' ? 1 / 1024 / 1024 : 1
  return Number((value * scale).toFixed(3))
}

function number(text, pattern) {
  const match = text.match(pattern)
  return match === null ? null : Number(match[1])
}

/** Parse one report into a flat object. */
export function parseMemreport(file, text) {
  const row = { file }
  for (const [key, pattern] of HEADER) {
    const match = text.match(pattern)
    row[key] = match === null ? null
      : key === 'timeSinceBootSeconds' || key === 'changelist' ? Number(match[1])
        : match[1]
  }
  for (const [key, pattern] of MEMORY) row[key] = number(text, pattern)
  for (const [key, statName] of STATS) row[key] = statValue(text, statName)
  row.statLines = (text.match(/^\s*[\d.]+\s*(GB|MB|KB|B)\s+-/gm) ?? []).length
  return row
}

/** Spread of each numeric field across runs: mean/min/max/relative spread. */
export function aggregate(rows) {
  const keys = Object.keys(rows[0] ?? {}).filter((key) => key !== 'file' && typeof rows[0][key] === 'number')
  const summary = {}
  for (const key of keys) {
    const values = rows.map((row) => row[key]).filter((value) => typeof value === 'number')
    if (values.length === 0) continue
    const sum = values.reduce((total, value) => total + value, 0)
    const mean = sum / values.length
    const min = Math.min(...values)
    const max = Math.max(...values)
    summary[key] = {
      mean: Number(mean.toFixed(3)),
      min,
      max,
      spreadPercent: mean === 0 ? 0 : Number((((max - min) / mean) * 100).toFixed(1)),
    }
  }
  return summary
}

if (process.argv[1] && process.argv[1].endsWith('parse-memreport.mjs')) {
  const args = process.argv.slice(2)
  const jsonIndex = args.indexOf('--json')
  const out = jsonIndex === -1 ? null : args[jsonIndex + 1]
  const files = args.filter((arg, index) => arg !== '--json' && index !== jsonIndex + 1)
  const rows = files.map((file) => parseMemreport(file, readFileSync(file, 'utf8')))
  const report = { generatedAt: new Date().toISOString(), runs: rows, aggregate: aggregate(rows) }
  const text = JSON.stringify(report, null, 2)
  if (out) writeFileSync(out, `${text}\n`)
  else console.log(text)
}
