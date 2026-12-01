// Phase B layer 2: instrument the failed-travel / teardown sequence with
// contemporaneous asset-residency snapshots, in ONE editor process.
//
// Order (from the review): B0 -> B1 -> (B1b if the travel lands) -> B3 -> B3a ->
// B3b -> B3c -> B4 after PIE stop. Every snapshot is read-only.
//
// Usage: node run-sequence.mjs [--monolith-url URL] [--out-dir DIR] [--map L_AlMalik]
//                              [--travel-to HopDistrictTest] [--pie-wait 20]
//                              [--travel-timeout 180] [--settle-60 60] [--settle-240 240]

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { callTool, outputText, takeSnapshot, DEFAULT_MONOLITH_URL } from './snapshot-lib.mjs'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}

const url = option('monolith-url', DEFAULT_MONOLITH_URL)
const outDir = option('out-dir', 'Saved/Verification/phase-b/layer2')
const map = option('map', 'L_AlMalik')
const travelTo = option('travel-to', 'HopDistrictTest')
const teardown = option('teardown', 'stop')
const pieWait = Number(option('pie-wait', '20'))
const travelTimeout = Number(option('travel-timeout', '180'))
const settle60 = Number(option('settle-60', '60'))
const settle240 = Number(option('settle-240', '240'))

mkdirSync(outDir, { recursive: true })

const sequence = []
let snapshotIndex = 0

/** Sleep for milliseconds. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Run python in the editor and return its printed lines. */
async function python(code) {
  const text = await callTool(url, 'editor_query', { action: 'run_python', params: { command: code, mode: 'execute_file', unattended: true } })
  return outputText(text)
}

/** Read the current editor/game world names. */
async function worldState() {
  const text = await python(`import json, unreal
state = {}
try:
    state["editorWorld"] = str(unreal.EditorLevelLibrary.get_editor_world().get_name())
except Exception as error:
    state["editorWorld"] = "error: " + str(error)
try:
    state["gameWorld"] = str(unreal.GameplayStatics.get_game_world_name()) if hasattr(unreal.GameplayStatics, "get_game_world_name") else ""
except Exception as error:
    state["gameWorld"] = "error: " + str(error)
try:
    worlds = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_game_world()
    state["gameWorld"] = str(worlds.get_name()) if worlds is not None else "none"
except Exception as error:
    state["gameWorld"] = "error: " + str(error)
print("UPAPI_WORLD " + json.dumps(state))`)
  const line = text.split('\n').find((one) => one.includes('UPAPI_WORLD '))
  if (line === undefined) return { editorWorld: '?', gameWorld: '?' }
  return JSON.parse(line.slice(line.indexOf('UPAPI_WORLD ') + 'UPAPI_WORLD '.length))
}

/** Take one snapshot and record it in the sequence log. */
async function snap(id, label) {
  const out = join(outDir, `${id}.json`)
  const started = Date.now()
  let summary
  try {
    summary = await takeSnapshot({ url, id, label, out })
  } catch (error) {
    const message = String(error?.message ?? error)
    sequence.push({ id, label, error: message })
    console.log(`${id.padEnd(6)} ${label} FAILED: ${message.slice(0, 300)}`)
    return null
  }
  const entry = { ...summary, label, ms: Date.now() - started }
  sequence.push(entry)
  console.log(`${id.padEnd(6)} ${label.padEnd(42)} assets=${summary.assets} loaded=${summary.loaded} ` +
    `inMemory=${summary.inMemory} ws=${summary.workingSetMB}MB private=${summary.privateCommitMB}MB ` +
    `world=${summary.world} game=${summary.gameWorld} (${((Date.now() - started) / 1000).toFixed(1)}s)`)
  return entry
}

/** Travel inside PIE with an explicit game world (the one method that works). */
async function travel(target) {
  return python(`import unreal
world = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_game_world()
if world is None:
    print("UPAPI_TRAVEL no game world")
else:
    unreal.GameplayStatics.open_level(world, ${JSON.stringify(target)})
    print("UPAPI_TRAVEL requested " + ${JSON.stringify(target)})`)
}

