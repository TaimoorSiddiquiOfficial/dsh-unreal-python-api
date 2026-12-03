/**
 * Notes are replaced through a sibling temp file and a rename, never appended
 * in place. These cases pin the observable contract: the final text is exactly
 * old + separator + new, a failure leaves the old note untouched, and no `.tmp`
 * file survives a completed or failed write.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { appendNote } from '../lib/knowledge.js'
import { appendTextUnlocked } from '../lib/blocks.js'

const root = await mkdtemp(path.join(tmpdir(), 'upapi-atomic-'))
const note = 'atomic'

try {
  const first = await appendNote({ root, name: note, title: 'one', body: 'first fact' })
  assert.equal(first.created, true, 'a fresh note is created')
  let text = await (await import('node:fs/promises')).readFile(path.join(root, `${note}.md`), 'utf8')
  assert.equal(text, first.block, 'the note contains exactly the first block')

  const second = await appendNote({ root, name: note, title: 'two', body: 'second fact' })
  text = await (await import('node:fs/promises')).readFile(path.join(root, `${note}.md`), 'utf8')
  assert.equal(second.created, false, 'the second append reuses the note')
  assert.equal(text, `${first.block}\n${second.block}`, 'the second block follows the first, one blank line between')
  assert.ok(text.includes('first fact') && text.includes('second fact'), 'both facts survive')

  const many = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      appendNote({ root, name: note, title: `bulk-${index}`, body: `bulk fact ${index}` }),
    ),
  )
  text = await (await import('node:fs/promises')).readFile(path.join(root, `${note}.md`), 'utf8')
  for (const item of many) assert.ok(text.includes(item.block), 'every concurrent append survives whole')

  const target = path.join(root, 'plain.md')
  await writeFile(target, 'existing line\n', 'utf8')
  const appended = await appendTextUnlocked(target, 'appended line')
  const plain = await (await import('node:fs/promises')).readFile(target, 'utf8')
  assert.equal(appended.created, false, 'appendTextUnlocked reports the existing note')
  assert.equal(plain, 'existing line\n\nappended line', 'the existing text is preserved and separated')

  const entries = await readdir(root)
  assert.deepEqual(entries.filter((entry) => entry.endsWith('.tmp')), [], 'no temp file survives a write')

  // A failed rename must not leave the temp file behind: the target is a folder.
  const folder = path.join(root, 'folder.md')
  await import('node:fs/promises').then(({ mkdir }) => mkdir(folder))
  let failed = false
  try {
    await appendNote({ root, name: 'folder', title: 'no', body: 'write into a folder' })
  } catch {
    failed = true
  }
  assert.equal(failed, true, 'writing over a folder is refused')
  const afterFailure = await readdir(root)
  assert.deepEqual(afterFailure.filter((entry) => entry.endsWith('.tmp')), [], 'a failed write leaves no temp file')
  console.log('ATOMIC WRITES OK')
} finally {
  await rm(root, { recursive: true, force: true })
}
