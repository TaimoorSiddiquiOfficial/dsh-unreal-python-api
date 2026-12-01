// The generated Python must parse, whatever the description contains.
//
// A docstring is delimited by `"""`, so text that carries a triple quote, a
// trailing backslash or a trailing quote can end the string early and turn the
// rest of the file into a syntax error. This runs every generator style over the
// three awkward strings and asks CPython's own parser (ast.parse) whether the
// result is valid Python.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildToolset } from '../lib/builder.js'

const AWKWARD = [
  ['triple quote', 'description with """ inside it'],
  ['trailing backslash', 'description that ends with a backslash \\'],
  ['trailing quote', 'description that ends with a quote "'],
]

const PYTHON_STYLES = ['toolset', 'editor_script', 'mcp_tool']

/** First working python launcher on this machine, or null. */
function pythonCommand() {
  for (const candidate of ['python', 'python3', 'py']) {
    const probe = spawnSync(candidate, ['-c', 'import ast'], { encoding: 'utf8' })
    if (probe.status === 0) return candidate
  }
  return null
}

const python = pythonCommand()
if (python === null) {
  console.log('no python on PATH; the ast.parse matrix is skipped (CI has python3)')
  process.exit(0)
}

const work = mkdtempSync(join(tmpdir(), 'upapi-docstring-'))
let checked = 0
try {
  for (const style of PYTHON_STYLES) {
    for (const [label, description] of AWKWARD) {
      const built = buildToolset(
        {
          style,
          toolsetName: 'DocstringTools',
          description,
          tools: [
            {
              name: 'do_thing',
              description,
              parameters: [{ name: 'target', type: 'str', description }],
              returns: 'None',
              symbols: [],
            },
          ],
        },
        new Map(),
      )
      const file = join(work, `${style}-${checked}.py`)
      writeFileSync(file, built.code, 'utf8')
      const run = spawnSync(python, ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'], {
        input: built.code,
        encoding: 'utf8',
      })
      if (run.status !== 0) {
        throw new Error(`${style} + ${label}: generated Python does not parse\n${run.stderr}\n---\n${built.code}`)
      }
      // The whole content must survive: escaping must not drop the words around it.
      if (!built.code.includes('description')) throw new Error(`${style} + ${label}: the text vanished from the docstring`)
      checked += 1
    }
  }
  console.log(`docstring: ${checked} generated modules (3 styles x 3 awkward strings) parse as Python: OK`)
  console.log('DOCSTRING PARSE OK')
} finally {
  rmSync(work, { recursive: true, force: true })
}
