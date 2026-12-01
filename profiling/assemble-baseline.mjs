#!/usr/bin/env node
// Phase B: assemble the normalized baseline from the captured artifacts.
//
// Inputs (all inside Saved/Verification/phase-b):
//   b0-memreport.json   parsed memreport (runs[0])
//   b0-os-samples.json  three OS samples of the editor process
//   environment.json    engine/project/hardware facts recorded at capture time
//
// Outputs:
//   MEMORY_BASELINE.json
//   MEMORY_STATS.csv

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2]
if (dir === undefined) {
  console.error('usage: node assemble-baseline.mjs <phase-b dir>')
  process.exit(2)
}

const read = (name) => JSON.parse(readFileSync(join(dir, name), 'utf8'))
const memreport = read('b0-memreport.json')
const os = read('b0-os-samples.json')
const environment = read('environment.json')
const run = memreport.runs[0]

const osAggregate = {
  samples: os.length,
  workingSetMB: {
    min: Math.min(...os.map((s) => s.workingSetMB)),
    max: Math.max(...os.map((s) => s.workingSetMB)),
    deltaMB: Number((os[os.length - 1].workingSetMB - os[0].workingSetMB).toFixed(1)),
  },
  privateCommitMB: {
    min: Math.min(...os.map((s) => s.privateCommitMB ?? s.privateMB)),
    max: Math.max(...os.map((s) => s.privateCommitMB ?? s.privateMB)),
    deltaMB: Number((os[os.length - 1].privateCommitMB ?? os[os.length - 1].privateMB) - (os[0].privateCommitMB ?? os[0].privateMB)).toFixed(1),
  },
  cpuSecondsDelta: Number((os[os.length - 1].cpuSeconds - os[0].cpuSeconds).toFixed(1)),
  intervalSeconds: 20,
}

const baseline = {
  generatedAt: new Date().toISOString(),
  state: 'B0',
  dataset: 'editor',
  captureTargets: { required: 3, captured: 1 },
  environment,
  capture: {
    world: environment.world,
    memreportFile: 'b0-run1.memreport',
    memreportBytes: 2_850_000,
    memreportLines: 14_190,
    timeSinceBootSeconds: run.timeSinceBootSeconds,
    osSampleCount: os.length,
  },
  measurements: {
    processPhysicalUsedMB: run.processPhysicalUsedMB,
    processPhysicalPeakMB: run.processPhysicalPeakMB,
    processVirtualUsedMB: run.processVirtualUsedMB,
    physicalUsedMB: run.physicalUsedMB,
    physicalFreeMB: run.physicalFreeMB,
    physicalTotalMB: run.physicalTotalMB,
    gpu: {
      d3d12TotalMB: run.d3d12TotalMB,
      d3d12UavBuffersMB: run.d3d12UavBuffersMB,
      d3d12UavTexturesMB: run.d3d12UavTexturesMB,
      d3d12BuffersMB: run.d3d12BuffersMB,
      d3d12TexturesMB: run.d3d12TexturesMB,
      d3d12RenderTargetsMB: run.d3d12RenderTargetsMB,
    },
    assetFacing: {
      assetRegistryMB: run.assetRegistryMB,
      nametableMB: run.nametableMB,
      textureGroupWorldMB: run.textureGroupWorldMB,
      streamingPoolMB: run.streamingPoolMB,
      llmOverheadMB: run.llmOverheadMB,
    },
    osProcess: osAggregate,
  },
  derived: {
    assetRegistryKBPerAsset: Number(((run.assetRegistryMB * 1024) / environment.assetCount).toFixed(2)),
    uavShareOfD3d12Percent: Number(((run.d3d12UavBuffersMB / run.d3d12TotalMB) * 100).toFixed(1)),
  },
  notProven: [
    'only 1 of 3 required runs: MemReportDeferred latches once per editor session',
    'editor dataset only; no packaged Development/Standalone capture',
    'no .utrace: Trace.Start/Trace.Stop with the memory channel is untested here',
    'no LLM.csv: -LLMCSV is a launch flag, not a console command',
    'no asset-level correlation: isLoaded is a registry flag, not an allocation',
  ],
  provenance: {
    memreport: 'memreport -full via Monolith editor_query run_console_command',
    os: 'Get-Process / Win32_OperatingSystem, 3 samples 20 s apart',
    parser: 'Scripts/DeepSeek/phase-b/parse-memreport.mjs',
  },
}

const csvRows = [
  ['state', 'dataset', 'metric', 'value', 'unit', 'source'],
  ['B0', 'editor', 'process_physical_used', run.processPhysicalUsedMB, 'MB', 'memreport'],
  ['B0', 'editor', 'process_physical_peak', run.processPhysicalPeakMB, 'MB', 'memreport'],
  ['B0', 'editor', 'process_virtual_used', run.processVirtualUsedMB, 'MB', 'memreport'],
  ['B0', 'editor', 'system_physical_used', run.physicalUsedMB, 'MB', 'memreport'],
  ['B0', 'editor', 'system_physical_free', run.physicalFreeMB, 'MB', 'memreport'],
  ['B0', 'editor', 'asset_registry', run.assetRegistryMB, 'MB', 'memreport'],
  ['B0', 'editor', 'nametable', run.nametableMB, 'MB', 'memreport'],
  ['B0', 'editor', 'd3d12_total', run.d3d12TotalMB, 'MB', 'memreport'],
  ['B0', 'editor', 'd3d12_uav_buffers', run.d3d12UavBuffersMB, 'MB', 'memreport'],
  ['B0', 'editor', 'd3d12_uav_textures', run.d3d12UavTexturesMB, 'MB', 'memreport'],
  ['B0', 'editor', 'd3d12_buffers', run.d3d12BuffersMB, 'MB', 'memreport'],
  ['B0', 'editor', 'd3d12_textures', run.d3d12TexturesMB, 'MB', 'memreport'],
  ['B0', 'editor', 'd3d12_render_targets', run.d3d12RenderTargetsMB, 'MB', 'memreport'],
  ['B0', 'editor', 'texturegroup_world', run.textureGroupWorldMB, 'MB', 'memreport'],
  ['B0', 'editor', 'streaming_pool_cap', run.streamingPoolMB, 'MB', 'memreport'],
  ['B0', 'editor', 'working_set_min', osAggregate.workingSetMB.min, 'MB', 'os'],
  ['B0', 'editor', 'working_set_max', osAggregate.workingSetMB.max, 'MB', 'os'],
  ['B0', 'editor', 'private_commit_min', osAggregate.privateCommitMB.min, 'MB', 'os'],
  ['B0', 'editor', 'private_commit_max', osAggregate.privateCommitMB.max, 'MB', 'os'],
]

writeFileSync(join(dir, 'MEMORY_BASELINE.json'), `${JSON.stringify(baseline, null, 2)}\n`)
writeFileSync(join(dir, 'MEMORY_STATS.csv'), `${csvRows.map((row) => row.join(',')).join('\n')}\n`)
console.log(`MEMORY_BASELINE.json and MEMORY_STATS.csv written (${csvRows.length - 1} metric rows)`)
