#!/usr/bin/env node
// Joins the two Unreal Insights "Memory growth by asset" CSV exports to the
// traced retention set and writes a merged table plus a short summary.
//
// usage:
//   node merge-insights.mjs --a A-growth.csv --b B-growth.csv \
//        [--retention Docs/MEMORY_TRACED_RETENTION.json] [--out <dir>]
//   node merge-insights.mjs --sample --out <dir>      (self-test, no editor)
//
// The two exports must come from the same trace:
//   A = Growth over the B0 -> B1 range   (PIE start)
//   B = Growth over the B3B -> B4 range  (world gone -> PIE stopped)
// Insights writes the growth into `Size` for a single snapshot and into
// `Amount` for a multi-snapshot query; the key column is `Key` or `Name`
// depending on the build. Both are accepted here on purpose.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const KEY_COLUMNS = ['key', 'name', 'asset', 'object', 'path', 'assetpath', 'package']
const VALUE_COLUMNS = ['size', 'amount', 'growth', 'value', 'memory', 'bytes']

export function parseCsv(text) {
  const rows = []
  let field = ''
  let row = []
  let quoted = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1 }
      else if (ch === '"') quoted = false
      else field += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else if (ch !== '\r') field += ch
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ''))
}

/** Finds the header row and the key/value columns; throws a clear error otherwise. */
export function locate(file, rows) {
  for (let i = 0; i < Math.min(rows.length, 12); i += 1) {
    const cells = rows[i].map((cell) => cell.trim().toLowerCase().replace(/[^a-z]/g, ''))
    const key = cells.findIndex((cell) => KEY_COLUMNS.includes(cell))
    const value = cells.findIndex((cell) => VALUE_COLUMNS.includes(cell))
    if (key >= 0 && value >= 0) return { header: i, key, value }
  }
  throw new Error(`${file}: no header row with a key column (${KEY_COLUMNS.join('/')}) and a value column (${VALUE_COLUMNS.join('/')})`)
}

/** Parses a number written with either a dot or a comma decimal separator. */
export function toNumber(text) {
  const cleaned = String(text).replace(/\s/g, '').replace(/[^0-9.,+-]/g, '')
  if (cleaned === '') return null
  if (!cleaned.includes('.') && /^[-+]?\d{1,3}(,\d{3})+$/.test(cleaned)) return Number(cleaned.replace(/,/g, ''))
  const lastComma = cleaned.lastIndexOf(',')
  const lastDot = cleaned.lastIndexOf('.')
  const normalized = lastComma > lastDot
    ? cleaned.replace(/\./g, '').replace(',', '.')
    : cleaned.replace(/,/g, '')
  const value = Number(normalized)
  return Number.isFinite(value) ? value : null
}

/** Reads one Insights CSV into { key -> bytes } plus the rows it could not read. */
export function readGrowth(file) {
  const rows = parseCsv(readFileSync(file, 'utf8'))
  const { header, key, value } = locate(file, rows)
  const growth = new Map()
  const unparsed = []
  for (const cells of rows.slice(header + 1)) {
    const name = cells[key]?.trim()
    if (name === undefined || name === '') continue
    const bytes = toNumber(cells[value] ?? '')
    if (bytes === null) {
      unparsed.push(name)
      continue
    }
    growth.set(name, (growth.get(name) ?? 0) + bytes)
  }
  return { growth, unparsed }
}

export function readRetention(file) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.retained)
      ? parsed.retained
      : []
  return new Set(list.map((entry) => (typeof entry === 'string' ? entry : entry?.package)).filter(Boolean))
}

const fmt = (bytes) => (bytes === null || bytes === undefined ? 'n/a' : `${(bytes / 1048576).toFixed(1)} MB`)

export function merge({ a, b, retained }) {
  const keys = new Set([...a.keys(), ...b.keys()])
  const rows = []
  for (const key of keys) {
    const first = a.get(key) ?? null
    const second = b.get(key) ?? null
    rows.push({
      key,
      b0ToB1: first,
      b3bToB4: second,
      delta: first !== null && second !== null ? second - first : null,
      retained: retained === null ? null : retained.has(key),
    })
  }
  rows.sort((left, right) => Math.abs(right.b3bToB4 ?? 0) - Math.abs(left.b3bToB4 ?? 0))
  return rows
}