/** Poll the world state until the predicate holds or the timeout expires. */
async function waitFor(label, predicate, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000
  let state = await worldState()
  while (Date.now() < deadline) {
    if (predicate(state)) return state
    await sleep(5000)
    state = await worldState()
  }
  console.log(`${label}: gave up after ${timeoutSeconds}s with ${JSON.stringify(state)}`)
  return state
}

console.log(`monolith ${url}`)
const statusText = await callTool(url, 'monolith_status', {})
const status = JSON.parse(statusText)
console.log(`editor ${status.engine_version} project ${status.project_name} actions ${status.total_actions}`)

const startWorld = await worldState()
console.log(`start world ${JSON.stringify(startWorld)}`)

// B0: the floor of this process.
await snap('L2-B0', `floor ${startWorld.editorWorld} (editor, no PIE)`)

// B1: PIE running on the same small map.
await callTool(url, 'editor_query', { action: 'start_pie', params: { on_compile_errors: 'suppress' } })
await sleep(pieWait * 1000)
await snap('L2-B1', `PIE start (${travelTo})`)

// Travel to the heavy map inside PIE; B1b only if the world actually appears.
// `--teardown travel` does the heavy-map leg; `--teardown stop` skips it, because a
// PIE travel into L_AlMalik was observed to hang the session in a Blueprint
// runaway loop (PCC_Functions) and kill the editor.
let afterFirstTravel = await worldState()
if (teardown === 'travel') {
  await travel(map)
  afterFirstTravel = await waitFor('waiting for ' + map, (state) => state.gameWorld.includes(map), travelTimeout)
  if (afterFirstTravel.gameWorld.includes(map)) {
    await sleep(30000)
    await snap('L2-B1b', `PIE ${map} loaded and settling`)
  } else {
    console.log(`B1b skipped: the game world never became ${map} (GAMEWORLD=${afterFirstTravel.gameWorld})`)
  }
}

// B3: immediately before the teardown.
await snap('L2-B3', `before teardown (${afterFirstTravel.gameWorld})`)

// B3a: the moment the game world is gone.
let teardownState
if (teardown === 'travel') {
  await travel(travelTo)
  teardownState = await waitFor('waiting for GAMEWORLD=none', (state) =>
    state.gameWorld === 'none' || state.gameWorld.startsWith('error'), travelTimeout)
} else {
  const stopped = await callTool(url, 'editor_query', { action: 'stop_pie', params: {} })
  console.log(`stop_pie ${stopped}`)
  teardownState = await waitFor('waiting for GAMEWORLD=none after stop_pie', (state) =>
    state.gameWorld === 'none' || state.gameWorld.startsWith('error'), 60)
}
await snap('L2-B3a', `GAMEWORLD=${teardownState.gameWorld.slice(0, 40)}`)

// B3b: one minute after the teardown.
await sleep(settle60 * 1000)
await snap('L2-B3b', `${settle60}s after teardown`)

// B3c: four minutes after the teardown, then stop PIE.
await sleep(settle240 * 1000)
await snap('L2-B3c', `${settle60 + settle240}s after teardown`)
const stopped = await callTool(url, 'editor_query', { action: 'stop_pie', params: {} })
console.log(`stop_pie ${stopped}`)

// B4: after the PIE session is closed.
await sleep(20000)
await snap('L2-B4', 'after stop_pie')

const log = {
  capturedAtUtc: new Date().toISOString(),
  monolith: url,
  editor: status,
  map,
  travelTo,
  waits: { pieWait, travelTimeout, settle60, settle240 },
  startWorld,
  sequence,
}
writeFileSync(join(outDir, 'sequence.json'), `${JSON.stringify(log, null, 2)}\n`, 'utf8')
console.log(`sequence written to ${join(outDir, 'sequence.json')}`)
