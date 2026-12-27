/**
 * Knowledge documents: visible Markdown files under
 * `<workspaceRoot>/<knowledgeDir>/` (design §3.3, §4.5).
 *
 * The directory is intentionally *visible* (not dot-prefixed) so the native
 * `@file` completion can list it; the plugin writes `frontmatter` for its own
 * metadata but stays tolerant of hand-written / external Markdown files.
 *
 * Frontmatter only supports the YAML subset from the design: scalars, string
 * arrays and one-level objects (plus a one-level object nested array value).
 * The parser is hand-written and dependency-free.
 */

import { readdir, readFile, stat, lstat, rename, mkdir, open, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'
import { writeFileAtomicCompat, writeIfMissing } from './atomic.js'
import { AppError, ERROR_CODES } from './errors.js'
import { isPlainObject, newKnowledgeId, nowIso, sha1 } from './util.js'
import { isInside, normalizeKnowledgeDirName, slashPath } from './paths.js'

/** Default knowledge directory name (visible on purpose, design §3.3). */
export const DEFAULT_KNOWLEDGE_DIR = 'session-map-knowledge'

/** Maximum characters kept in a generated slug. */
export const MAX_SLUG_CHARS = 40

/** Large-file cutoff used to avoid reading full bodies during `list()`. */
const FRONTMATTER_READ_BYTES = 64 * 1024

/** Tag/array caps (defensive; the RPC layer also validates). */
const MAX_TAGS = 64
const MAX_TAG_CHARS = 128
const MAX_TITLE_CHARS = 300

/* ------------------------------------------------------------------------- *
 * YAML subset parser / serializer
 * ------------------------------------------------------------------------- */

/** Parse a plain YAML scalar (quoted string, bool, null, number or text). */
export function parseScalar(raw) {
  const value = String(raw ?? '').trim()
  if (value === '') return ''
  if (value === '~' || value.toLowerCase() === 'null') return null
  const lower = value.toLowerCase()
  if (lower === 'true') return true
  if (lower === 'false') return false
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(value)) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'")
  }
  // Unquoted scalar: strip a ` # comment` tail (a `#` only starts a comment
  // when preceded by whitespace, matching the YAML subset we accept).
  const comment = value.search(/\s#/u)
  return (comment >= 0 ? value.slice(0, comment) : value).trim()
}

/** Split `a, "b, c", d` inside an inline YAML array. */
function splitInlineList(inner) {
  const parts = []
  let current = ''
  let quote = null
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]
    if (quote !== null) {
      current += char
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === ',') {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  parts.push(current)
  return parts.map((part) => part.trim()).filter((part) => part !== '')
}

/** Parse a value in the supported YAML subset (scalar or inline array). */
export function parseValue(raw) {
  const value = String(raw ?? '').trim()
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitInlineList(value.slice(1, -1)).map((part) => parseScalar(part))
  }
  return parseScalar(value)
}

/**
 * Parse the supported YAML subset.
 *
 * Supported shapes:
 * ```yaml
 * key: scalar
 * key: [a, b]
 * key:
 *   - a
 *   - b
 * key:
 *   sub: scalar
 *   list: [a, b]
 * ```
 *
 * @param {string} text - frontmatter body without the `---` fences
 * @returns {Record<string, unknown>}
 * @throws {Error} on unsupported/malformed input
 */
export function parseYamlSubset(text) {
  const lines = String(text ?? '').replace(/\r\n?/gu, '\n').split('\n')
  /** @type {Record<string, unknown>} */
  const result = {}
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (/^\s*$/u.test(line) || /^\s*#/u.test(line)) {
      index += 1
      continue
    }
    const top = /^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/u.exec(line)
    if (!top) throw new Error(`invalid frontmatter line ${index + 1}: ${line}`)
    const key = top[1]
    const rest = top[2].trim()
    index += 1
    if (rest !== '') {
      result[key] = parseValue(rest)
      continue
    }

    // Empty value: gather an indented block (array or one-level object).
    const children = []
    while (index < lines.length) {
      const child = lines[index]
      if (/^\s*$/u.test(child) || /^\s*#/u.test(child)) {
        index += 1
        continue
      }
      const indent = /^([ \t]*)/u.exec(child)[1]
      if (indent.length === 0) break
      children.push(child)
      index += 1
    }
    if (children.length === 0) {
      result[key] = null
      continue
    }
    const firstContent = children[0].trim()
    if (firstContent.startsWith('-')) {
      const items = []
      for (const child of children) {
        const match = /^[ \t]*-[ \t]?(.*)$/u.exec(child)
        if (!match) throw new Error(`invalid frontmatter list item: ${child}`)
        const itemText = match[1].trim()
        if (itemText === '') throw new Error(`empty frontmatter list item: ${child}`)
        items.push(parseValue(itemText))
      }
      result[key] = items
      continue
    }
    const object = {}
    for (const child of children) {
      const match = /^[ \t]+([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/u.exec(child)
      if (!match) throw new Error(`invalid nested frontmatter line: ${child}`)
      if (match[2] === '') throw new Error('nested frontmatter objects deeper than two levels are not supported')
      object[match[1]] = parseValue(match[2])
    }
    result[key] = object
  }
  return result
}

/** Format one scalar for the YAML-subset serializer. */
export function formatScalar(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new AppError(ERROR_CODES.INVALID, 'frontmatter numbers must be finite')
    return String(value)
  }
  const text = String(value)
  if (text === '') return '""'
  const unsafe = text !== text.trim()
    || /[\u0000-\u001f]/u.test(text)
    || /[:#\[\]{},&*!|>'"%@`]/u.test(text)
    || /^[-?]/u.test(text)
    || /^(?:true|false|null|~|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/iu.test(text)
  return unsafe ? JSON.stringify(text) : text
}

/** Serialize one value in the supported subset. */
function formatValue(value, keyPath) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatScalar(item)).join(', ')}]`
  }
  if (isPlainObject(value)) {
    throw new Error(`frontmatter object "${keyPath}" must be a top-level key`)
  }
  return formatScalar(value)
}

/**
 * Serialize a frontmatter object with `---` fences.
 *
 * Known keys keep a stable order; unknown keys follow in insertion order. The
 * result is newline-terminated and starts with the opening fence.
 */
export function serializeFrontmatter(frontmatter) {
  const data = isPlainObject(frontmatter) ? frontmatter : {}
  const order = ['schemaVersion', 'id', 'title', 'createdAt', 'updatedAt', 'source', 'origin', 'tags']
  const keys = [...order.filter((key) => data[key] !== undefined), ...Object.keys(data).filter((key) => !order.includes(key))]
  const lines = ['---']
  for (const key of keys) {
    const value = data[key]
    if (value === undefined) continue
    if (isPlainObject(value)) {
      lines.push(`${key}:`)
      for (const [subKey, subValue] of Object.entries(value)) {
        if (subValue === undefined) continue
        lines.push(`  ${subKey}: ${formatValue(subValue, `${key}.${subKey}`)}`)
      }
      continue
    }
    lines.push(`${key}: ${formatValue(value, key)}`)
  }
  lines.push('---')
  return `${lines.join('\n')}\n`
}

/* ------------------------------------------------------------------------- *
 * Document helpers
 * ------------------------------------------------------------------------- */

/**
 * Split a Markdown document into frontmatter metadata and body.
 *
 * @param {string} text - complete file content
 * @returns {{frontmatter: Record<string, unknown> | null, body: string, hasFrontmatter: boolean, error: string | null, rawFrontmatter: string | null}}
 */
export function parseDocument(text) {
  const source = String(text ?? '')
  const withoutBom = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  const normalized = withoutBom.replace(/\r\n?/gu, '\n')
  const lines = normalized.split('\n')
  const empty = { frontmatter: null, body: normalized, hasFrontmatter: false, error: null, rawFrontmatter: null }
  if ((lines[0] ?? '').trim() !== '---') return empty
  let close = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      close = index
      break
    }
  }
  if (close === -1) {
    return { ...empty, error: 'unterminated frontmatter' }
  }
  const rawFrontmatter = lines.slice(1, close).join('\n')
  const body = lines
    .slice(close + 1)
    .join('\n')
    .replace(/^\n+/u, '')
  let frontmatter = null
  let error = null
  try {
    frontmatter = parseYamlSubset(rawFrontmatter)
  } catch (parseError) {
    error = parseError instanceof Error ? parseError.message : String(parseError)
  }
  return { frontmatter, body, hasFrontmatter: frontmatter !== null, error, rawFrontmatter }
}

/** Compose a knowledge Markdown document (frontmatter + blank line + body). */
export function composeDocument(frontmatter, body) {
  const bodyText = String(body ?? '').replace(/^\n+/u, '')
  return `${serializeFrontmatter(frontmatter)}\n${bodyText}`
}

/** First Markdown H1 in `body` (code fences are skipped). */
export function extractFirstH1(body) {
  const lines = String(body ?? '').replace(/\r\n?/gu, '\n').split('\n')
  let fenced = false
  for (const line of lines) {
    if (/^\s*(```|~~~)/u.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const match = /^\s*#\s+(.+?)\s*#*\s*$/u.exec(line)
    if (match) return match[1].trim()
  }
  return undefined
}

