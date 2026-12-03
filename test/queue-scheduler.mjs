import assert from 'node:assert/strict'

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createQueueScheduler, queuedSyncOptions } from '../lib/queue-scheduler.js'
import { dueNotes } from '../lib/knowledge-health.js'
import { queuePath } from '../lib/blocks.js'

// Fake clock and timers: the scheduler must be testable without waiting minutes.
const timers = []
const setTimer = (fn, ms) => {
  const handle = { fn, ms, cleared: false }
  timers.push(handle)
  return handle
}
const clearTimer = (handle) => {
  handle.cleared = true
}
const fire = async (handle) => {
  timers.splice(timers.indexOf(handle), 1)
  await handle.fn()
}

const scans = new Map()
const runs = []
const logs = []
const scheduler = createQueueScheduler({
  intervalMs: () => 5_000,
  scan: async (root) => scans.get(root) ?? [],
  run: async (entry) => {
    runs.push(entry)
  },
  logger: (line) => logs.push(line),
  setTimer,
  clearTimer,
  now: () => 1_000,
})

// Watching retries what a previous process left queued, then arms one interval.
scans.set('/root-a', ['left-over.md'])
const first = await scheduler.watch('/root-a')
assert.deepEqual(first, { notes: 1 })
assert.deepEqual(runs, [{ root: '/root-a', note: 'left-over.md' }])
assert.equal(timers.length, 1)
assert.equal(timers[0].ms, 5_000)

// The next tick re-reads the live interval instead of reusing the armed value.
const live = { minutes: 9 }
const scheduler2 = createQueueScheduler({
  intervalMs: () => live.minutes * 60_000,
  scan: async () => [],
  run: async () => {},
  setTimer,
  clearTimer,
  now: () => 1_000,
})
await scheduler2.watch('/root-b')
assert.equal(timers.at(-1).ms, 540_000)
const armed = timers.at(-1)
const before = timers.length
live.minutes = 2
await fire(armed)
assert.equal(timers.at(-1).ms, 120_000)
assert.equal(timers.length, before, 'a fired timer re-arms exactly once')

// A failing scan or retry is logged and does not stop the scheduler.
const failing = createQueueScheduler({
  intervalMs: () => 60_000,
  scan: async (root) => {
    if (root === '/bad') throw new Error('scan exploded')
    return ['note.md']
  },
  run: async () => {
    throw new Error('retry exploded')
  },
  logger: (line) => logs.push(line),
  setTimer,
  clearTimer,
})
await failing.watch('/bad')
await failing.watch('/good')
assert.ok(logs.some((line) => line.includes('scan failed for /bad')))
assert.ok(logs.some((line) => line.includes('retry failed for note.md')))
assert.equal(failing.status().roots.length, 2)

// Stopping clears the timer and refuses new roots.
const stopped = createQueueScheduler({
  intervalMs: () => 60_000,
  scan: async () => ['x.md'],
  run: async () => {},
  setTimer,
  clearTimer,
})
await stopped.watch('/z')
const last = timers.at(-1)
stopped.stop()
assert.equal(last.cleared, true)
assert.deepEqual(await stopped.watch('/z'), { notes: 0 })
assert.equal(stopped.status().stopped, true)

scheduler.stop()
scheduler2.stop()
failing.stop()

// Against the real queue scan: a note a previous process left pending is due
// and the scheduler hands exactly that note to the retry callback.
const root = await mkdtemp(path.join(os.tmpdir(), 'upapi-scheduler-'))
try {
  await mkdir(path.join(root, '.mirror-queue'), { recursive: true })
  const notePath = path.join(root, 'left.md')
  await writeFile(notePath, '# left\n')
  const file = queuePath(root, notePath)
  await writeFile(file, JSON.stringify({
    blockId: 'b-left', hash: 'h-left', state: 'pending', attempts: 1,
    nextAttemptAt: 0, note: 'left.md',
  }) + '\n')
  const real = []
  const fromDisk = createQueueScheduler({
    intervalMs: () => 60_000,
    scan: dueNotes,
    run: async (entry) => real.push(entry),
    setTimer,
    clearTimer,
    now: () => Date.now(),
  })
  const result = await fromDisk.watch(root)
  assert.deepEqual(result, { notes: 1 })
  assert.deepEqual(real, [{ root, note: 'left.md' }])
  fromDisk.stop()
} finally {
  await rm(root, { recursive: true, force: true })
}

// A retry has no workspace context of its own: the options must carry the
// scoped vault path, or the write lands in the vault root instead of the
// workspace folder. The regression was found by a live drill, not here.
{
  const withPath = queuedSyncOptions(
    { obsidianMirror: 'readwrite' },
    { root: '/notes', note: 'left.md', vaultPath: 'DSH/Unreal/ws', fetchImpl: undefined },
  )
  assert.equal(withPath.noteName, 'left')
  assert.equal(withPath.vaultPath, 'DSH/Unreal/ws')
  assert.equal('fetchImpl' in withPath, false)
  const withoutPath = queuedSyncOptions({}, { root: '/notes', note: 'right.md' })
  assert.equal('vaultPath' in withoutPath, false)
  assert.equal(withoutPath.noteName, 'right')
}

console.log('QUEUE SCHEDULER OK (immediate retry, live interval, failure isolation, real queue scan, scoped vault path)')
