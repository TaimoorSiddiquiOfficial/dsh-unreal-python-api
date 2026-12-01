#!/usr/bin/env node
// Phase B layer 2: measure the resident resource bytes of the packages the Asset
// Registry still reports as loaded, without Unreal Insights.
//
// Read-only: enumerates the live UObjects, groups them by their owning package,
// and asks each one for its resource size. It loads nothing and unloads nothing.
//
// The number it reports is the engine's own resource-size accounting for live
// UObjects. It is NOT GPU memory: texture streaming, RHI allocations, pooled
// buffers and allocator slack are outside it. Treat it as an upper bound on
// reflected asset data, never as "this many bytes came back".
//
// Usage:
//   node resident-bytes.mjs [--retention Docs/MEMORY_TRACED_RETENTION.json]
//                           [--out-dir Saved/Verification/phase-b/layer2]
//                           [--url http://127.0.0.1:9316/mcp]
//   node resident-bytes.mjs --sample --out-dir <dir>     (self-test, no editor)

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { callTool, outputText, DEFAULT_MONOLITH_URL } from './snapshot-lib.mjs'

export const RESULT_PREFIX = 'UPAPI_RESIDENT '
export const SCRIPT_MARKER = '# dsh-unreal-python-api resident bytes probe'

/**
 * The fixed probe. Symbol names and package paths travel as JSON, never as code.
 */
export function buildProbeScript({ packages, includeClasses = true }) {
  const request = JSON.stringify({ packages, includeClasses })
  return [
    SCRIPT_MARKER,
    'import gc',
    'import json',
    'import os',
    'import time',
    'import unreal',
    '',
    `request = json.loads(${JSON.stringify(request)})`,
    'wanted = set(p for p in request["packages"] if p)',
    'started = time.time()',
    '',
    'def world_name(getter):',
    '    try:',
    '        world = getter()',
    '    except Exception:',
    '        return None',
    '    if world is None:',
    '        return None',
    '    try:',
    '        return world.get_name()',
    '    except Exception:',
    '        return None',
    '',
    'def subsystem_worlds():',
    '    try:',
    '        subsystem = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem)',
    '    except Exception:',
    '        return (None, None)',
    '    return (world_name(subsystem.get_editor_world), world_name(subsystem.get_game_world))',
    '',
    'def package_of(obj):',
    '    """Walk the outer chain to the owning package; None when it cannot be read."""',
    '    try:',
    '        outer = obj.get_outer()',
    '    except Exception:',
    '        return None',
    '    seen = 0',
    '    while outer is not None and seen < 64:',
    '        seen += 1',
    '        try:',
    '            name = outer.get_name()',
    '        except Exception:',
    '            return None',
    '        if name.startswith("/") and outer.get_outer() is None:',
    '            return name',
    '        try:',
    '            outer = outer.get_outer()',
    '        except Exception:',
    '            return None',
    '    return None',
    '',
    'def resource_bytes(obj):',
    '    """The engine\'s resource size for one object, or None when unsupported."""',
    '    for argument in (True, False):',
    '        try:',
    '            return int(obj.get_resource_size_ex(argument))',
    '        except Exception:',
    '            continue',
    '    return None',
    '',
    'editor_world, game_world = subsystem_worlds()',
    'result = {',
    '    "pid": os.getpid(),',
    '    "editorWorld": editor_world,',
    '    "gameWorld": game_world,',
    '    "packages": {},',
    '    "scannedObjects": 0,',
    '    "errors": [],',
    '}',
    '',
    'def remember(path, obj, size, kind):',
    '    entry = result["packages"].setdefault(path, {"objects": 0, "bytes": 0, "classes": {}})',
    '    entry["objects"] += 1',
    '    if size is not None:',
    '        entry["bytes"] += size',
    '    if size is None:',
    '        entry["unmeasured"] = entry.get("unmeasured", 0) + 1',
    '    if request["includeClasses"]:',
    '        entry["classes"][kind] = entry["classes"].get(kind, 0) + 1',
    '',
    'for candidate in gc.get_objects():',
    '    if not isinstance(candidate, unreal.Object):',
    '        continue',
    '    result["scannedObjects"] += 1',
    '    if result["scannedObjects"] > 400000:',
    '        result["errors"].append("object scan stopped at 400000 entries")',
    '        break',
    '    path = package_of(candidate)',
    '    if path is None or path not in wanted:',
    '        continue',
    '    try:',
    '        kind = candidate.get_class().get_name()',
    '    except Exception:',
    '        kind = "object"',
    '    remember(path, candidate, resource_bytes(candidate), kind)',
    '',
    'result["missing"] = sorted(wanted.difference(result["packages"].keys()))',
    'result["elapsedMs"] = int((time.time() - started) * 1000)',
    'print("' + RESULT_PREFIX + '" + json.dumps(result))',
  ].join('\n')
}

/** Reads the single result line out of an `editor_query run_python` payload. */
export function parseProbeResult(payload) {
  const output = Array.isArray(payload?.output) ? payload.output : []
  const text = output.map((entry) => entry?.output ?? '').join('\n')
  const line = text.split('\n').find((entry) => entry.startsWith(RESULT_PREFIX))
  if (line === undefined) throw new Error('the resident probe returned no result line')
  return JSON.parse(line.slice(RESULT_PREFIX.length))
}