/** Whether a Markdown body already opens with an H1 heading. */
export function startsWithH1(body) {
  return /^\s*#\s+\S/u.test(String(body ?? ''))
}

/**
 * Slugify a title for the visible knowledge filename.
 * Keeps CJK letters/digits plus `-`, collapses separators, caps at 40 chars.
 */
export function slugify(title, maxChars = MAX_SLUG_CHARS) {
  const normalized = String(title ?? '').normalize('NFKC').toLowerCase()
  let out = ''
  for (const char of normalized) {
    if (/[\p{L}\p{N}]/u.test(char)) out += char
    else if (char === '-' || char === '_' || /\s/u.test(char)) out += '-'
    // Everything else (punctuation, emoji, path separators) is dropped.
  }
  out = out.replace(/-+/gu, '-').replace(/^-+|-+$/gu, '')
  out = [...out].slice(0, maxChars).join('').replace(/-+$/gu, '')
  return out === '' ? 'knowledge' : out
}

/** Stable id for an external Markdown file (design §3.3). */
export function externalKnowledgeId(relPath) {
  return `file:${sha1(slashPath(relPath)).slice(0, 16)}`
}

/** Normalize a frontmatter `origin` (workspace-relative source path of an adopted copy). */
export function normalizeOrigin(value) {
  if (typeof value !== 'string') return undefined
  const text = slashPath(value.trim())
  return text === '' ? undefined : text
}

/**
 * Effective knowledge id for one document: a valid frontmatter `id`, else the
 * stable external-file id derived from the workspace-relative path. Shared by
 * metadata reading and by `adopt()` so writing frontmatter never changes the
 * id a document is already known by.
 * @param {Record<string, unknown> | null} frontmatter
 * @param {string} relPath - workspace-relative POSIX path
 */
export function resolveKnowledgeId(frontmatter, relPath) {
  const rawId = frontmatter !== null && typeof frontmatter?.id === 'string' ? frontmatter.id.trim() : ''
  return /^[A-Za-z0-9_.:@-]{1,128}$/u.test(rawId) ? rawId : externalKnowledgeId(relPath)
}

/** ISO timestamp, accepting ISO strings / epoch millis from frontmatter. */
export function coerceIso(value, fallback) {
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
  }
  return fallback
}

/** Validate frontmatter tags (array of short strings). */
export function normalizeTags(value) {
  if (value === undefined || value === null || value === '') return []
  const list = Array.isArray(value) ? value : [value]
  const tags = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const tag = item.trim()
    if (tag === '' || tag.length > MAX_TAG_CHARS) continue
    if (!tags.includes(tag)) tags.push(tag)
    if (tags.length >= MAX_TAGS) break
  }
  return tags
}

/** Normalize a frontmatter `source` object. */
export function normalizeSource(value) {
  if (!isPlainObject(value)) return null
  const kind = value.kind === 'session' || value.kind === 'knowledge' ? value.kind : undefined
  const id = typeof value.id === 'string' && value.id.trim() !== '' ? value.id.trim() : undefined
  if (kind === undefined || id === undefined) return null
  const source = { kind, id }
  if (typeof value.title === 'string' && value.title.trim() !== '') source.title = value.title.trim()
  return source
}

