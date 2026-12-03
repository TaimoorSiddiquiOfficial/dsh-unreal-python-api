/**
 * The published package must install and import like a consumer's Host does.
 *
 * CI runs the suites from the repo, where devDependencies happen to satisfy
 * the two Host imports. A tarball has only what `files` lists, and only the
 * dependencies the manifest declares, so this script packs the real tarball,
 * installs it in a throwaway consumer, and imports it there. A repo-only test
 * cannot see a missing `files` entry or an undeclared Host package.
 *
 * Needs npm and network (the declared peer dependencies come from the
 * registry). It is not part of `npm test`.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const run = (args, options) => execFileSync(npm, args, { encoding: 'utf8', shell: process.platform === 'win32', ...options })

const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
// A consumer under the user's home can resolve packages from an ancestor
// node_modules (this machine has global @deepseek-ai links in the home folder),
// which would hide the very defect this script looks for. Build the scratch
// directory on a path where the Host packages do not resolve already; probe it
// before trusting it.
function hostResolves(directory) {
  const probe = "import('@deepseek-ai/schemastery').then(() => { console.log('RESOLVES') }, () => { console.log('CLEAN') })"
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: directory,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return output.includes('RESOLVES')
}

async function scratchDirectory() {
  const candidates = [path.parse(root).root, tmpdir()]
  for (const base of candidates) {
    try {
      const directory = await mkdtemp(path.join(base, 'upapi-packed-'))
      if (!hostResolves(directory)) return directory
      await rm(directory, { recursive: true, force: true })
    } catch {
      continue
    }
  }
  throw new Error('no scratch directory resolves without an ancestor @deepseek-ai; the packed check would be meaningless')
}

const scratch = await scratchDirectory()
try {
  // 1. Pack exactly what would be published.
  const packed = JSON.parse(run(['pack', '--json', '--pack-destination', scratch], { cwd: root }))
  const entry = packed[0]
  assert.ok(entry?.filename, 'npm pack produced a tarball')
  assert.equal(entry.version, manifest.version, 'the tarball carries the manifest version')
  const files = entry.files.map((file) => file.path)
  for (const required of ['index.js', 'client.js', 'lib/mcp-hub.js', 'cordis.patch.yml', 'README.md', 'CHANGELOG.md', 'docs/DETAIL.md', 'Scripts/allowlist-drift.mjs']) {
    assert.ok(files.includes(required), `the tarball contains ${required}`)
  }
  assert.equal(files.some((file) => file.startsWith('test/')), false, 'tests stay out of the tarball')

  // 2. Install it in a consumer that has no repo node_modules.
  const consumer = path.join(scratch, 'consumer')
  await mkdir(consumer)
  await writeFile(path.join(consumer, 'package.json'), JSON.stringify({ name: 'packed-consumer', private: true, type: 'module' }, null, 2))
  const tarball = path.join(scratch, entry.filename)
  run(['install', tarball, '--no-audit', '--no-fund'], { cwd: consumer })

  const installed = JSON.parse(await readFile(path.join(consumer, 'node_modules', 'dsh-unreal-python-api', 'package.json'), 'utf8'))
  assert.equal(installed.version, manifest.version, 'the consumer resolves the published version')

  // 4. Import the entry point exactly the way the Host does.
  const probe = `import('dsh-unreal-python-api').then((m) => { if (typeof m.apply !== 'function') throw new Error('apply missing'); if (typeof m.Config !== 'function') throw new Error('Config missing'); const c = m.Config({}); if (!c || typeof c !== 'object' || Object.keys(c).length < 20) throw new Error('config schema missing'); console.log('PACKED IMPORT OK') })`
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: consumer, encoding: 'utf8' })
  assert.match(output, /PACKED IMPORT OK/)

  // 3. The Host packages must be declared peers, not left to the repo.
  for (const peer of ['@deepseek-ai/dsh-tools', '@deepseek-ai/schemastery']) {
    assert.ok(installed.peerDependencies?.[peer], `${peer} is declared as a peer dependency`)
    const present = await access(path.join(consumer, 'node_modules', peer)).then(() => true, () => false)
    assert.ok(present, `${peer} is installed for the consumer`)
  }

  console.log(`packed: ${entry.filename} (${files.length} file(s)) installs and imports outside the repo: OK`)
} finally {
  await rm(scratch, { recursive: true, force: true })
}