export function summarize(rows, { fileA, fileB, unparsed }) {
  const retained = rows.filter((row) => row.retained === true)
  const kept = retained.filter((row) => (row.b3bToB4 ?? 0) > 0)
  const grew = rows.filter((row) => (row.b0ToB1 ?? 0) > 0)
  const both = rows.filter((row) => row.b0ToB1 !== null && row.b3bToB4 !== null)
  return {
    fileA,
    fileB,
    rows: rows.length,
    bothWindows: both.length,
    grewInA: grew.length,
    retainedRows: retained.length,
    retainedKeptCount: kept.length,
    retainedKeptSum: kept.reduce((sum, row) => sum + row.b3bToB4, 0),
    unparsed: unparsed ?? 0,
    topKept: kept.slice(0, 15).map((row) => ({ key: row.key, kept: row.b3bToB4 })),
  }
}

export function render(summary) {
  const lines = [
    '# Insights merge — retained assets',
    '',
    `- A (B0 → B1): \`${summary.fileA}\``,
    `- B (B3B → B4): \`${summary.fileB}\``,
    `- rows joined: ${summary.rows} (present in both windows: ${summary.bothWindows})`,
    `- grew during PIE start: ${summary.grewInA}`,
    `- retained set rows found in the exports: ${summary.retainedRows}`,
    `- retained rows with positive B growth: ${summary.retainedKeptCount}`,
    `- their B growth sums to: ${fmt(summary.retainedKeptSum)}`,
    `- rows whose value could not be parsed: ${summary.unparsed}`,
    '',
    '## Largest retained growths (B window)',
    '',
    '| Asset | Kept in B |',
    '| --- | --- |',
    ...summary.topKept.map((row) => `| \`${row.key}\` | ${fmt(row.kept)} |`),
    '',
    'These are registry/trace growth numbers. They say how much an asset grew while the',
    'world was gone; they do not prove which allocation still holds it at B4.',
  ]
  return `${lines.join('\n')}\n`
}

function sampleInputs() {
  const header = 'Key,Size\n'
  const a = `${header}/Game/ProjectContent/A,1048576\n/Game/ProjectContent/B,2097152\n/Game/ProjectContent/C,0\n`
  const b = `${header}/Game/ProjectContent/A,524288\n/Game/ProjectContent/B,1048576\n/Game/ProjectContent/D,"1,048,576"\n`
  return { a, b }
}

function main(argv) {
  const arg = (name) => {
    const index = argv.indexOf(`--${name}`)
    return index === -1 ? null : argv[index + 1] ?? null
  }
  const outDir = resolve(arg('out') ?? join(process.cwd(), 'insights-merge'))
  mkdirSync(outDir, { recursive: true })

  let fileA = arg('a')
  let fileB = arg('b')
  let retentionFile = arg('retention')
  let tmp = null

  if (argv.includes('--sample')) {
    const { writeFileSync: write, mkdtempSync } = { writeFileSync, mkdtempSync: null }
    const dir = join(outDir, '.sample')
    mkdirSync(dir, { recursive: true })
    const sample = sampleInputs()
    fileA = join(dir, 'A-growth.csv')
    fileB = join(dir, 'B-growth.csv')
    writeFileSync(fileA, sample.a)
    writeFileSync(fileB, sample.b)
    const retention = join(dir, 'MEMORY_TRACED_RETENTION.json')
    writeFileSync(retention, JSON.stringify({ retained: ['/Game/ProjectContent/A', '/Game/ProjectContent/B'] }))
    retentionFile = retention
    tmp = dir
  }

  if (!fileA || !fileB) {
    console.error('usage: node merge-insights.mjs --a A-growth.csv --b B-growth.csv [--retention retention.json] [--out dir]')
    process.exit(2)
  }

  const mergedA = readGrowth(fileA)
  const mergedB = readGrowth(fileB)
  const retained = retentionFile === null ? null : readRetention(retentionFile)
  const rows = merge({ a: mergedA.growth, b: mergedB.growth, retained })
  const summary = summarize(rows, {
    fileA,
    fileB,
    unparsed: mergedA.unparsed.length + mergedB.unparsed.length,
  })

  const csv = [
    'asset,b0ToB1Bytes,b3bToB4Bytes,deltaBytes,retained',
    ...rows.map((row) => [row.key, row.b0ToB1 ?? '', row.b3bToB4 ?? '', row.delta ?? '', row.retained === null ? 'unknown' : String(row.retained)].join(',')),
  ].join('\n')

  writeFileSync(join(outDir, 'insights-merged.csv'), `${csv}\n`)
  writeFileSync(join(outDir, 'insights-merge-summary.md'), render(summary))
  console.log(`rows: ${summary.rows} | in both windows: ${summary.bothWindows} | retained rows: ${summary.retainedRows} | retained kept sum: ${fmt(summary.retainedKeptSum)}`)
  console.log(`wrote ${join(outDir, 'insights-merged.csv')}`)
  console.log(`wrote ${join(outDir, 'insights-merge-summary.md')}`)
  if (tmp) console.log(`sample inputs: ${tmp}`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
}