/**
 * Characters that terminate an embedded mention in prose. A user often writes
 * `@session-map-knowledge/a.md，并用一句话…` without a space, so the mention
 * token must stop at sentence punctuation rather than swallowing the sentence
 * (full-width CJK marks plus the ASCII marks that can never appear in a path
 * we care about; `.`, `-`, `_`, `/`, `\`, `(`, `)` and `:` stay legal).
 */
export const MENTION_PROSE_STOP = /[\u3001\u3002\uFF0C\uFF0E\uFF1A\uFF1B\uFF01\uFF1F\uFF08\uFF09\u300A\u300B\u3010\u3011\u300C\u300D\u300E\u300F\u201C\u201D\u2018\u2019,;!?]/u

/** Cut a raw mention token at the first prose sentence terminator. */
export function trimMentionProse(text) {
  const value = String(text ?? '')
  const index = value.search(MENTION_PROSE_STOP)
  return index >= 0 ? value.slice(0, index) : value
}

/**
 * Turn a raw `@file` mention token into a workspace-relative POSIX path.
 *
 * Rejects `..` traversal and anything that escapes the workspace root.
 *
 * @param {string} raw - mention text after `@` (quotes already optional)
 * @param {string} root - workspace root
 * @returns {string | null} normalized relative path, or null when unsafe/invalid
 */
export function normalizeMentionPath(raw, root) {
  if (typeof raw !== 'string') return null
  let text = raw.trim()
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) text = text.slice(1, -1)
  if (text === '' || text.includes('\u0000')) return null
  text = trimMentionProse(text)
  text = text.replaceAll('\\', '/')
  // Editors may glue punctuation to the mention; strip only trailing marks.
  text = text.replace(/[.,;:!?)\]}"'，。；：！？）、】》]+$/u, '')
  if (text === '') return null
  const segments = text.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (segments.length === 0) return null
  if (segments.some((segment) => segment === '..')) return null

  const isAbsolutePath = /^[A-Za-z]:\//u.test(text) || text.startsWith('/')
  if (!isAbsolutePath) return segments.join('/')
  if (typeof root !== 'string' || root === '') return null
  const native = /^[A-Za-z]:\//u.test(text) ? text.replaceAll('/', '\\') : text
  let absolute
  try {
    absolute = path.resolve(native)
  } catch {
    return null
  }
  const relative = slashPath(path.relative(path.resolve(root), absolute))
  if (relative === '' || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) return null
  return relative
}

/** Case-insensitive (on Windows) comparison key for relative knowledge paths. */
export function pathKey(relPath) {
  const normalized = slashPath(relPath).replace(/^\.\//u, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * Match one mention against already-listed knowledge records (no I/O).
 * @param {KnowledgeRecord[]} records
 * @param {string} raw - mention token after `@`
 * @param {string} root - workspace root (for absolute mention normalization)
 * @returns {KnowledgeRecord | undefined}
 */
export function matchMentionInRecords(records, raw, root) {
  const exact = matchMentionRecords(records, raw, root)
  if (exact !== undefined) return exact
  // Fallback for prose glued directly after the extension with no punctuation
  // or whitespace (`@a.md请继续`): keep everything through the first `.md` and
  // retry. Knowledge documents are always Markdown files, so this cannot hide
  // a legitimate alternative reading.
  const cut = cutAfterMarkdownExtension(raw)
  if (cut !== null && cut !== raw) return matchMentionRecords(records, cut, root)
  return undefined
}

/** Keep a mention token up to and including its first `.md` (when followed by prose). */
export function cutAfterMarkdownExtension(raw) {
  if (typeof raw !== 'string') return null
  const lower = raw.toLowerCase()
  const index = lower.indexOf('.md')
  if (index < 0) return null
  const end = index + 3
  if (end >= raw.length) return null
  const rest = raw.slice(end)
  if (rest.startsWith('/') || rest.startsWith('\\')) return null
  return raw.slice(0, end)
}

/** Core mention-to-record matcher over already-normalized data. */
function matchMentionRecords(records, raw, root) {
  const relative = normalizeMentionPath(raw, root)
  if (relative === null) return undefined
  const target = pathKey(relative)
  const exact = records.find((record) => pathKey(record.relPath) === target)
  if (exact !== undefined) return exact
  // Lenient fallback: a bare file name that uniquely identifies one document
  // (a manually typed `@foo.md` instead of the `@dir/foo.md` candidate path).
  if (!relative.includes('/')) {
    const byBase = records.filter((record) => pathKey(path.posix.basename(record.relPath)) === target)
    if (byBase.length === 1) return byBase[0]
  }
  return undefined
}

/* ------------------------------------------------------------------------- *
 * Obsidian-style wiki links (UX v2 spec §1.4 / §2)
 *
 * Knowledge bodies may reference other knowledge documents with
 * `[[target]]`, `[[target|alias]]`, `[[target#heading]]` and `![[target]]`.
 * The Host resolves them to `knowledgeLinks: [{fromId, toId}]`; unresolved
 * targets are ignored (they may point at sessions or future documents).
 * ------------------------------------------------------------------------- */

/** Matches one (optionally embedded) wiki link; multi-line targets are not links. */
const WIKI_LINK_PATTERN = /!?\[\[([^[\]\n]+)\]\]/gu

/** Blank out fenced code blocks and inline code spans (Obsidian does not link there). */
function markdownProse(text) {
  const lines = String(text ?? '').replace(/\r\n?/gu, '\n').split('\n')
  const out = []
  let fence = null
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/u.exec(line)
    if (fence !== null) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null
      out.push('')
      continue
    }
    if (fenceMatch) {
      fence = fenceMatch[1]
      out.push('')
      continue
    }
    out.push(stripInlineCode(line))
  }
  return out.join('\n')
}

/** Replace inline `` `code spans` `` with spaces so they are not parsed as links. */
function stripInlineCode(line) {
  let out = ''
  let index = 0
  while (index < line.length) {
    if (line[index] !== '`') {
      out += line[index]
      index += 1
      continue
    }
    let run = 1
    while (line[index + run] === '`') run += 1
    const marker = '`'.repeat(run)
    const close = line.indexOf(marker, index + run)
    if (close === -1) {
      out += line.slice(index)
      break
    }
    out += ' '.repeat(close + run - index)
    index = close + run
  }
  return out
}

/**
 * Parse the payload of one `[[...]]` link.
 *
 * `alias` is everything after the first `|`; `heading` is everything after the
 * first `#` in the target part (the heading is not part of the target).
 *
 * @param {string} raw - text between the double brackets
 * @returns {{target: string, alias?: string, heading?: string, embedded: boolean} | null}
 */
