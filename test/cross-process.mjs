/**
 * Two host processes must not write one note at the same time.
 *
 * The in-process queue is invisible to a second DSH process. This test starts
 * real child processes: one holds the note, the parent must wait; two children
 * run a read-modify-write under the lock and both lines must survive.
 *
 * The test is deliberately about the slow path (a held lock), so it uses short
 * holds and generous margins; it should stay well under two seconds.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { readFileSync, writeFileSync, utimesSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as locks from '../lib/note-lock.js'

const dir = await mkdtemp(join(tmpdir(), 'upapi-xproc-'))
const child = join(dir, 'child.mjs')
const lockUrl = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'note-lock.js')).href

writeFileSync(child, `import { withNoteLock } from ${JSON.stringify(lockUrl)}
import { appendFileSync, readFileSync } from 'node:fs'

const [target, line, hold] = process.argv.slice(2)
await withNoteLock(target, async () => {
  process.stdout.write('locked\\n')
  const before = readFileSync(target, 'utf8')
  await new Promise((resolve) => setTimeout(resolve, Number(hold)))
  appendFileSync(target, (before === '' || before.endsWith('\\n') ? '' : '\\n') + line + '\\n')
})
`, 'utf8')

function start(note, line, hold) {
  const proc = spawn(process.execPath, [child, note, line, String(hold)], { stdio: ['ignore', 'pipe', 'inherit'] })
  let output = ''
  const locked = new Promise((resolve) => {
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes('locked')) resolve()
    })
  })
  const done = new Promise((resolve, reject) => {
    proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}`))))
  })
  return { proc, locked, done }
}

// 1. A stale lock file is taken over instead of blocking forever.
if (typeof locks.lockFilePath === 'function') {
  const stale = join(dir, 'stale.md')
  const file = locks.lockFilePath(`note:${stale}`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ pid: 999999, at: 0 }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(file, old, old)
  const startedAt = Date.now()
  await locks.withNoteLock(stale, async () => {})
  assert.ok(Date.now() - startedAt < 2_000, 'a stale lock file is removed and the note is acquired')
  assert.equal(existsSync(file), false, 'the stale lock file is gone after the work')
  console.log('  cross-process: a stale lock file is taken over: OK')
} else {
  console.log('  cross-process: stale takeover skipped (no file lock in this build)')
}

// 2. The parent waits while a child holds the note.
{
  const note = join(dir, 'held.md')
  writeFileSync(note, '')
  const startedAt = Date.now()
  const childRun = start(note, 'child-line', 700)
  await childRun.locked
  await locks.withNoteLock(note, async () => {})
  const waited = Date.now() - startedAt
  await childRun.done
  assert.ok(waited >= 400, `the parent waited for the child (waited ${waited} ms)`)
  assert.ok(waited < 5_000, `the wait ended with the child's release (waited ${waited} ms)`)
  console.log(`  cross-process: the second process waits for the holder: OK (${waited} ms)`)
}

// 3. Two children read-modify-write the same note; no line is lost.
{
  const note = join(dir, 'shared.md')
  writeFileSync(note, '')
  const a = start(note, 'alpha', 300)
  const b = start(note, 'beta', 300)
  await Promise.all([a.locked, b.locked])
  await Promise.all([a.done, b.done])
  const lines = readFileSync(note, 'utf8').trim().split('\n').sort()
  assert.deepEqual(lines, ['alpha', 'beta'], 'both children wrote exactly once')
  console.log('  cross-process: two writers keep both lines: OK')
}

// 4. The lock file sits beside the note and is removed with the work.
{
  const note = join(dir, 'placed.md')
  writeFileSync(note, '')
  const lockDir = join(dir, '.upapi-locks')
  let during = []
  await locks.withNoteLock(note, async () => {
    during = readdirSync(lockDir)
  })
  assert.ok(during.some((name) => name.endsWith('.lock')), 'the lock file is created beside the note')
  assert.deepEqual(readdirSync(lockDir).filter((name) => name.endsWith('.lock')), [], 'the lock file is removed after the work')
  console.log('  cross-process: the lock file lives beside the note: OK')
}

// 5. Abandoned lock files are swept; a fresh one is left alone.
{
  const note = join(dir, 'sweep.md')
  writeFileSync(note, '')
  const lockDir = join(dir, '.upapi-locks')
  mkdirSync(lockDir, { recursive: true })
  const old = new Date(Date.now() - 2 * 60 * 60_000)
  for (const name of ['old-a.lock', 'old-b.lock']) {
    writeFileSync(join(lockDir, name), '{}')
    utimesSync(join(lockDir, name), old, old)
  }
  writeFileSync(join(lockDir, 'fresh.lock'), '{}')
  await locks.withNoteLock(note, async () => {})
  const left = readdirSync(lockDir)
  assert.equal(left.includes('old-a.lock') || left.includes('old-b.lock'), false, 'hour-old lock files are swept')
  assert.equal(left.includes('fresh.lock'), true, 'a fresh lock file is not touched')
  console.log('  cross-process: abandoned lock files are swept: OK')
}

console.log('CROSS PROCESS OK')
