/**
 * A queue scheduler that survives a restart.
 *
 * The old retry timer only existed for a root that a sync had just touched, and
 * it read its interval once. This scheduler is armed by watching a root: the
 * first watch retries what is already due, and every later tick re-reads the
 * interval from the live settings before it re-arms. It still lives inside the
 * plugin process — a stopped process retries when the next knowledge call
 * watches the root again.
 */

/**
 * @param {object} options
 * @param {() => number} options.intervalMs Live interval; re-read on every arm.
 * @param {(entry: {root: string, note: string}) => Promise<unknown>} options.run
 * @param {(root: string, now: number) => Promise<string[]>} options.scan
 * @param {(message: string) => void} [options.logger]
 * @param {(handler: () => void, ms: number) => any} [options.setTimer]
 * @param {(handle: any) => void} [options.clearTimer]
 * @param {() => number} [options.now]
 */
/** The options one queued retry hands to syncNote. The caller must pass the
 * scoped vault path: the scheduler has no workspace context of its own, and
 * without it a retry writes DSH/Unreal/<note>.md instead of the workspace's
 * folder inside the vault. */
export function queuedSyncOptions(settings, { root, note, vaultPath = '', fetchImpl }) {
  return {
    // `syncNote` reads the vault settings from `options.config`, not from the
    // top level. Spreading the settings up here made a retry run with the
    // defaults (mirror 'off') and bail with `mirror-not-readwrite`, so the
    // scheduler could never drain. The settings must ride under `config`.
    config: settings,
    root,
    noteName: String(note).replace(/\.md$/, ''),
    ...(vaultPath === '' ? {} : { vaultPath }),
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  }
}

export function createQueueScheduler({
  intervalMs,
  run,
  scan,
  logger = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = Date.now,
}) {
  const roots = new Set()
  let handle = null
  let stopped = false
  let busy = false

  function arm() {
    if (stopped || handle !== null || roots.size === 0) return
    const milliseconds = Math.max(1_000, Number(intervalMs()) || 0)
    handle = setTimer(async () => {
      handle = null
      try {
        await tick()
      } finally {
        arm()
      }
    }, milliseconds)
    handle?.unref?.()
  }

  async function tick() {
    if (stopped || busy) return { notes: 0 }
    busy = true
    let notes = 0
    try {
      for (const root of roots) {
        let due = []
        try {
          due = await scan(root, now())
        } catch (error) {
          logger(`queue scan failed for ${root}: ${error?.message ?? error}`)
          continue
        }
        for (const note of due) {
          notes += 1
          try {
            await run({ root, note })
          } catch (error) {
            logger(`queue retry failed for ${note}: ${error?.message ?? error}`)
          }
        }
      }
    } finally {
      busy = false
    }
    return { notes }
  }

  return {
    /** Watch a root: retry what is due now, then keep an interval armed. */
    async watch(root) {
      if (stopped) return { notes: 0 }
      roots.add(root)
      const result = await tick()
      arm()
      return result
    },
    unwatch(root) {
      roots.delete(root)
    },
    tick,
    stop() {
      stopped = true
      if (handle !== null) clearTimer(handle)
      handle = null
      roots.clear()
    },
    status() {
      return { roots: [...roots], armed: handle !== null, stopped, intervalMs: Math.max(1_000, Number(intervalMs()) || 0) }
    },
  }
}
