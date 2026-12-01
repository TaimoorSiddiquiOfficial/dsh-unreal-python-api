#!/usr/bin/env node
// Traced version of the layer-2 sequence: same stop_pie flow as run-sequence.mjs,
// but every state is marked with a `Trace.Bookmark` so Unreal Insights can run the
// Growth / Memory Leaks / Decline queries between them.
//
// The editor must have been started with `-trace=default,memory,metadata,assetmetadata,module`,
// because an allocation trace cannot be attached to a process that already started.
//
// Usage: node run-traced-sequence.mjs [--url URL] [--out DIR] [--snapshot-scope /Game]

import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { callTool, outputText, takeSnapshot, DEFAULT_MONOLITH_URL } from './snapshot-lib.mjs'

const args = process.argv.slice(2)
const readArg = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : args[index + 1]
}

const url = readArg('--url', DEFAULT_MONOLITH_URL)
const outDir = resolve(readArg('--out', 'Saved/Verification/phase-b/layer2-trace'))
const scope = readArg('--snapshot-scope', '/Game')
const started = Date.now()
const log = []
const steps = []

mkdirSync(outDir, { recursive: true })

const note = (line) => {
  const elapsed = ((Date.now() - started) / 1000).toFixed(1)
  console.log(`${elapsed}s  ${line}`)
  steps.push({ elapsedSeconds: Number(elapsed), line })
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** Run one editor console command and return its reply text. */
async function consoleCommand(command) {
  const text = await callTool(url, 'editor_query', { action: 'run_console_command', params: { command } }, { timeoutMs: 60_000 })
  return outputText(text)
}

/** Mark one capture point in the trace. */
async function bookmark(name) {
  const reply = await consoleCommand(`Trace.Bookmark ${name}`)
  const at = new Date().toISOString()
  console.log(`bookmark ${name} at ${at}  reply=${reply.slice(0, 160)}`)
  log.push({ kind: 'bookmark', name, at, reply })
}

/** Read the editor world and the PIE world names without changing anything. */
async function worlds() {
  const script = [
    'import json, unreal',
    'from collections import OrderedDict',
    'def world_name():',
    '    w = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_editor_world()',
    '    return w.get_name() if w is not None else "none"',
    'def game_name():',
    '    try:',
    '        g = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_game_world()',
    '        return g.get_name() if g is not None else "none"',
    '    except Exception as error:',
    '        return "error: " + str(error)',
    'print("UPAPI_WORLDS " + json.dumps({"editorWorld": world_name(), "gameWorld": game_name()}))',
  ].join('\n')
  const text = await callTool(url, 'editor_query', {
    action: 'run_python',
    params: { command: script, mode: 'execute_file', unattended: true },
  })
  const reply = outputText(text)
  const line = reply.split('\n').find((row) => row.startsWith('UPAPI_WORLDS '))
  if (line === undefined) return { editorWorld: '?', gameWorld: '?' }
  return JSON.parse(line.slice('UPAPI_WORLDS '.length))
}

/** Snapshot + bookmark for one named state. */
async function capture(id, label) {
  await bookmark(id)
  const summary = await takeSnapshot({ url, id, label, scope, out: join(outDir, `${id}.json`) })
  log.push({ kind: 'snapshot', id, summary })
  note(`${id}  world=${summary.world} game=${summary.gameWorld} loaded=${summary.loadedPackages} ws=${summary.workingSetMB}MB`)
  return summary
}

async function waitForGameWorld(wanted, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await worlds()
    if (wanted === 'gone' ? state.gameWorld === 'none' : state.gameWorld !== 'none') return state
    await sleep(3000)
  }
  return worlds()
}

// ------------------------------------------------------------------ sequence

const initial = await worlds()
note(`editor ready: editorWorld=${initial.editorWorld} gameWorld=${initial.gameWorld}`)

await capture('L2_B0_FLOOR', 'traced floor before PIE')

const pieText = await callTool(url, 'editor_query', {
  action: 'start_pie',
  params: { in_viewport: true, on_compile_errors: 'suppress' },
})
log.push({ kind: 'start_pie', reply: outputText(pieText) })
const running = await waitForGameWorld('running', 180_000)
note(`PIE running: gameWorld=${running.gameWorld}`)
await sleep(15_000)

await capture('L2_B1_PIE_START', 'traced PIE world stable')

// Fire the teardown without awaiting it: the interesting moment is while it runs.
const teardown = callTool(url, 'editor_query', { action: 'stop_pie', params: {} }, { timeoutMs: 600_000 }).catch((error) => ({ error: String(error) }))
const gone = await waitForGameWorld('gone', 180_000)
note(`game world gone: gameWorld=${gone.gameWorld}`)

await capture('L2_B3A_WORLD_GONE', 'traced immediately after the game world is gone')

await sleep(60_000)
await capture('L2_B3B_PLUS_60S', 'traced 60 s after the game world is gone')

await sleep(240_000)
await capture('L2_B3C_PLUS_300S', 'traced 300 s after the game world is gone')

const teardownReply = await teardown
log.push({ kind: 'stop_pie', reply: typeof teardownReply === 'string' ? teardownReply : JSON.stringify(teardownReply) })
await sleep(10_000)

await capture('L2_B4_STOP_PIE', 'traced after stop_pie completed')

const stopReply = await consoleCommand('Trace.Stop')
log.push({ kind: 'trace_stop', reply: stopReply })
note(`trace stopped: ${stopReply.slice(0, 200)}`)

const file = join(outDir, 'traced-sequence.json')
writeFileSync(file, `${JSON.stringify({ startedAt: new Date(started).toISOString(), url, scope, log, steps }, null, 2)}\n`)
note(`wrote ${file}`)


