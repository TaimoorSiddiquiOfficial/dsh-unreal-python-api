/**
 * Scaffolds Unreal Python tools from a description plus verified API symbols.
 *
 * The emitted code follows the ToolsetRegistry shape: one `@unreal.uclass()`
 * class inheriting `unreal.ToolsetDefinition`, one `@tool_call`
 * static method per tool, annotated parameters, and manual registration. Tool
 * bodies are deliberately unimplemented, and every Unreal symbol the tool needs
 * is recorded next to the body with the documentation page it was verified in.
 *
 * Four styles are supported: a ToolsetRegistry toolset (default), a plain editor
 * script, MCP tool descriptors together with their Python handler module, and a
 * DSH plugin tool module whose definitions register through defineTool.
 *
 * @module dsh-unreal-python-api/builder
 */

/** Parameter types callers may declare, mapped onto Python annotations. */
const TYPE_MAP = new Map([
  ['str', 'str'],
  ['string', 'str'],
  ['int', 'int'],
  ['integer', 'int'],
  ['float', 'float'],
  ['number', 'float'],
  ['bool', 'bool'],
  ['boolean', 'bool'],
  ['none', 'None'],
  ['null', 'None'],
  ['any', 'typing.Any'],
])

/** Import line assumed for the ToolsetRegistry Python decorator module. */
export const DEFAULT_REGISTRY_IMPORT = 'from toolset_registry import tool_call'

/**
 * The decorator text implied by a registry import line. The UE 5.8 module ships
 * `tool_call` directly, so the default import yields `@tool_call`; an import of
 * the module or registry object keeps its `.tool_call` attribute form.
 * @param {unknown} importLine
 * @returns {string} decorator text such as `@tool_call`
 */
export function registryDecoratorName(importLine) {
  const line = String(importLine ?? '').trim()
  if (line === '') return '@tool_call'
  const fromImport = /^from\s+[A-Za-z0-9_.]+\s+import\s+([A-Za-z0-9_]+)$/.exec(line)
  if (fromImport) {
    return fromImport[1] === 'tool_call' ? '@tool_call' : `@${fromImport[1]}.tool_call`
  }
  const plainImport = /^(?:import\s+)?([A-Za-z0-9_.]+)(?:\s+as\s+([A-Za-z0-9_]+))?$/.exec(line)
  if (plainImport) {
    const name = plainImport[2] ?? plainImport[1].split('.').pop()
    return name === 'tool_call' ? '@tool_call' : `@${name}.tool_call`
  }
  return '@tool_call'
}

/** Base class assumed for a generated toolset. */
export const DEFAULT_BASE_CLASS = 'unreal.ToolsetDefinition'

/** Styles buildToolset can emit. */
const STYLES = new Set(['toolset', 'editor_script', 'mcp_tool', 'dsh_tool'])

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/
const DOTTED = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/

/**
 * Map a declared parameter type onto a Python annotation.
 * @param {string} [declared] Declared type such as str, int, float, bool, or unreal.Vector.
 * @returns {string} Python annotation.
 */
export function pythonType(declared) {
  const raw = String(declared ?? 'str').trim()
  if (raw === '') return 'str'
  const mapped = TYPE_MAP.get(raw.toLowerCase())
  if (mapped !== undefined) return mapped
  if (/^list\[[A-Za-z_][\w.\[\], ]*\]$/.test(raw)) return raw
  if (/^dict\[[^\]]+\]$/.test(raw)) return raw
  if (DOTTED.test(raw)) return raw
  throw new Error(`unsupported parameter type '${declared}'; use str, int, float, bool, list[...], dict[...], or a dotted unreal type`)
}

/**
 * Convert a name to snake_case.
 * @param {string} value Source name.
 * @returns {string} snake_case form.
 */
export function snakeCase(value) {
  return String(value)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
}

/**
 * Convert a name to PascalCase.
 * @param {string} value Source name.
 * @returns {string} PascalCase form.
 */