const fmt = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`)

/** Turns the probe payload plus the retention set into the written records. */
export function summarize(probe, retention) {
  const rows = []
  for (const path of retention) {
    const entry = probe.packages[path] ?? null
    rows.push({
      package: path,
      objects: entry?.objects ?? 0,
      bytes: entry?.bytes ?? null,
      unmeasured: entry?.unmeasured ?? 0,
      loadedObjects: entry !== null,
      topClasses: entry === null
        ? []
        : Object.entries(entry.classes).sort((left, right) => right[1] - left[1]).slice(0, 3),
    })
  }
  rows.sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0))
  const measured = rows.filter((row) => row.bytes !== null)
  return {
    pid: probe.pid,
    editorWorld: probe.editorWorld,
    gameWorld: probe.gameWorld,
    scannedObjects: probe.scannedObjects,
    elapsedMs: probe.elapsedMs,
    requested: retention.size,
    found: rows.filter((row) => row.loadedObjects).length,
    missing: probe.missing?.length ?? 0,
    withBytes: measured.length,
    totalBytes: measured.reduce((sum, row) => sum + row.bytes, 0),
    rows,
  }
}

export function render(summary) {
  const lines = [
    '# Resident resource bytes of the retained packages',
    '',
    `- probe pid: ${summary.pid} (editor world \`${summary.editorWorld ?? 'n/a'}\`, game world \`${summary.gameWorld ?? 'n/a'}\`)`,
    `- objects scanned: ${summary.scannedObjects} in ${summary.elapsedMs} ms`,
    `- retained packages requested: ${summary.requested}; found as live objects: ${summary.found}; missing: ${summary.missing}`,
    `- packages with a measurable size: ${summary.withBytes}`,
    `- sum of their resource sizes: ${fmt(summary.totalBytes)}`,
    '',
    'This is the engine\'s resource-size accounting for live UObjects. It excludes',
    'streaming, RHI/GPU allocations, pool and allocator slack, so it is an upper',
    'bound on reflected asset data — not proof of what a teardown freed.',
    '',
    '## Largest retained packages',
    '',
    '| Package | Objects | Resource size | Top classes |',
    '| --- | --- | --- | --- |',
    ...summary.rows.slice(0, 20).map((row) => `| \`${row.package}\` | ${row.objects} | ${row.bytes === null ? 'unmeasured' : fmt(row.bytes)} | ${row.topClasses.map(([name, count]) => `${name} ×${count}`).join(', ')} |`),
    '',
    'Rows without a size are reported as `unmeasured`, never as zero.',
  ]
  return `${lines.join('\n')}\n`
}

/** Self-test payload: no editor involved. */
export function sampleProbe() {
  return {
    pid: 1,
    editorWorld: 'SampleMap',
    gameWorld: null,
    scannedObjects: 1200,
    elapsedMs: 42,
    packages: {
      '/Game/ProjectContent/A': { objects: 3, bytes: 1048576, classes: { Texture2D: 2, Material: 1 } },
      '/Game/ProjectContent/B': { objects: 1, bytes: null, classes: { StaticMesh: 1 }, unmeasured: 1 },
    },
    missing: ['/Game/ProjectContent/C'],
  }
}

export async function measureResident({ url, retention, packages, outDir }) {
  if (packages.size === 0) throw new Error('the retention list is empty')
  const script = buildProbeScript({ packages: [...packages] })
  const payload = await callTool(url, 'editor_query', {
    action: 'run_python',
    params: { command: script, mode: 'execute_file', unattended: true },
  })
  const probe = parseProbeResult(payload)
  const summary = summarize(probe, retention)
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'RESIDENT_BYTES.json'), `${JSON.stringify({ probe, summary }, null, 2)}\n`)
  writeFileSync(join(outDir, 'RESIDENT_BYTES.md'), render(summary))
  return summary
}

function main(argv) {
  const option = (name, fallback) => {
    const index = argv.indexOf(`--${name}`)
    return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
  }
  const outDir = resolve(option('out-dir', 'Saved/Verification/phase-b/layer2'))

  if (argv.includes('--sample')) {
    const probe = sampleProbe()
    const retention = new Set(['/Game/ProjectContent/A', '/Game/ProjectContent/B', '/Game/ProjectContent/C'])
    const summary = summarize(probe, retention)
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'RESIDENT_BYTES.json'), `${JSON.stringify({ probe, summary }, null, 2)}\n`)
    writeFileSync(join(outDir, 'RESIDENT_BYTES.md'), render(summary))
    console.log(`sample: ${summary.rows.length} rows, found ${summary.found}, with bytes ${summary.withBytes}, total ${fmt(summary.totalBytes)}`)
    console.log(`wrote ${join(outDir, 'RESIDENT_BYTES.json')}`)
    return
  }

  const retentionFile = option('retention', 'Docs/MEMORY_TRACED_RETENTION.json')
  const parsed = JSON.parse(readFileSync(retentionFile, 'utf8'))
  const list = Array.isArray(parsed) ? parsed : parsed.retained ?? []
  const retention = new Set(list.map((entry) => (typeof entry === 'string' ? entry : entry?.package)).filter(Boolean))
  const url = option('url', DEFAULT_MONOLITH_URL)
  measureResident({ url, retention, packages: retention, outDir })
    .then((summary) => {
      console.log(`pid ${summary.pid}: ${summary.found}/${summary.requested} packages live, ${fmt(summary.totalBytes)} across ${summary.withBytes} measured`)
      if (summary.missing > 0) console.log(`${summary.missing} retained package(s) had no live objects`)
      console.log(`wrote ${join(outDir, 'RESIDENT_BYTES.json')} and RESIDENT_BYTES.md`)
    })
    .catch((error) => {
      console.error(`resident probe failed: ${error.message}`)
      process.exit(1)
    })
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
}
