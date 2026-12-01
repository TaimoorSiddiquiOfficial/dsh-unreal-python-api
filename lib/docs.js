/**
 * Reads one documented symbol out of the published Unreal Python API pages.
 *
 * The pages are Sphinx output, so a symbol is an element with
 * `id="<dotted name>"` whose signature is the enclosing definition term and
 * whose description, parameters, and return value follow in the definition
 * body. Only the requested slice is returned; the page itself never is.
 *
 * @module dsh-unreal-python-api/docs
 */

import { pageUrl } from './inventory.js'

/** Largest page accepted, guarding against an unexpected response body. */
const MAX_PAGE_BYTES = 12 * 1024 * 1024

/** Pages kept in memory for the process lifetime. */
const PAGE_CACHE_LIMIT = 24

/** Description characters returned per symbol. */
const DESCRIPTION_LIMIT = 400

/** Parameter rows returned per symbol. */
const PARAMETER_LIMIT = 24

const pageCache = new Map()

/**
 * Escape a literal for use inside a regular expression.
 * @param {string} value Literal text.
 * @returns {string} Escaped text.
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Convert one HTML numeric entity to text.
 * @param {number} code Unicode code point.
 * @returns {string} The character, or an empty string when out of range.
 */
function fromCodePoint(code) {
  try {
    return String.fromCodePoint(code)
  } catch {
    return ''
  }
}

/**
 * Decode the HTML entities Sphinx emits in signatures and prose.
 * @param {string} text Text containing entities.
 * @returns {string} Decoded text.
 */
function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, decimal) => fromCodePoint(Number(decimal)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * Reduce an HTML fragment to single-spaced plain text.
 * @param {string} html HTML fragment.
 * @returns {string} Plain text.
 */
function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/**
 * Read the definition body that follows a symbol's signature.
 * @param {string} html Full page HTML.
 * @param {number} termEnd Index just past the closing signature tag.
 * @returns {string} Body HTML, or an empty string when there is none.
 */
function bodyAfter(html, termEnd) {
  const start = html.indexOf('<dd', termEnd)
  if (start < 0 || start - termEnd > 600) return ''
  const candidates = [html.indexOf('<dt class="sig', start), html.indexOf('</dl>', start)]
    .filter((index) => index >= 0)
  const end = candidates.length > 0 ? Math.min(...candidates) : html.length
  return html.slice(start, end)
}

/**
 * Extract parameter rows from a definition body.
 * @param {string} body Body HTML.
 * @returns {Array<{name: string, text: string}>} Parameter rows.
 */
function readParameters(body) {
  const field = body.match(/<dt class="field-(?:odd|even)">Parameters<\/dt><dd class="field-(?:odd|even)">([\s\S]*?)<\/dd>/)
  if (!field) return []
  const rows = []
  const item = /<li><p><strong>([^<]+)<\/strong>([\s\S]*?)<\/p><\/li>/g
  let match = item.exec(field[1])
  while (match && rows.length < PARAMETER_LIMIT) {
    const text = stripTags(match[2]).replace(/^[\s\u2013\u2014-]+/, '')
    rows.push({ name: stripTags(match[1]), text: text.slice(0, 200) })
    match = item.exec(field[1])
  }
  if (rows.length > 0) return rows
  const fallback = stripTags(field[1])
  return fallback === '' ? [] : [{ name: '', text: fallback.slice(0, 400) }]
}

/**
 * Extract one field value such as Returns from a definition body.
 * @param {string} body Body HTML.
 * @param {string} label Field label.
 * @returns {string} Field text, or an empty string.
 */
function readField(body, label) {
  const field = body.match(new RegExp(`<dt class="field-(?:odd|even)">${label}</dt><dd class="field-(?:odd|even)">([\\s\\S]*?)</dd>`))
  return field ? stripTags(field[1]).slice(0, 300) : ''
}

/**
 * Read a symbol's signature and documentation from one page.
 * @param {string} html Page HTML.
 * @param {string} symbol Dotted symbol name.
 * @returns {{signature: string, description: string, parameters: Array<{name: string, text: string}>, returns: string} | null} Extracted entry, or null when the page has no such anchor.
 */
export function extractSymbol(html, symbol) {
  const anchor = html.search(new RegExp(`id="${escapeRegExp(symbol)}"`))
  if (anchor < 0) return null
  const termStart = html.lastIndexOf('<dt', anchor)
  const termEnd = html.indexOf('</dt>', anchor)
  if (termStart < 0 || termEnd < 0) return null
  const signature = stripTags(html.slice(termStart, termEnd))
    .replace(/\u00b6/g, '')
    .replace(/\s*\[source\]\s*$/i, '')
    .trim()
  const body = bodyAfter(html, termEnd)
  const paragraph = body.match(/<p>([\s\S]*?)<\/p>/)
  return {
    signature,
    description: paragraph ? stripTags(paragraph[1]).slice(0, DESCRIPTION_LIMIT) : '',
    parameters: readParameters(body),
    returns: readField(body, 'Returns') || readField(body, 'Return type'),
  }
}

/**
 * Fetch a documentation page, reusing recent pages.
 * @param {string} url Page URL.
 * @param {number} timeoutMs Fetch timeout budget.
 * @returns {Promise<string>} Page HTML.
 */
async function loadPage(url, timeoutMs) {
  // The fragment only names an anchor on the same page, so one page is one cache
  // entry (and one download) however many symbols are read from it.
  const cacheKey = url.split('#')[0]
  const cached = pageCache.get(cacheKey)
  if (cached !== undefined) return cached
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': 'dsh-unreal-python-api' },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
  const html = await response.text()
  if (html.length > MAX_PAGE_BYTES) throw new Error(`page at ${url} exceeds the accepted size`)
  if (pageCache.size >= PAGE_CACHE_LIMIT) {
    const oldest = pageCache.keys().next().value
    pageCache.delete(oldest)
  }
  pageCache.set(cacheKey, html)
  return html
}

/**
 * Read the exact syntax documented for one symbol.
 *
 * @param {{docBaseUrl: string, symbol: string, uri: string, kind: string, timeoutMs: number}} options Read options.
 * @returns {Promise<object>} Entry with signature, description, parameters, returns, url, and what was resolved.
 */
export async function readSymbolDoc({ docBaseUrl, symbol, uri, kind, timeoutMs }) {
  const url = pageUrl(docBaseUrl, uri, symbol)
  const html = await loadPage(url, timeoutMs)
  const entry = extractSymbol(html, symbol)
  return {
    symbol,
    kind,
    url,
    resolved: entry !== null,
    signature: entry?.signature ?? '',
    description: entry?.description ?? '',
    parameters: entry?.parameters ?? [],
    returns: entry?.returns ?? '',
    note: entry === null
      ? 'the documentation page does not carry an anchor for this symbol; open the URL for its page'
      : '',
  }
}