export function parseWikiLink(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return null
  const pipe = text.indexOf('|')
  const targetPart = (pipe >= 0 ? text.slice(0, pipe) : text).trim()
  const alias = pipe >= 0 ? text.slice(pipe + 1).trim() : ''
  if (targetPart === '') return null
  const hash = targetPart.indexOf('#')
  const target = (hash >= 0 ? targetPart.slice(0, hash) : targetPart).trim()
  if (target === '') return null
  const heading = hash >= 0 ? targetPart.slice(hash + 1).trim() : ''
  return {
    target,
    ...(alias === '' ? {} : { alias }),
    ...(heading === '' ? {} : { heading }),
    // `extractWikiLinks` fills this in from the `!` prefix; a bare payload is
    // never embedded.
    embedded: false,
  }
}

/**
 * Extract every wiki link from a Markdown body (code blocks/spans excluded).
 * @param {string} markdown
 * @returns {{target: string, alias?: string, heading?: string, embedded: boolean}[]}
 */
export function extractWikiLinks(markdown) {
  const prose = markdownProse(markdown)
  const links = []
  for (const match of prose.matchAll(WIKI_LINK_PATTERN)) {
    const embedded = match[0].startsWith('!')
    const parsed = parseWikiLink(match[1])
    if (parsed === null) continue
    parsed.embedded = embedded
    links.push(parsed)
  }
  return links
}

