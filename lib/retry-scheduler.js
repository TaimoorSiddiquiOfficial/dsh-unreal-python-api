/**
 * Retry pending blocks on a timer, scoped to one workspace root. Started lazily
 * by a sync that leaves work behind; it stops itself once the queue is empty.
 */

import { dueNotes } from './knowledge-health.js'

const timers = new Map()

/**
 * Ensure a retry timer exists for `root`.
 * `sandbox` = { intervalMs, syncNote, config, logger, scan, interval, clear }.
 */
export function ensureRetryTimer(root, sandbox) {
  if (!(sandbox.intervalMs > 0)) return null
  if (timers.has(root)) return timers.get(root)
  const set = sandbox.setInterval ?? setInterval
  const clear = sandbox.clearInterval ?? clearInterval
  const scan = sandbox.scan ?? dueNotes
  let running = false
  const handle = set(async () => {
    if (running) return
    running = true
    try {
      const notes = await scan(root, Date.now())
      if (notes.length === 0) {
        clear(handle)
        timers.delete(root)
        return
      }
      for (const note of notes) {
        try {
          await sandbox.syncNote({ ...sandbox.config, root, noteName: note.replace(/\.md$/, '') })
        } catch (error) {
          sandbox.logger?.(`knowledge retry failed for ${note}: ${error?.message ?? error}`)
        }
      }
    } finally {
      running = false
    }
  }, sandbox.intervalMs)
  handle?.unref?.()
  timers.set(root, handle)
  return handle
}

/** Stop and forget every retry timer (used by tests and plugin teardown). */
export function stopRetryTimers() {
  for (const [root, handle] of timers) clearInterval(handle)
  timers.clear()
}
