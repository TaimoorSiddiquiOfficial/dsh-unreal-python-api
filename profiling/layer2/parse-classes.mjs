/**
 * Class-level memory correlation for Phase B, from `memreport` files only.
 *
 * The editor build cannot enumerate live UObjects from Python (gc sees only
 * wrapped objects), and Unreal Insights has no headless query path here, so the
 * per-class table that `memreport -full` already contains is the measurable
 * allocation-side evidence available without a GUI:
 *
 *     Class    Count   NumKB   MaxKB   ResExcKB  ResExcDedSysKB  ResExcDedVidKB  ResExcUnkKB
 *
 * It reports UObject counts and resource sizes per class at the moment of capture.
 * It is NOT per-asset residency, and ResExcKB is a resource-size estimate, not a
 * measured allocation. Treat deltas between two captures as evidence of what grew,
 * never as proof of who holds it.
 *
 * Usage:
 *   node profiling/layer2/parse-classes.mjs --memreport <file.memreport> [--out <file.json>]
 *   node profiling/layer2/parse-classes.mjs --compare <b0.json> <b3c.json> [--out <dir>]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** One row of the per-class table. */
const ROW = /^\s+([A-Z][\w]*)\s+(\d+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*$/

/**
 * Parses the `obj list -resourcesizesort` class table out of a memreport.
 * @param {string} text
 * @returns {{classes: Array<{className: string, count: number, numKB: number, maxKB: number, resourceKB: number, resourceSystemKB: number, resourceVideoKB: number, resourceUnknownKB: number}>, unparsed: string[]}}
 */
export function parseClassTable(text) {
	const lines = text.split(/\r?\n/)
	const start = lines.findIndex((line) => line.includes('Obj List: -resourcesizesort'))
	const classes = []
	const unparsed = []
	const at = start === -1 ? 0 : start
	for (let index = at; index < lines.length; index += 1) {
		const line = lines[index]
		if (line.startsWith('MemReport: End command')) break
		const match = ROW.exec(line)
		if (match === null) {
			if (line.trim() !== '' && /^\s{20,}\S/.test(line) && !line.includes('Class    Count')) unparsed.push(line.trim().slice(0, 120))
			continue
		}
		classes.push({
			className: match[1],
			count: Number(match[2]),
			numKB: Number(match[3]),
			maxKB: Number(match[4]),
			resourceKB: Number(match[5]),
			resourceSystemKB: Number(match[6]),
			resourceVideoKB: Number(match[7]),
			resourceUnknownKB: Number(match[8]),
		})
	}
	return { classes, unparsed }
}

/** Class rows keyed by class name. */
export function byClass(parsed) {
	const map = new Map()
	for (const row of parsed.classes) map.set(row.className, row)
	return map
}

/**
 * Compares two captures and returns the per-class deltas, largest growth first.
 * @param {{classes: Array}} before
 * @param {{classes: Array}} after
 * @param {number} limit
 */
export function compareClasses(before, after, limit = 40) {
	const beforeMap = byClass(before)
	const afterMap = byClass(after)
	const names = new Set([...beforeMap.keys(), ...afterMap.keys()])
	const rows = []
	for (const name of names) {
		const oldRow = beforeMap.get(name)
		const newRow = afterMap.get(name)
		rows.push({
			className: name,
			beforeCount: oldRow?.count ?? 0,
			afterCount: newRow?.count ?? 0,
			countDelta: (newRow?.count ?? 0) - (oldRow?.count ?? 0),
			beforeResourceMB: round1((oldRow?.resourceKB ?? 0) / 1024),
			afterResourceMB: round1((newRow?.resourceKB ?? 0) / 1024),
			resourceDeltaMB: round1(((newRow?.resourceKB ?? 0) - (oldRow?.resourceKB ?? 0)) / 1024),
		})
	}
	rows.sort((left, right) => right.resourceDeltaMB - left.resourceDeltaMB)
	return {
		rows: rows.filter((row) => row.beforeCount > 0 || row.afterCount > 0).slice(0, limit),
		growthTotalMB: round1(rows.filter((row) => row.resourceDeltaMB > 0).reduce((sum, row) => sum + row.resourceDeltaMB, 0)),
		classesThatGrew: rows.filter((row) => row.resourceDeltaMB > 0).length,
		classesThatShrank: rows.filter((row) => row.resourceDeltaMB < 0).length,
	}
}

/** Rounds to one decimal. */
function round1(value) {
	return Math.round(value * 10) / 10
}

/**
 * Correlates the retained packages (one class each) with the class-level growth.
 * @param {Array<{package: string, assetClass?: string|null}>} retained
 * @param {Array<{className: string, resourceDeltaMB: number, countDelta: number}>} deltas
 */
export function correlateRetention(retained, deltas) {
	const counts = new Map()
	for (const row of retained) {
		const name = row.assetClass === null || row.assetClass === undefined || row.assetClass === '' ? 'unknown' : String(row.assetClass)
		counts.set(name, (counts.get(name) ?? 0) + 1)
	}
	const deltaMap = new Map(deltas.map((row) => [row.className, row]))
	const groups = [...counts.entries()].map(([className, retainedPackages]) => {
		const delta = deltaMap.get(className)
		return {
			className,
			retainedPackages,
			classResourceDeltaMB: delta?.resourceDeltaMB ?? null,
			classCountDelta: delta?.countDelta ?? null,
			measured: delta !== undefined,
		}
	})
	groups.sort((left, right) => right.retainedPackages - left.retainedPackages)
	return {
		byClass: groups,
		unmatchedClasses: groups.filter((group) => !group.measured).map((group) => group.className).slice(0, 20),
	}
}

/** Markdown for the class-level correlation. */
export function renderClassCorrelation({ beforeLabel, afterLabel, deltas, correlation, retainedTotal }) {
	const lines = [
		'# Phase B — class-level memory correlation (no Insights needed)',
		'',
		`Source: \`memreport -full\` class tables, \`${beforeLabel}\` → \`${afterLabel}\`. This is the measurable`,
		'allocation-side evidence available without the Insights GUI. It is **class-level**, not per asset.',
		'',
		'`ResExcKB` is the engine\'s resource-size estimate per class (excludes the object header). Deltas',
		'between two captures of the same class say what grew; they do not prove which package holds it.',
		'',
		'## Largest class growth',
		'',
		'| Class | Packages before → after | Resource before MB | Resource after MB | Δ MB |',
		'|---|---|---|---|---|',
	]
	for (const row of deltas.rows.filter((row) => row.resourceDeltaMB !== 0).slice(0, 20)) {
		lines.push(`| ${row.className} | ${row.beforeCount} → ${row.afterCount} | ${row.beforeResourceMB} | ${row.afterResourceMB} | ${row.resourceDeltaMB > 0 ? '+' : ''}${row.resourceDeltaMB} |`)
	}
	lines.push(
		'',
		`Sum of growth: **${deltas.growthTotalMB} MB** across ${deltas.classesThatGrew} classes that grew (${deltas.classesThatShrank} shrank).`,
		'',
		'## Retained packages vs class growth',
		'',
		`${retainedTotal} packages stayed reported loaded after teardown. Their classes against the class growth:`,
		'',
		'| Class | Retained packages | Class Δ MB | Class count Δ |',
		'|---|---|---|---|',
	)
	for (const group of correlation.byClass.slice(0, 20)) {
		const delta = group.classResourceDeltaMB === null ? 'not in the table' : `${group.classResourceDeltaMB > 0 ? '+' : ''}${group.classResourceDeltaMB}`
		const count = group.classCountDelta === null ? '—' : `${group.classCountDelta > 0 ? '+' : ''}${group.classCountDelta}`
		lines.push(`| ${group.className} | ${group.retainedPackages} | ${delta} | ${count} |`)
	}
	if (correlation.unmatchedClasses.length > 0) {
		lines.push('', `Classes with retained packages but no row in the class table: ${correlation.unmatchedClasses.join(', ')}.`)
	}
	lines.push(
		'',
		'## What this does and does not prove',
		'',
		'- **Does**: the classes that grew between the two captures, by how much, and whether the retained',
		'  packages belong to those classes.',
		'- **Does not**: per-asset allocation, ownership of a specific byte, or that a retained package is the',
		'  thing holding the growth. A class can grow from objects whose packages are not in the retained set,',
		'  and the engine does not free resource memory synchronously with the object.',
		'- Per-asset allocation still needs the Insights asset-registry export (Option 1) or a native',
		'  `GetResourceSizeEx` pass over an enumerated object array, which this build does not expose to Python.',
		'',
	)
	return lines.join('\n')
}

const amount = (value) => {
	const number = Number(value)
	if (!Number.isFinite(number)) throw new TypeError(`${value} is not a number`)
	return number
}

async function main(argv) {
	const args = argv.slice(2)
	const write = (path, text) => {
		mkdirSync(dirname(resolve(path)), { recursive: true })
		writeFileSync(path, text)
		return path
	}
	if (args[0] === '--memreport') {
		const file = args[1]
		if (file === undefined) throw new TypeError('--memreport needs a file path')
		const parsed = parseClassTable(readFileSync(file, 'utf8'))
		console.log(`classes: ${parsed.classes.length} | unparsed lines: ${parsed.unparsed.length}`)
		const out = args[2] === '--out' ? args[3] : file.replace(/\.memreport$/, '.classes.json')
		write(out, JSON.stringify({ source: file, classes: parsed.classes, unparsed: parsed.unparsed }, null, 2))
		console.log(`written: ${out}`)
		return
	}
	if (args[0] === '--compare') {
		const [beforeFile, afterFile, ...rest] = args.slice(1)
		if (beforeFile === undefined || afterFile === undefined) throw new TypeError('--compare needs two class JSON files')
		const before = JSON.parse(readFileSync(beforeFile, 'utf8'))
		const after = JSON.parse(readFileSync(afterFile, 'utf8'))
		const deltas = compareClasses(before, after)
		const out = rest[0] === '--out' ? rest[1] : join(dirname(resolve(beforeFile)), 'class-comparison.json')
		write(out, JSON.stringify({ before: beforeFile, after: afterFile, ...deltas }, null, 2))
		console.log(`growth total: ${deltas.growthTotalMB} MB over ${deltas.classesThatGrew} classes`)
		for (const row of deltas.rows.filter((row) => row.resourceDeltaMB !== 0).slice(0, 8)) {
			console.log(`  ${row.className}: ${row.resourceDeltaMB > 0 ? '+' : ''}${row.resourceDeltaMB} MB (${row.beforeCount} → ${row.afterCount})`)
		}
		console.log(`written: ${out}`)
		return
	}
	throw new TypeError('usage: parse-classes.mjs --memreport <file> [--out <json>] | --compare <before.json> <after.json> [--out <dir>]')
}

if (process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
	await main(process.argv)
}