/** Normalize a wiki target for matching: NFKC, `/` separators, optional `.md`. */
export function normalizeWikiTarget(target) {
  let text = String(target ?? '').normalize('NFKC').trim()
  if (text === '') return ''
  text = slashPath(text).replace(/^\.\//u, '')
  if (/\.md$/iu.test(text)) text = text.slice(0, -3)
  return text.trim()
}

/** Comparison key for stem/path matching: `.md` stripped and case-insensitive. */
export function wikiTargetKey(target) {
  return normalizeWikiTarget(target).toLowerCase()
}

/** Comparison key for frontmatter-title matching (trim + case-insensitive). */
function wikiTitleKey(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase()
}

/** File-name stem key for a workspace-relative path (`dir/Foo.md` -> `foo`). */
function wikiStemKey(relPath) {
  const base = path.posix.basename(slashPath(relPath))
  return base.replace(/\.md$/iu, '').toLowerCase()
}

/**
 * Resolve one wiki target against the listed knowledge records.
 *
 * Resolution order (spec §2): exact knowledge id → file-name stem → workspace
 * relative path → frontmatter title. Ambiguous matches resolve to the first
 * record (the store lists documents in stable `relPath` order).
 *
 * @param {KnowledgeRecord[]} records
 * @param {string} target
 * @returns {KnowledgeRecord | undefined}
 */
export function resolveWikiTarget(records, target) {
  const raw = String(target ?? '').trim()
  if (raw === '' || !Array.isArray(records) || records.length === 0) return undefined
  const byId = records.find((record) => record.id === raw)
  if (byId !== undefined) return byId
  const key = wikiTargetKey(raw)
  if (key === '') return undefined
  const byStem = records.find((record) => wikiStemKey(record.relPath) === key)
  if (byStem !== undefined) return byStem
  const byPath = records.find((record) => wikiTargetKey(record.relPath) === key)
  if (byPath !== undefined) return byPath
  const titleKey = wikiTitleKey(raw)
  const byTitle = records.find((record) => wikiTitleKey(record.title) === titleKey)
  if (byTitle !== undefined) return byTitle
  return undefined
}

/** Deterministic `(fromId, toId)` ordering for the knowledge link graph. */
export function compareKnowledgeLinks(left, right) {
  if (left.fromId !== right.fromId) return left.fromId < right.fromId ? -1 : 1
  if (left.toId !== right.toId) return left.toId < right.toId ? -1 : 1
  return 0
}

/**
 * Build the knowledge→knowledge link graph from record metadata + bodies.
 *
 * Unresolved targets and self-references are dropped, duplicate edges are
 * collapsed and the result is sorted by `(fromId, toId)`.
 *
 * @param {KnowledgeRecord[]} records
 * @param {Map<string, string> | Record<string, string>} bodies - id -> Markdown body
 * @returns {{fromId: string, toId: string}[]}
 */
export function buildKnowledgeLinks(records, bodies) {
  const list = Array.isArray(records) ? records : []
  const bodyOf = (id) => {
    if (bodies instanceof Map) {
      const value = bodies.get(id)
      return typeof value === 'string' ? value : ''
    }
    if (isPlainObject(bodies)) {
      const value = bodies[id]
      return typeof value === 'string' ? value : ''
    }
    return ''
  }
  const seen = new Set()
  const links = []
  for (const record of list) {
    const markdown = bodyOf(record.id)
    if (markdown === '') continue
    for (const link of extractWikiLinks(markdown)) {
      const target = resolveWikiTarget(list, link.target)
      if (target === undefined || target.id === record.id) continue
      const key = `${record.id}\u0000${target.id}`
      if (seen.has(key)) continue
      seen.add(key)
      links.push({ fromId: record.id, toId: target.id })
    }
  }
  links.sort(compareKnowledgeLinks)
  return links
}

/** Title for an adopted document: frontmatter title → first H1 → filename stem. */
function adoptedDocumentTitle(frontmatter, body, relPath) {
  const rawTitle = frontmatter !== null && typeof frontmatter?.title === 'string' ? frontmatter.title.trim() : ''
  const base = path.posix.basename(slashPath(relPath))
  const stem = base.replace(/\.md$/iu, '')
  const candidate = rawTitle !== '' ? rawTitle : (extractFirstH1(body) ?? stem)
  return validateTitle(candidate.slice(0, MAX_TITLE_CHARS))
}

/** File birthtime (falling back to mtime) as ISO, for adopted frontmatter. */
function fallbackCreatedAt(info) {
  const birth = Number.isFinite(info?.birthtimeMs) && info.birthtimeMs > 0 ? info.birthtimeMs : undefined
  const mtime = Number.isFinite(info?.mtimeMs) ? info.mtimeMs : Date.now()
  return new Date(birth ?? mtime).toISOString()
}

/* ------------------------------------------------------------------------- *
 * Store
 * ------------------------------------------------------------------------- */

/**
 * @typedef {object} KnowledgeRecord
 * @property {string} id
 * @property {string} relPath - workspace-relative POSIX path
 * @property {string} absPath - absolute native path
 * @property {string} title
 * @property {string[]} tags
 * @property {{kind: 'session'|'knowledge', id: string, title?: string} | null} source
 * @property {string | undefined} origin - workspace-relative source path for adopted copies
 * @property {string} createdAt - ISO
 * @property {string} updatedAt - ISO
 * @property {number} mtimeMs
 * @property {number} size
 * @property {boolean} external - no frontmatter was present
 * @property {string | null} metadataError
 */

export class KnowledgeStore {
  /**
   * @param {{root: string, dirName?: string}} options
   */
  constructor({ root, dirName = DEFAULT_KNOWLEDGE_DIR }) {
    if (typeof root !== 'string' || root === '') throw new AppError(ERROR_CODES.INVALID, 'workspace root is required')
    this.root = root
    this.dirName = normalizeKnowledgeDirName(dirName)
    this.dir = path.join(root, this.dirName)
    /** @type {Map<string, KnowledgeRecord>} relPath -> meta record (no body) */
    this.docCache = new Map()
    this.listedAt = 0
    /** @type {Map<string, {body: string, at: number}>} body LRU for search */
    this.bodyCache = new Map()
    this.bodyCacheLimit = 50
    this.ensured = false
  }

  /** Ensure the knowledge directory (and its `.gitignore`) exists. */
  async ensure() {
    if (this.ensured) return
    await mkdir(this.dir, { recursive: true })
    // The directory is deliberately visible; the ignore file keeps generated
    // knowledge out of accidental commits (design §16.2).
    await writeIfMissing(path.join(this.dir, '.gitignore'), '*\n')
    this.ensured = true
  }

  /** All knowledge documents (metadata only), sorted by path. */
  async list({ force = false } = {}) {
    if (!force && this.listedAt > 0 && Date.now() - this.listedAt < 1000 && this.docCache.size > 0) {
      return [...this.docCache.values()].sort((left, right) => left.relPath.localeCompare(right.relPath))
    }
    const cache = force ? new Map() : this.docCache
    let entries
    try {
      entries = await readdir(this.dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.docCache = new Map()
        this.listedAt = 0
        return []
      }
      throw new AppError(ERROR_CODES.INTERNAL, `cannot read knowledge directory: ${error instanceof Error ? error.message : error}`)
    }
    const next = new Map()
    const records = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !/\.md$/iu.test(entry.name)) continue
      if (!entry.isFile()) continue
      const absPath = path.join(this.dir, entry.name)
      const relPath = slashPath(path.relative(this.root, absPath))
      let info
      try {
        info = await stat(absPath)
        if (!info.isFile()) continue
      } catch {
        continue
      }
      let record = cache.get(relPath)
      if (record === undefined || record.mtimeMs !== info.mtimeMs || record.size !== info.size) {
        record = await this.#readMeta(absPath, relPath, info)
      }
      next.set(relPath, record)
      records.push(record)
    }
    this.docCache = next
    this.listedAt = Date.now()
    records.sort((left, right) => left.relPath.localeCompare(right.relPath))
    return records
  }

  /** Find a record by id (scans metadata; O(files)). */
  async findById(id) {
    if (typeof id !== 'string' || id === '') return undefined
    const records = await this.list()
    return records.find((record) => record.id === id)
  }

  /** Read one document including its Markdown body. */
  async read(id) {
    const record = await this.findById(id)
    if (record === undefined) throw new AppError(ERROR_CODES.NOT_FOUND, `knowledge document not found: ${id}`, { id })
    return this.readRecord(record)
  }

  /** Read a record (metadata + body) from disk. */
  async readRecord(record) {
    const text = await readFile(record.absPath, 'utf8')
    const parsed = parseDocument(text)
    this.#cacheBody(record.relPath, parsed.body)
    return {
      ...record,
      markdown: parsed.body,
      frontmatter: parsed.frontmatter,
      metadataError: parsed.error ?? record.metadataError,
      external: parsed.frontmatter === null,
    }
  }

  /** Read the Markdown body only, using the search LRU. */
  async #readBody(record) {
    const cached = this.bodyCache.get(record.relPath)
    if (cached !== undefined) {
      this.bodyCache.delete(record.relPath)
      this.bodyCache.set(record.relPath, cached)
      return cached.body
    }
    const text = await readFile(record.absPath, 'utf8')
    const parsed = parseDocument(text)
    this.#cacheBody(record.relPath, parsed.body)
    return parsed.body
  }

  #cacheBody(relPath, body) {
    if (this.bodyCache.has(relPath)) this.bodyCache.delete(relPath)
    this.bodyCache.set(relPath, { body, at: Date.now() })
    while (this.bodyCache.size > this.bodyCacheLimit) {
      const oldest = this.bodyCache.keys().next().value
      if (oldest === undefined) break
      this.bodyCache.delete(oldest)
    }
  }

  /** Read metadata for one file (frontmatter only when the file is large). */
  async #readMeta(absPath, relPath, info) {
    let text
    if (info.size > FRONTMATTER_READ_BYTES) {
      text = await readPrefix(absPath, FRONTMATTER_READ_BYTES)
      const parsedPrefix = parseDocument(text)
      if (parsedPrefix.error === 'unterminated frontmatter') {
        // Huge frontmatter or a missing closing fence: fall back to a full read
        // so the document is either parsed correctly or flagged as anomalous.
        text = await readFile(absPath, 'utf8')
      }
    } else {
      text = await readFile(absPath, 'utf8')
    }
    return this.#recordFromText(absPath, relPath, info, text)
  }

  #recordFromText(absPath, relPath, info, text) {
    const parsed = parseDocument(text)
    const frontmatter = parsed.frontmatter
    const external = frontmatter === null
    const id = resolveKnowledgeId(frontmatter, relPath)
    const rawTitle = frontmatter !== null && typeof frontmatter.title === 'string' ? frontmatter.title.trim() : ''
    const fileTitle = path.basename(absPath, path.extname(absPath))
    const title = (rawTitle !== '' ? rawTitle : extractFirstH1(parsed.body) ?? fileTitle).slice(0, MAX_TITLE_CHARS)
    const fallbackCreated = Number.isFinite(info.birthtimeMs) && info.birthtimeMs > 0
      ? new Date(info.birthtimeMs).toISOString()
      : new Date(info.mtimeMs).toISOString()
    return {
      id,
      relPath,
      absPath,
      title,
      tags: normalizeTags(frontmatter?.tags),
      source: normalizeSource(frontmatter?.source),
      origin: normalizeOrigin(frontmatter?.origin),
      createdAt: coerceIso(frontmatter?.createdAt, fallbackCreated),
      updatedAt: coerceIso(frontmatter?.updatedAt, new Date(info.mtimeMs).toISOString()),
      mtimeMs: info.mtimeMs,
      size: info.size,
      external,
      metadataError: parsed.error,
    }
  }

  /**
   * Create a new knowledge document.
   * @param {{title: string, markdown: string, tags?: string[], source?: object | null, draftId?: string}} input
   * @returns {Promise<object>} the created record including `markdown`
   */
  async create(input) {
    const title = validateTitle(input?.title)
    const markdown = validateMarkdown(input?.markdown)
    const tags = normalizeTags(input?.tags)
    const source = normalizeSource(input?.source)
    await this.ensure()

    const id = newKnowledgeId()
    const slug = slugify(title)
    const createdAt = nowIso()
    const filename = await this.#uniqueFilename(slug, id)
    const absPath = path.join(this.dir, filename)
    await this.#assertSafeTarget(absPath)
    const relPath = slashPath(path.relative(this.root, absPath))
    const body = startsWithH1(markdown) ? markdown : `# ${title}\n\n${markdown}`
    const frontmatter = {
      schemaVersion: 1,
      id,
      title,
      createdAt,
      updatedAt: createdAt,
      ...(source === null ? {} : { source }),
      ...(tags.length === 0 ? {} : { tags }),
    }
    await writeFileAtomicCompat(absPath, composeDocument(frontmatter, body), { mode: 0o644 })
    const info = await stat(absPath)
    const record = {
      id,
      relPath,
      absPath,
      title,
      tags,
      source,
      createdAt,
      updatedAt: createdAt,
      mtimeMs: info.mtimeMs,
      size: info.size,
      external: false,
      metadataError: null,
    }
    this.docCache.set(relPath, record)
    this.listedAt = 0
    this.#cacheBody(relPath, body)
    return { ...record, markdown: body }
  }

  /**
   * Update title / body / tags of one document (external files gain
   * frontmatter but are never moved).
   */
  async update(id, patch = {}) {
    const record = await this.findById(id)
    if (record === undefined) throw new AppError(ERROR_CODES.NOT_FOUND, `knowledge document not found: ${id}`, { id })
    const text = await readFile(record.absPath, 'utf8')
    const parsed = parseDocument(text)
    const previous = isPlainObject(parsed.frontmatter) ? parsed.frontmatter : {}
    const title = patch.title === undefined ? record.title : validateTitle(patch.title)
    const markdown = patch.markdown === undefined ? parsed.body : validateMarkdown(patch.markdown)
    const tags = patch.tags === undefined ? record.tags : normalizeTags(patch.tags)
    const updatedAt = nowIso()
    const frontmatter = {
      ...previous,
      schemaVersion: 1,
      id: record.id,
      title,
      createdAt: record.createdAt,
      updatedAt,
      ...(record.source === null ? {} : { source: record.source }),
      ...(tags.length === 0 ? {} : { tags }),
    }
    if (record.source === null) delete frontmatter.source
    if (tags.length === 0) delete frontmatter.tags
    // Canvas-added knowledge (no frontmatter `source`) is shown by its FILE NAME on the
    // map card, so renaming the title must also rename the file — otherwise the card
    // would keep the old name (field feedback). Generated / session-adopted
    // documents keep their file name (their card shows the title as the primary line).
    const renamed =
      patch.title !== undefined &&
      title !== record.title &&
      record.source === null &&
      // A case/punctuation-only change keeps the same slug: no file churn then.
      slugify(title) !== slugify(record.title)
    let targetAbs = record.absPath
    let targetRel = record.relPath
    if (renamed) {
      const filename = await this.#uniqueFilename(slugify(title), record.id)
      targetAbs = path.join(this.dir, filename)
      targetRel = slashPath(path.relative(this.root, targetAbs))
    }
    await this.#assertSafeTarget(targetAbs)
    const document = composeDocument(frontmatter, markdown)
    await writeFileAtomicCompat(targetAbs, document, { mode: 0o644 })
    if (targetAbs !== record.absPath) {
      // The new document is written; drop the old name. A concurrent delete is fine.
      await unlink(record.absPath).catch((error) => {
        if (error?.code !== 'ENOENT') throw error
      })
    }
    const info = await stat(targetAbs)
    this.docCache.delete(record.relPath)
    this.docCache.delete(targetRel)
    this.listedAt = 0
    this.bodyCache.delete(record.relPath)
    this.bodyCache.delete(targetRel)
    return {
      id: record.id,
      relPath: targetRel,
      previousRelPath: record.relPath,
      updatedAt,
      markdown,
      title,
      mtimeMs: info.mtimeMs,
    }
  }

  /** Move a document into `.trash/` (no hard delete, design §3.3). */
  async delete(id) {
    const record = await this.findById(id)
    if (record === undefined) throw new AppError(ERROR_CODES.NOT_FOUND, `knowledge document not found: ${id}`, { id })
    const trashDir = path.join(this.dir, '.trash')
    await mkdir(trashDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
    const base = path.basename(record.absPath)
    let target = path.join(trashDir, `${stamp}-${base}`)
    for (let counter = 2; counter < 1000; counter += 1) {
      try {
        await lstat(target)
      } catch {
        break
      }
      target = path.join(trashDir, `${stamp}-${counter}-${base}`)
    }
    await this.#assertSafeTarget(target)
    await rename(record.absPath, target)
    this.docCache.delete(record.relPath)
    this.listedAt = 0
    this.bodyCache.delete(record.relPath)
    return { trashedPath: slashPath(target) }
  }

  /** Case-insensitive substring search over title/tags/body (design §4.5). */
  async search(query) {
    const needle = String(query ?? '').trim().toLowerCase()
    if (needle === '') return { hits: [] }
    const records = await this.list()
    const hits = []
    for (const record of records) {
      if (hits.length >= 50) break
      let body
      try {
        body = await this.#readBody(record)
      } catch {
        continue
      }
      const titleIndex = record.title.toLowerCase().indexOf(needle)
      const tagHit = record.tags.some((tag) => tag.toLowerCase().includes(needle))
      const bodyIndex = body.toLowerCase().indexOf(needle)
      if (titleIndex < 0 && bodyIndex < 0 && !tagHit) continue
      const snippet = makeSnippet(body, bodyIndex, needle, record.title)
      hits.push({ id: record.id, title: record.title, snippet })
    }
    return { hits }
  }

  /**
   * Match one `@file` mention against this workspace's knowledge documents.
   * @param {string} raw - mention token after `@`
   * @returns {Promise<KnowledgeRecord | undefined>}
   */
  async findByMention(raw) {
    const records = await this.list()
    return matchMentionInRecords(records, raw, this.root)
  }

  /**
   * Knowledge→knowledge wiki-link graph for `map.load` / `map.delta`
   * (UX v2 spec §2). Bodies come from the same LRU that `search()` uses, so
   * repeated polls stay cheap until the document changes (`update()` /
   * `delete()` / `adopt()` drop the cached body).
   * @returns {Promise<{fromId: string, toId: string}[]>}
   */
  async knowledgeLinks() {
    const records = await this.list()
    if (records.length === 0) return []
    const bodies = new Map()
    for (const record of records) {
      try {
        bodies.set(record.id, await this.#readBody(record))
      } catch {
        bodies.set(record.id, '')
      }
    }
    return buildKnowledgeLinks(records, bodies)
  }

  /**
   * Find an already-adopted copy of one source file (adopt dedupe, spec §2).
   * @param {string} origin - workspace-relative source path
   * @param {string | undefined} sessionId - adopt's `sessionId` (already normalized)
   * @returns {Promise<KnowledgeRecord | undefined>}
   */
  async findAdopted(origin, sessionId) {
    if (typeof origin !== 'string' || origin.trim() === '') return undefined
    const key = pathKey(origin)
    if (key === '') return undefined
    const records = await this.list()
    return records.find((record) => record.origin !== undefined
      && pathKey(record.origin) === key
      && (record.source?.id ?? undefined) === sessionId)
  }

  /**
   * Adopt one already-validated Markdown file as a knowledge document
   * (UX v2 spec §2). Two shapes:
   *
   *  - `inKnowledgeDir: false` — copy the source into `<dir>/<slug>-<id8>.md`,
   *    writing a fresh frontmatter (keeping the source's `tags`) plus
   *    `origin:<source relative path>`; the original file is never moved or
   *    modified.
   *  - `inKnowledgeDir: true` — the file already lives in the knowledge
   *    directory: ensure its frontmatter (`schemaVersion/id/title/createdAt/
   *    updatedAt/source`) without touching the body; no new file is created.
   *
   * @param {{absPath: string, relPath: string, inKnowledgeDir?: boolean, source?: {kind: string, id: string, title?: string} | null, origin?: string}} options
   *   `origin` overrides the recorded source path for the copy branch (a
   *   workspace-external adopt records its absolute POSIX path); the default is
   *   `relPath` and the in-place branch keeps the document's existing origin.
   * @returns {Promise<{record: object, copied: boolean, adoptedFrom: string}>}
   */
  async adopt({ absPath, relPath, inKnowledgeDir = false, source = null, origin: originOverride } = {}) {
    if (typeof absPath !== 'string' || absPath === '') {
      throw new AppError(ERROR_CODES.INVALID, 'adopt needs an absolute file path')
    }
    if (typeof relPath !== 'string' || relPath === '') {
      throw new AppError(ERROR_CODES.INVALID, 'adopt needs a workspace-relative path')
    }
    let overrideOrigin
    if (originOverride !== undefined && originOverride !== null) {
      if (typeof originOverride !== 'string') {
        throw new AppError(ERROR_CODES.INVALID, 'adopt origin override must be a string')
      }
      overrideOrigin = normalizeOrigin(originOverride)
      if (overrideOrigin === undefined) {
        throw new AppError(ERROR_CODES.INVALID, 'adopt origin override must not be empty')
      }
    }
    await this.ensure()
    const text = await readFile(absPath, 'utf8')
    const parsed = parseDocument(text)
    const existing = isPlainObject(parsed.frontmatter) ? parsed.frontmatter : {}
    const body = parsed.body
    const now = nowIso()
    const info = await stat(absPath)
    const normalizedSource = normalizeSource(source)

    if (inKnowledgeDir === true) {
      const id = resolveKnowledgeId(parsed.frontmatter, relPath)
      const title = adoptedDocumentTitle(existing, body, relPath)
      const sourceChanged = normalizedSource !== null && (
        existing.source?.kind !== normalizedSource.kind
        || existing.source?.id !== normalizedSource.id
        || existing.source?.title !== normalizedSource.title
      )
      const existingUpdatedAt = coerceIso(existing.updatedAt, undefined)
      const updatedAt = sourceChanged || parsed.frontmatter === null || existingUpdatedAt === undefined
        ? now
        : existingUpdatedAt
      const frontmatter = {
        ...existing,
        schemaVersion: 1,
        id,
        title,
        createdAt: coerceIso(existing.createdAt, fallbackCreatedAt(info)),
        updatedAt,
        ...(normalizedSource === null ? {} : { source: normalizedSource }),
      }
      const document = composeDocument(frontmatter, body)
      let currentText = text
      if (document !== text) {
        await this.#assertSafeTarget(absPath)
        await writeFileAtomicCompat(absPath, document, { mode: 0o644 })
        currentText = document
      }
      const nextInfo = await stat(absPath)
      const record = this.#recordFromText(absPath, relPath, nextInfo, currentText)
      this.docCache.set(relPath, record)
      this.listedAt = 0
      this.#cacheBody(relPath, body)
      return {
        record: { ...record, markdown: body },
        copied: false,
        // An externally dropped file has no `origin`; report its own path.
        adoptedFrom: record.origin ?? record.relPath,
      }
    }

    const id = newKnowledgeId()
    const title = adoptedDocumentTitle(existing, body, relPath)
    const tags = normalizeTags(existing.tags)
    const origin = overrideOrigin ?? slashPath(relPath)
    const frontmatter = {
      schemaVersion: 1,
      id,
      title,
      createdAt: now,
      updatedAt: now,
      ...(normalizedSource === null ? {} : { source: normalizedSource }),
      origin,
      ...(tags.length === 0 ? {} : { tags }),
    }
    const document = composeDocument(frontmatter, body)
    const filename = await this.#uniqueFilename(slugify(title), id)
    const targetAbs = path.join(this.dir, filename)
    await this.#assertSafeTarget(targetAbs)
    await writeFileAtomicCompat(targetAbs, document, { mode: 0o644 })
    const targetInfo = await stat(targetAbs)
    const targetRel = slashPath(path.relative(this.root, targetAbs))
    const record = {
      id,
      relPath: targetRel,
      absPath: targetAbs,
      title,
      tags,
      source: normalizedSource,
      origin,
      createdAt: now,
      updatedAt: now,
      mtimeMs: targetInfo.mtimeMs,
      size: targetInfo.size,
      external: false,
      metadataError: null,
    }
    this.docCache.set(targetRel, record)
    this.listedAt = 0
    this.#cacheBody(targetRel, body)
    return { record: { ...record, markdown: body }, copied: true, adoptedFrom: origin }
  }

  /** Pick a non-colliding filename `slug-id8.md` (design §3.3: append -2, -3...). */
  async #uniqueFilename(slug, id) {
    const base = `${slug}-${id.slice(-8)}`
    for (let attempt = 1; attempt < 1000; attempt += 1) {
      const name = attempt === 1 ? `${base}.md` : `${base}-${attempt}.md`
      const candidate = path.join(this.dir, name)
      try {
        await lstat(candidate)
      } catch {
        return name
      }
    }
    throw new AppError(ERROR_CODES.INTERNAL, 'could not allocate a unique knowledge filename')
  }

  /**
   * Refuse to write through a symlink or outside the knowledge directory.
   * @param {string} target - absolute path that will be created/replaced
   */
  async #assertSafeTarget(target) {
    const resolvedDir = path.resolve(this.dir)
    const resolvedTarget = path.resolve(target)
    if (!isInside(resolvedDir, resolvedTarget)) {
      throw new AppError(ERROR_CODES.INVALID, 'knowledge path escapes the knowledge directory')
    }
    // Compare real paths on both sides. On Windows the temp/workspace parent can
    // legitimately be reached through an 8.3 short name (RUNNER~1), whose
    // realpath differs in spelling from the unresolved directory; comparing a
    // real parent with a lexical directory would reject a perfectly safe write.
    const realDir = (await realpathSafe(resolvedDir)) ?? resolvedDir
    // The knowledge directory itself must not be a symlink. This preserves the
    // original no-write-through-link guarantee while allowing benign 8.3 short
    // names on Windows.
    try {
      const dirStatus = await lstat(resolvedDir)
      if (dirStatus.isSymbolicLink()) {
        throw new AppError(ERROR_CODES.INVALID, 'refusing to use a symlinked knowledge directory')
      }
    } catch (error) {
      if (error instanceof AppError) throw error
      if (error?.code !== 'ENOENT') throw error
    }
    // The target itself must not be a symlink (never write through one).
    try {
      const status = await lstat(resolvedTarget)
      if (status.isSymbolicLink()) {
        throw new AppError(ERROR_CODES.INVALID, 'refusing to write through a symbolic link')
      }
    } catch (error) {
      if (error instanceof AppError) throw error
      if (error?.code !== 'ENOENT') throw error
    }
    // The parent directory must really be the knowledge directory (or below it).
    const parent = path.dirname(resolvedTarget)
    try {
      const realParent = await realpathSafe(parent)
      if (realParent !== undefined && !isInside(realDir, realParent)) {
        throw new AppError(ERROR_CODES.INVALID, 'knowledge path escapes the knowledge directory (symlinked parent)')
      }
    } catch (error) {
      if (error instanceof AppError) throw error
      if (error?.code !== 'ENOENT') throw error
    }
  }
}