export function pascalCase(value) {
  return snakeCase(value)
    .split('_')
    .filter((part) => part !== '')
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('')
}

/** Value types shared by the JSON Schema and DSH schema styles. */
const SIMPLE_SCHEMA_TYPES = new Map([
  ['str', 'string'],
  ['string', 'string'],
  ['int', 'integer'],
  ['integer', 'integer'],
  ['float', 'number'],
  ['number', 'number'],
  ['bool', 'boolean'],
  ['boolean', 'boolean'],
])

/**
 * Shape one declared type as a schema value shared by the JSON Schema and DSH
 * styles, whose object, array, and item keys are deliberately identical.
 *
 * @param {string} [declared] Declared type such as str, int, float, bool, list[str], or unreal.Vector.
 * @returns {object} Schema value.
 */
export function schemaShape(declared) {
  const raw = String(declared ?? 'str').trim()
  if (raw === '') return { type: 'string' }
  const simple = SIMPLE_SCHEMA_TYPES.get(raw.toLowerCase())
  if (simple !== undefined) return { type: simple }
  const list = /^list\[(.+)\]$/.exec(raw)
  if (list !== null) return { type: 'array', items: schemaShape(list[1].trim()) }
  if (/^dict\[.+\]$/.test(raw)) return { type: 'object', additionalProperties: true }
  if (DOTTED.test(raw)) return { type: 'string' }
  throw new Error(`unsupported parameter type '${declared}' for this style; use str, int, float, bool, list[...], dict[...], or a dotted unreal type`)
}

/**
 * Whether a declared type is an Unreal object type (a dotted Python name) rather
 * than a builder primitive, list, or dict.
 * @param {unknown} declared Declared type.
 * @returns {boolean} True for a dotted unreal type.
 */