/** `realpath` that returns undefined instead of throwing for missing paths. */
async function realpathSafe(target) {
  try {
    return await realpath(target)
  } catch {
    return undefined
  }
}

/** Read the first `bytes` bytes of a file as UTF-8 text. */
async function readPrefix(absPath, bytes) {
  const handle = await open(absPath, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Build a ±80 character snippet around the first match. */
export function makeSnippet(body, bodyIndex, needle, fallbackTitle = '') {
  const text = String(body ?? '')
  if (text.trim() === '') return fallbackTitle
  const index = bodyIndex >= 0 ? Math.min(bodyIndex, Math.max(0, text.length - 1)) : 0
  const start = Math.max(0, index - 80)
  const end = Math.min(text.length, index + needle.length + 80)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).replace(/\s+/gu, ' ').trim()}${suffix}`
}

/** Validate a document title coming from RPC input. */
export function validateTitle(value) {
  if (typeof value !== 'string') throw new AppError(ERROR_CODES.INVALID, 'knowledge title must be a string')
  const title = value.trim()
  if (title === '') throw new AppError(ERROR_CODES.INVALID, 'knowledge title must not be empty')
  if (title.length > MAX_TITLE_CHARS) throw new AppError(ERROR_CODES.INVALID, `knowledge title is longer than ${MAX_TITLE_CHARS} characters`)
  return title
}

/** Validate a Markdown body coming from RPC input (2 MiB cap). */
export function validateMarkdown(value) {
  if (typeof value !== 'string') throw new AppError(ERROR_CODES.INVALID, 'knowledge markdown must be a string')
  if (value.length > 2 * 1024 * 1024) throw new AppError(ERROR_CODES.INVALID, 'knowledge markdown is too large')
  return value
}

/**
 * Public knowledge-list projection used by `map.load` / `map.delta`.
 *
 * `source` is the provenance recorded in the document frontmatter
 * (`{kind:'session'|'knowledge', id, title?}`) and drives the `knowledge` edge
 * client-side. Markdown files that were dropped into the knowledge directory
 * by hand have no frontmatter yet and therefore no provenance, so they are
 * projected as `source: null`; clients must treat that as "no knowledge edge,
 * attach the node to the workspace root" (docs/reference.md is unchanged).
 */
export function toKnowledgeListItem(record) {
  return {
    id: record.id,
    title: record.title,
    path: record.relPath,
    tags: record.tags,
    source: record.source,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}