function isObjectType(declared) {
  const raw = String(declared ?? '').trim()
  if (raw === '') return false
  if (SIMPLE_SCHEMA_TYPES.has(raw.toLowerCase())) return false
  if (/^list\[/i.test(raw) || /^dict\[/i.test(raw)) return false
  return DOTTED.test(raw)
}

/**
 * Build the schema value for one declared parameter, keeping its description.
 * @param {object} parameter Normalized parameter.
 * @returns {object} Schema value.
 */
function parameterShape(parameter) {
  const shape = schemaShape(parameter.type)
  const description = String(parameter.description ?? '').trim()
  if (description !== '') shape.description = description
  else if (isObjectType(parameter.type)) shape.description = `Unreal ${parameter.type} object path`
  return shape
}

/**
 * Render a plain JavaScript literal for generated source, with a deterministic
 * key order.
 * @param {*} value Value to render.
 * @returns {string} JavaScript source for the value.
 */
function renderJsValue(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `[${value.map(renderJsValue).join(', ')}]`
  if (typeof value === 'object') {
    const parts = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${IDENTIFIER.test(key) ? key : JSON.stringify(key)}: ${renderJsValue(item)}`)
    return `{ ${parts.join(', ')} }`
  }
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  return String(value)
}

/**
 * Require a valid Python identifier.
 * @param {string} label What the value names, for the error message.
 * @param {string} value Candidate identifier.
 * @returns {string} The identifier.
 */
function requireIdentifier(label, value) {
  if (!IDENTIFIER.test(value)) throw new Error(`${label} '${value}' is not a valid Python identifier`)
  return value
}

/**
 * Keep only symbols that were verified against the inventory, so an unverified
 * name never reaches the generated code.
 * @param {string[]} symbols Requested symbols.
 * @param {Map<string, string>} urls Verified symbol URLs.
 * @returns {string[]} Verified symbols.
 */
function verifiedOnly(symbols, urls) {
  return symbols.filter((symbol) => urls.has(symbol))
}

/**
 * Render the documentation comment listing the verified API calls.
 * @param {string[]} symbols Verified symbol names.
 * @param {Map<string, string>} urls Symbol to documentation URL.
 * @param {string} indent Leading whitespace for each line.
 * @returns {string[]} Comment lines.
 */
function symbolComments(symbols, urls, indent, prefix = '#') {
  if (symbols.length === 0) return []
  const lines = [`${indent}${prefix} Unreal Python API calls this tool needs, verified in the published inventory:`]
  for (const symbol of symbols) lines.push(`${indent}${prefix}   ${symbol} ${urls.get(symbol)}`)
  return lines
}

/**
 * Render one tool method.
 * @param {object} tool Tool definition.
 * @param {Map<string, string>} urls Verified symbol URLs.
 * @param {string} [decorator] Registry decorator text, such as `@tool_call`.
 * @returns {string[]} Method lines.
 */
function renderTool(tool, urls, decorator = '@tool_call') {
  const lines = []
  lines.push(`    ${decorator}`)
  lines.push('    @staticmethod')
  const parameters = (tool.parameters ?? []).map((parameter) => {
    const name = requireIdentifier(`parameter name in tool '${tool.name}'`, snakeCase(parameter.name))
    return `${name}: ${pythonType(parameter.type)}`
  })
  const returns = pythonType(tool.returns ?? 'None')
  lines.push(`    def ${tool.fnName}(${parameters.join(', ')}) -> ${returns}:`)
  const summary = docstringText(tool.description).replace(/\s+/g, ' ')
  const documented = (tool.parameters ?? []).filter((parameter) => String(parameter.description ?? '').trim() !== '')
  if (documented.length === 0) {
    lines.push(`        """${summary}"""`)
  } else {
    lines.push(`        """${summary}`)
    lines.push('')
    lines.push('        Args:')
    for (const parameter of documented) {
      lines.push(`            ${snakeCase(parameter.name)}: ${docstringText(parameter.description)}`)
    }
    lines.push('        """')
  }
  lines.push(...symbolComments(verifiedOnly(tool.symbols ?? [], urls), urls, '        '))
  lines.push(`        raise NotImplementedError('${tool.fnName} is not implemented')`)
  lines.push('')
  return lines
}

/**
 * Make text safe inside a Python docstring: no triple quotes that would close it,
 * and no backslash sequence that could escape the closing quotes.
 * @param {unknown} value Free text.
 * @returns {string} Text that cannot break out of `"""…"""`.
 */
/**
 * Make text safe inside a block comment: a star-slash sequence in the text would end it.
 * @param {unknown} value Free text.
 * @returns {string} Text that cannot close a block comment early.
 */
function commentText(value) {
  return String(value ?? '').replace(/\*\//g, '* /').trim()
}

function docstringText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .trim()
}

/**
 * Render a Python toolset module.
 * @param {object} input Builder input.
 * @param {Map<string, string>} urls Verified symbol URLs.
 * @returns {string} Module source.
 */
function renderToolset(input, urls) {
  const className = requireIdentifier('toolset_name', input.className)
  const lines = []
  lines.push(`"""${docstringText(input.description)}`)
  lines.push('')
  lines.push('Scaffold generated by dsh-unreal-python-api from the published Unreal Python API')
  lines.push('inventory. Tool bodies raise NotImplementedError until they are implemented.')
  lines.push('"""')
  lines.push('')
  lines.push('import unreal')
  lines.push('')
  if (input.registryImport !== '') {
    lines.push(input.registryImport)
    lines.push('')
  }
  const decorator = registryDecoratorName(input.registryImport)
  lines.push('')
  lines.push('@unreal.uclass()')
  lines.push(`class ${className}(${input.baseClass}):`)
  lines.push(`    """${docstringText(input.description)}"""`)
  lines.push('')
  for (const tool of input.tools) lines.push(...renderTool(tool, urls, decorator))
  lines.push('')
  lines.push(`def register_toolsets() -> None:`)
  lines.push(`    """Register ${className} with the ToolsetRegistry."""`)
  lines.push(`    unreal.ToolsetRegistry.register_toolset_class(${className})`)
  lines.push('')
  lines.push('')
  lines.push('def unregister_toolsets() -> None:')
  lines.push(`    """Unregister ${className} from the ToolsetRegistry."""`)
  lines.push(`    unreal.ToolsetRegistry.unregister_toolset_class(${className})`)
  lines.push('')
  return lines.join('\n')
}

/**
 * Render a plain editor script instead of a toolset.
 * @param {object} input Builder input.
 * @param {Map<string, string>} urls Verified symbol URLs.
 * @returns {string} Script source.
 */
function renderEditorScript(input, urls) {
  const lines = []
  lines.push(`"""${docstringText(input.description)}`)
  lines.push('')
  lines.push('Scaffold generated by dsh-unreal-python-api. The body raises NotImplementedError')
  lines.push('until it is implemented.')
  lines.push('"""')
  lines.push('')
  lines.push('import unreal')
  lines.push('')
  lines.push('')
  lines.push('def main() -> None:')
  lines.push(`    """${docstringText(input.description)}"""`)
  const symbols = verifiedOnly([...new Set(input.tools.flatMap((tool) => tool.symbols ?? []))], urls)
  lines.push(...symbolComments(symbols, urls, '    '))
  lines.push("    raise NotImplementedError('main is not implemented')")
  lines.push('')
  lines.push('')
  lines.push("if __name__ == '__main__':")
  lines.push('    main()')
  lines.push('')
  return lines.join('\n')
}

/**
 * Build the MCP tool descriptors for the requested tools.
 * @param {object} input Builder input.
 * @returns {Array<object>} Tool descriptors with a JSON Schema inputSchema.
 */
function mcpDescriptors(input) {
  return input.tools.map((tool) => ({
    name: tool.fnName,
    description: tool.description,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(tool.parameters.map((parameter) => [parameter.fnName, parameterShape(parameter)])),
      required: tool.parameters.map((parameter) => parameter.fnName),
      additionalProperties: false,
    },
  }))
}

/**
 * Render MCP tool descriptors as JSON, ready for an MCP server's tools/list.
 * @param {object} input Builder input.
 * @returns {string} Descriptor document.
 */
function renderMcpTool(input) {
  return `${JSON.stringify({ tools: mcpDescriptors(input) }, null, 2)}\n`
}

/**
 * Render the Python handler module that serves the MCP descriptors.
 * @param {object} input Builder input.
 * @param {Map<string, string>} urls Verified symbol URLs.
 * @returns {string} Module source.
 */
function renderMcpHandlers(input, urls) {
  const document = JSON.stringify({ tools: mcpDescriptors(input) }, null, 2)
  const lines = []
  lines.push(`"""Handlers for the MCP tools in ${input.className}.json.`)
  lines.push('')
  lines.push('Scaffold generated by dsh-unreal-python-api from the published Unreal Python API')
  lines.push('inventory. Handler bodies raise NotImplementedError until they are implemented,')
  lines.push('and TOOL_SPEC is the same descriptor list the server advertises in tools/list.')
  lines.push('"""')
  lines.push('')
  lines.push('import json')
  lines.push('')
  lines.push('import unreal')
  lines.push('')
  // A JSON string literal is also a valid Python string literal, so descriptor text
  // (which may contain any quote sequence) can never close the string early.
  lines.push(`TOOL_SPEC = json.loads(${JSON.stringify(document)})`)
  lines.push('')
  for (const tool of input.tools) {
    lines.push('')
    const parameters = tool.parameters.map((parameter) => `${parameter.fnName}: ${pythonType(parameter.type)}`)
    lines.push(`def ${tool.fnName}(${parameters.join(', ')}) -> ${pythonType(tool.returns ?? 'None')}:`)
    const summary = docstringText(tool.description).replace(/\s+/g, ' ')
    const documented = tool.parameters.filter((parameter) => String(parameter.description ?? '').trim() !== '')
    if (documented.length === 0) {
      lines.push(`    """${summary}"""`)
    } else {
      lines.push(`    """${summary}`)
      lines.push('')
      lines.push('    Args:')
      for (const parameter of documented) {
        lines.push(`        ${parameter.fnName}: ${docstringText(parameter.description)}`)
      }
      lines.push('    """')
    }
    lines.push(...symbolComments(verifiedOnly(tool.symbols ?? [], urls), urls, '    '))
    lines.push(`    raise NotImplementedError('${tool.fnName} is not implemented')`)
    lines.push('')
  }
  lines.push('')
  lines.push('HANDLERS = {')
  for (const tool of input.tools) lines.push(`    '${tool.fnName}': ${tool.fnName},`)
  lines.push('}')
  lines.push('')
  lines.push('')
  lines.push('def handle(name: str, arguments: dict) -> object:')
  lines.push('    """Dispatch one MCP tools/call to its handler."""')
  lines.push('    handler = HANDLERS.get(name)')
  lines.push('    if handler is None:')
  lines.push("        raise KeyError(f'unknown tool {name!r}')")
  lines.push('    return handler(**arguments)')
  lines.push('')
  return lines.join('\n')
}

/**
 * Render a DSH plugin tool module whose definitions register through defineTool.
 * @param {object} input Builder input.
 * @param {Map<string, string>} urls Verified symbol URLs.
 * @returns {string} Module source.
 */
function renderDshTool(input, urls) {
  const lines = []
  lines.push('/**')
  lines.push(` * ${commentText(input.description)}`)
  lines.push(' *')
  lines.push(' * Scaffold generated by dsh-unreal-python-api from the published Unreal Python API')
  lines.push(' * inventory. Call registerTools(ctx) from a plugin apply() body; every execute')
  lines.push(' * body throws until it is implemented.')
  lines.push(' */')
  lines.push('')
  lines.push("import { defineTool } from '@deepseek-ai/dsh-tools'")
  lines.push('')
  lines.push('export const tools = [')
  for (const tool of input.tools) {
    lines.push('  defineTool({')
    lines.push(`    name: '${tool.fnName}',`)
    lines.push(`    description: ${renderJsValue(String(tool.description).trim().replace(/\s+/g, ' '))},`)
    lines.push('    parameters: {')
    for (const parameter of tool.parameters) {
      const shape = { ...parameterShape(parameter), required: true }
      lines.push(`      ${parameter.fnName}: ${renderJsValue(shape)},`)
    }
    lines.push('    },')
    lines.push('    output: {')
    lines.push("      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, detail: { type: 'string', required: true } } },")
    lines.push('      render: (_args, value) => [{ type: \'text\', text: JSON.stringify(value, null, 2) }],')
    lines.push('    },')
    lines.push('    async execute(_args) {')
    lines.push(...symbolComments(verifiedOnly(tool.symbols ?? [], urls), urls, '      ', '//'))
    lines.push(`      throw new Error('${tool.fnName} is not implemented')`)
    lines.push('    },')
    lines.push('  }),')
  }
  lines.push(']')
  lines.push('')
  lines.push('export const toolNames = tools.map((tool) => tool.name)')
  lines.push('')
  lines.push('/** Register every tool above with a DSH plugin tool registry. */')
  lines.push('export function registerTools(ctx) {')
  lines.push('  for (const tool of tools) ctx.tools.register(tool)')
  lines.push('  return toolNames.length')
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

/**
 * Render the Node test module for a generated DSH tool module.
 * @param {object} input Builder input.
 * @returns {string} Test module source.
 */
function renderDshTests(input) {
  const lines = []
  lines.push(`/** Tests for ${input.testModule}: registration and declared shapes. */`)
  lines.push('')
  lines.push("import assert from 'node:assert/strict'")
  lines.push("import test from 'node:test'")
  lines.push('')
  lines.push(`import { registerTools, toolNames, tools } from './${input.testModule}.mjs'`)
  lines.push('')
  lines.push(`test('${input.testModule} registers every declared tool', () => {`)
  lines.push('  assert.ok(tools.length > 0)')
  lines.push('  assert.equal(toolNames.length, tools.length)')
  lines.push('  for (const name of toolNames) assert.equal(typeof name, \'string\')')
  lines.push('  const received = []')
  lines.push('  const registered = registerTools({ tools: { register: (definition) => received.push(definition) } })')
  lines.push('  assert.equal(registered, toolNames.length)')
  lines.push('  assert.deepEqual(received.map((definition) => definition.name), toolNames)')
  lines.push('})')
  lines.push('')
  lines.push(`// Every execute body throws until it is implemented; replace this test with one that`)
  lines.push(`// calls the tool in the editor and asserts the returned value.`)
  lines.push('')
  return lines.join('\n')
}

/**
 * Render the test module required for a generated toolset.
 * @param {object} input Builder input.
 * @returns {string} Test module source.
 */
function renderTests(input) {
  const className = input.className
  const lines = []
  lines.push(`"""Tests for ${className}, covering each tool's success and failure path."""`)
  lines.push('')
  lines.push(`from ${input.testModule} import ${className}`)
  lines.push('# Import the project\'s ToolCallTestCase base from its ToolsetRegistry plugin.')
  lines.push('')
  lines.push('')
  lines.push(`class ${className}TestCase(ToolCallTestCase):`)
  lines.push(`    """Tests ${className}."""`)
  lines.push('')
  for (const tool of input.tools) {
    lines.push(`    def test_${tool.fnName}_returns_expected(self) -> None:`)
    lines.push(`        """${docstringText(tool.description)}"""`)
    lines.push(`        raise NotImplementedError('assert the ${tool.fnName} result')`)
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * Build a Unreal Python scaffold from a description and verified symbols.
 *
 * @param {object} input Toolset description, tools, and style.
 * @param {(symbol: string) => {found: boolean, url?: string, kind?: string}} resolve Symbol lookup used to verify API calls.
 * @returns {{style: string, codeLabel: string, testLabel: string, code: string, testCode: string, verified: Array<{symbol: string, url: string, kind: string}>, unresolved: string[], notes: string[]}} Scaffold and verification report.
 */
export function buildToolset(input, resolve) {
  const requestedStyle = String(input.style ?? '').trim()
  const style = requestedStyle === '' ? 'toolset' : requestedStyle
  if (!STYLES.has(style)) throw new Error(`unsupported style '${style}'; use ${[...STYLES].join(', ')}`)
  const requested = input.tools ?? []
  if (requested.length === 0) throw new Error('tools must contain at least one tool')

  const seen = new Set()
  const verified = []
  const unresolved = []
  const urls = new Map()
  // Caller arguments arrive frozen, so every tool is normalized into a copy.
  const tools = requested.map((tool) => {
    const name = String(tool.name ?? '').trim()
    if (name === '') throw new Error('every tool needs a name')
    const description = String(tool.description ?? '').trim()
    if (description === '') throw new Error(`tool '${name}' needs a description`)
    const fnName = requireIdentifier(`tool name '${name}' as a function`, snakeCase(name))
    if (seen.has(fnName)) throw new Error(`two tools map onto the same function name '${fnName}'`)
    seen.add(fnName)
    const parameters = (tool.parameters ?? []).map((parameter) => {
      const parameterName = String(parameter?.name ?? '').trim()
      if (parameterName === '') throw new Error(`parameter name in tool '${name}' must not be empty`)
      return {
        name: parameterName,
        fnName: requireIdentifier(`parameter name in tool '${name}'`, snakeCase(parameterName)),
        type: parameter?.type,
        description: String(parameter?.description ?? '').trim(),
      }
    })
    const symbols = [...new Set(
      (tool.symbols ?? []).map((symbol) => String(symbol).trim()).filter((symbol) => symbol !== ''),
    )]
    for (const symbol of symbols) {
      const found = resolve(symbol)
      if (!found.found) {
        unresolved.push(`${symbol} (tool ${name})`)
        continue
      }
      urls.set(symbol, found.url)
      if (!verified.some((entry) => entry.symbol === symbol)) {
        verified.push({ symbol, url: found.url, kind: found.kind })
      }
    }
    return { name, description, fnName, parameters, returns: tool.returns, symbols }
  })

  const normalized = {
    description: String(input.description ?? '').trim(),
    className: pascalCase(input.toolsetName ?? ''),
    baseClass: String(input.baseClass ?? '').trim() === '' ? DEFAULT_BASE_CLASS : input.baseClass.trim(),
    registryImport: input.registryImport === undefined ? DEFAULT_REGISTRY_IMPORT : String(input.registryImport).trim(),
    testModule: String(input.testModule ?? snakeCase(input.toolsetName ?? '')).trim(),
    tools,
  }
  if (normalized.description === '') throw new Error('description must not be empty')
  if (!DOTTED.test(normalized.baseClass)) throw new Error(`base_class '${normalized.baseClass}' must be a dotted Python name`)

  const notes = [
    'Tool bodies raise NotImplementedError; implement them before registering.',
    'A Python-defined toolset registers as PythonTypes.<ClassName>_<hex>; find the exact name with unreal.ToolsetRegistry.get_all_toolset_json_schemas().',
    'Register a toolset once per editor session. UE 5.8 crashed (report UECC-Windows-6B36342448E788E4759C70A844586372) after a session that unregistered and re-registered the same UClass; the log showed "already registered" then "Unable to register" just before the fault. Prefer unreal.ToolsetRegistry.reload_module() over an unregister/re-register cycle.',
    `Registry decorator import: ${normalized.registryImport === '' ? 'omitted (supply the line for your ToolsetRegistry plugin)' : normalized.registryImport}.`,
    `Base class: ${normalized.baseClass}.`,
  ]
  if (unresolved.length > 0) {
    notes.push(`${unresolved.length} requested symbol(s) are not in the published inventory and were not written into the code; confirm them against the editor before use.`)
  }

  const renderer = {
    toolset: {
      codeLabel: 'Toolset module (Python)',
      testLabel: 'Test module (Python)',
      code: renderToolset,
      tests: renderTests,
      note: 'Registry decorator import and base class are the UE 5.8 ToolsetRegistry defaults (from toolset_registry import tool_call); change registry_import or base_class when your plugin differs.',
    },
    editor_script: {
      codeLabel: 'Editor script (Python)',
      testLabel: '',
      code: renderEditorScript,
      tests: null,
      note: 'The script defines main(); run it from the editor’s Python console or a startup script.',
    },
    mcp_tool: {
      codeLabel: 'MCP tool descriptors (JSON)',
      testLabel: 'Handler module (Python)',
      code: renderMcpTool,
      tests: renderMcpHandlers,
      note: 'Every declared parameter is marked required in the JSON Schema; the handler module mirrors the same descriptors in TOOL_SPEC and dispatches through handle().',
    },
    dsh_tool: {
      codeLabel: 'DSH tool module (JavaScript)',
      testLabel: 'Test module (JavaScript)',
      code: renderDshTool,
      tests: renderDshTests,
      note: 'DSH parameters are emitted with required: true; drop it for optional ones, and replace the output schema with the shape the tool returns.',
    },
  }[style]

  notes.push(renderer.note)
  return {
    style,
    codeLabel: renderer.codeLabel,
    testLabel: renderer.testLabel,
    code: renderer.code(normalized, urls),
    testCode: renderer.tests === null ? '' : renderer.tests(normalized, urls),
    verified,
    unresolved,
    notes,
  }
}


