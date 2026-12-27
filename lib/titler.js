/**
 * Child-session titler (see docs/usage.md#fork-titles-and-lineage).
 *
 * Fork children inherit their parent's title (and the native first-prompt title
 * provider deliberately never runs for forks), so this module takes over two
 * phases:
 *
 *  - phase A (`registerChild`): build the distinguishable default title
 *    `{parent}的子会话 {time}` and persist a *pending* record so the first
 *    human message of that child can later be summarized;
 *  - phase B (`maybeApplyFirstMessage`): on the child's first direct human
 *    `user/message`, summarize it with `ctx.llm.stream` and write the title
 *    through the native `sessionTitle.rename(session, title)` service (exactly
 *    equivalent to a manual rename, so it pins the title).
 *
 * Every dependency is resolved softly through `ctx.get(...)`: a missing
 * `sessions`/`sessionTitle`/`llm` service must never throw into the native
 * `session/event` dispatch chain. When the native rename is unavailable the
 * produced title is parked on the pending record as `readyTitle` and handed to
 * the client through `map.delta.titleUpdates`.
 *
 * Pending records live in `$DSH_HOME/session-map/pending-titles.json`
 * (atomic write + `.bak`, 7-day TTL) so a plugin restart still titles the child
 * on its next message.
 */

import { copyFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeFileAtomicCompat, ensureDir } from './atomic.js'
import { AppError, ERROR_CODES } from './errors.js'
import { isPlainObject } from './util.js'
import { headerInWorkspace } from './paths.js'
import { resolveModel } from './summarizer.js'

/** Default template; `{time}` = local `YYYY-MM-DD HH:mm:ss`. */
export const DEFAULT_CHILD_TITLE_TEMPLATE = '{parent}的子会话 {time}'

/** Whole default-title byte budget (native `maxTitleBytes` is 80; keep slack). */
export const CHILD_TITLE_MAX_BYTES = 78

/**
 * Upper bound of same-workspace session titles read when disambiguating a new
 * default title.
 *
 * @deprecated Kept for the (removed) persisted-log scan. De-duplication now uses
 * the Client's own session snapshot plus live titles — see
 * See docs/usage.md#fork-titles-and-lineage for the title behavior.
 */
export const MAX_TITLE_SCAN_SESSIONS = 100

/** Max titles the Client may hand over for default-title de-duplication. */
export const MAX_KNOWN_TITLES = 2000

/** Per-title character cap for a Client-supplied known title. */
export const MAX_KNOWN_TITLE_CHARS = 200

/** Byte cap for the generated / fallback auto title (native limit). */
export const AUTO_TITLE_MAX_BYTES = 80

/** Template length cap (characters). */
export const MAX_TEMPLATE_CHARS = 300

/** Characters of the first message fed to the model. */
export const FIRST_MESSAGE_MAX_CHARS = 4000

/** Deterministic fallback mirrors the native `fallbackMaxWords` setting. */
export const FALLBACK_MAX_WORDS = 5

/** Deterministic fallback byte cap mirrors native `fallbackMaxBytes`. */
export const FALLBACK_MAX_BYTES = 40

/** Per-attempt model timeout for one title generation. */
export const TITLE_LLM_TIMEOUT_MS = 15_000

/** Model attempts per first message (initial + 1 retry). */
export const TITLE_LLM_MAX_ATTEMPTS = 2

/** Output-token ceiling for the title call (a bound, not a target length). */
export const TITLE_MAX_TOKENS = 512

/** Pending file schema version. */
export const PENDING_TITLES_SCHEMA_VERSION = 1

/** Pending record TTL (design §2: 7 days). */
export const PENDING_TITLES_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** System prompt: one short Chinese title, nothing else. */
export const TITLE_SYSTEM_PROMPT = [
  '你是会话标题助手。把用户的第一句话概括成一个简洁的中文会话标题。',
  '要求：不超过 16 个汉字；只输出标题本身，不要引号、标点、编号、前缀或任何解释。',
].join('\n')

/** Non-whitespace C0/C1 control characters (native normalization subset). */
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu

/** Directional/invisible controls that can make a displayed title deceptive. */
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu

/** Leading/trailing quote and bracket pairs models like to add. */
const WRAPPING_QUOTES = /^["'`“”‘’「」『』《》【】]+|["'`“”‘’「」『』《》【】]+$/gu

/** Sentence punctuation stripped from a generated title tail. */
const TRAILING_PUNCTUATION = /[。．.，,、；;：:！!？?…~～\s]+$/gu

/** Title-ish prefixes a model may prepend (`标题：…`). */
const TITLE_PREFIX = /^(?:会话标题|标题|title)\s*[:：]\s*/iu

/** Characters of an id we accept. */
const MAX_ID_CHARS = 256

/** Parent-title characters retained on a pending record (debug surface only). */
const MAX_PARENT_TITLE_CHARS = 500

/** UTF-8 byte length of a string. */
export function utf8ByteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8')
}

/**
 * Truncate a string to a UTF-8 byte budget without splitting a code point.
 * @param {string} input
 * @param {number} maxBytes
 * @returns {string}
 */
export function truncateUtf8(input, maxBytes) {
  const source = String(input ?? '')
  const budget = Math.max(0, Math.floor(Number(maxBytes) || 0))
  if (utf8ByteLength(source) <= budget) return source
  let used = 0
  let output = ''
  for (const character of source) {
    const bytes = utf8ByteLength(character)
    if (used + bytes > budget) break
    output += character
    used += bytes
  }
  return output
}

/**
 * Remove terminal/invisible controls and collapse every run of whitespace into
 * one space (same visible result as the native `cleanTitleText`).
 * @param {unknown} input
 * @returns {string}
 */
export function cleanTitleText(input) {
  return String(input ?? '')
    .replace(CONTROL_CHARACTER, '')
    .replace(DIRECTIONAL_CONTROL, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** Format a local-time `YYYY-MM-DD HH:mm:ss` stamp (second precision). */
export function formatLocalTime(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return formatLocalTime(new Date())
  const pad = (part) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Validate a `childTitleTemplate` value.
 *
 * A usable template must be a single line carrying `{time}` (otherwise two
 * children forked in the same place would be indistinguishable) and may carry
 * `{parent}` at most once; any other `{...}` placeholder is rejected.
 * @param {unknown} template
 * @returns {boolean}
 */
export function isValidChildTitleTemplate(template) {
  if (typeof template !== 'string') return false
  const text = template.trim()
  if (text === '' || text.length > MAX_TEMPLATE_CHARS) return false
  if (/[\r\n]/u.test(text)) return false
  if (cleanTitleText(text) !== text) return false // control/invisible characters
  if (!text.includes('{time}')) return false
  const placeholders = text.match(/\{parent\}/gu) ?? []
  if (placeholders.length > 1) return false
  const rest = text.replaceAll('{parent}', '').replaceAll('{time}', '')
  return !/[{}]/u.test(rest)
}

/** Resolve a configured template, falling back to the default when invalid. */
export function resolveChildTitleTemplate(template) {
  return isValidChildTitleTemplate(template) ? template.trim() : DEFAULT_CHILD_TITLE_TEMPLATE
}

/**
 * Build the phase-A default title.
 *
 * The whole string is kept within `maxBytes` (default
 * {@link CHILD_TITLE_MAX_BYTES}); the parent title absorbs the remaining
 * budget (truncated on a code-point boundary). An empty parent drops
 * `{parent}` (and a directly following `的`, so the default template degrades
 * to `子会话 YYYY-MM-DD HH:mm:ss` instead of `的子会话 …`).
 *
 * @param {{parentTitle?: unknown, template?: unknown, now?: Date|number, maxBytes?: number}} input
 * @returns {string}
 */
export function buildChildTitle({ parentTitle, template, now = new Date(), maxBytes = CHILD_TITLE_MAX_BYTES } = {}) {
  const budget = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : CHILD_TITLE_MAX_BYTES
  const resolvedTemplate = resolveChildTitleTemplate(template)
  const time = formatLocalTime(now)
  const withTime = resolvedTemplate.replaceAll('{time}', time)
  const parent = cleanTitleText(parentTitle)

  if (!withTime.includes('{parent}')) {
    return truncateUtf8(cleanTitleText(withTime), budget)
  }

  if (parent === '') {
    const withoutParent = withTime.replace('{parent}的', '').replace('{parent}', '')
    return truncateUtf8(cleanTitleText(withoutParent), budget)
  }

  const outsideBytes = utf8ByteLength(withTime) - utf8ByteLength('{parent}')
  const parentBudget = Math.max(0, budget - outsideBytes)
  const composed = withTime.replace('{parent}', truncateUtf8(parent, parentBudget))
  return truncateUtf8(cleanTitleText(composed), budget)
}

/**
 * Build a default title that does not collide with an existing title.
 *
 * Second-precision timestamps already distinguish normal use; when two forks
 * still land in the same second (same parent title), append ` #2`, ` #3`, … to
 * the timestamp tail while keeping the whole string within `maxBytes`.
 * @param {{parentTitle?: unknown, template?: unknown, now?: Date|number, existingTitles?: Iterable<string>, maxBytes?: number}} input
 * @returns {string}
 */
export function makeUniqueChildTitle({
  parentTitle,
  template,
  now = new Date(),
  existingTitles,
  maxBytes = CHILD_TITLE_MAX_BYTES,
} = {}) {
  const budget = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : CHILD_TITLE_MAX_BYTES
  const used = existingTitles instanceof Set
    ? existingTitles
    : new Set(Array.isArray(existingTitles) ? existingTitles : existingTitles === undefined ? [] : [...existingTitles])
  const base = buildChildTitle({ parentTitle, template, now, maxBytes: budget })
  if (!used.has(base)) return base
  for (let index = 2; index <= 99; index += 1) {
    const suffix = ` #${index}`
    const suffixBytes = utf8ByteLength(suffix)
    if (suffixBytes >= budget) break
    const candidate = `${buildChildTitle({ parentTitle, template, now, maxBytes: budget - suffixBytes })}${suffix}`
    if (!used.has(candidate)) return candidate
  }
  // Practically unreachable (100 identical forks in the same second): keep the
  // byte budget instead of appending a suffix over it.
  return base
}

/**
 * Normalize one model-produced title: one line, no wrapping quotes/markdown/
 * sentence punctuation, no controls, at most {@link AUTO_TITLE_MAX_BYTES}.
 * @param {unknown} raw
 * @returns {string} empty when nothing visible remains
 */
export function normalizeGeneratedTitle(raw) {
  const lines = String(raw ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  let text = lines[0] ?? ''
  text = text.replace(/^#{1,6}\s*/u, '').replace(TITLE_PREFIX, '')
  // Two passes so `“标题”。` (punctuation outside the closing quote) is fully
  // unwrapped: pass 1 strips the leading quote + punctuation, pass 2 the tail.
  for (let pass = 0; pass < 2; pass += 1) {
    text = text.replace(WRAPPING_QUOTES, '').replace(TRAILING_PUNCTUATION, '')
  }
  text = cleanTitleText(text)
  if (text === '') return ''
  return truncateUtf8(text, AUTO_TITLE_MAX_BYTES).trimEnd()
}

/**
 * Deterministic fallback mirroring the native `fallbackSessionTitle`
 * (first 5 whitespace-separated words, then 40 UTF-8 bytes). Chinese prose has
 * no spaces, so it degrades to a 40-byte prefix, i.e. a character truncation.
 * @param {unknown} text
 * @returns {string}
 */
export function fallbackTitleFromMessage(text) {
  const cleaned = cleanTitleText(text)
  if (cleaned === '') return ''
  const words = cleaned.split(' ').filter((word) => word !== '').slice(0, FALLBACK_MAX_WORDS).join(' ')
  return truncateUtf8(words, FALLBACK_MAX_BYTES).trimEnd()
}

/**
 * Extract readable text from a `user/message` payload.
 *
 * Only `text` blocks contribute prose (reasoning/tool blocks are not the
 * user's words), but `file` blocks keep their `@label`-style readable mention
 * so a message that is mostly an attachment still yields a usable title.
 * @param {{content?: unknown}} messageLike
 * @returns {string} at most {@link FIRST_MESSAGE_MAX_CHARS} characters
 */
export function extractUserMessageText(messageLike, { maxChars = FIRST_MESSAGE_MAX_CHARS } = {}) {
  const content = Array.isArray(messageLike?.content) ? messageLike.content : []
  const parts = []
  for (const block of content) {
    if (!isPlainObject(block)) continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      parts.push(block.text)
      continue
    }
    if (block.type === 'file') {
      const name = block.name ?? block.attachment?.name
      if (typeof name === 'string' && name !== '') parts.push(`@${name}`)
    }
  }
  return parts.join('\n').trim().slice(0, maxChars)
}

/** Coerce one stored pending record; returns undefined when unusable. */
export function normalizePendingRecord(value, fallbackId) {
  if (!isPlainObject(value)) return undefined
  const childId = typeof value.childId === 'string' && value.childId !== '' ? value.childId : fallbackId
  if (typeof childId !== 'string' || childId === '' || childId.length > MAX_ID_CHARS) return undefined
  const parentId = typeof value.parentId === 'string' ? value.parentId : ''
  if (parentId === '') return undefined
  const defaultTitle = typeof value.defaultTitle === 'string' ? value.defaultTitle : ''
  const workspaceKey = typeof value.workspaceKey === 'string' ? value.workspaceKey : ''
  const createdAt = Number(value.createdAt)
  if (!Number.isFinite(createdAt) || createdAt <= 0) return undefined
  const record = {
    childId,
    parentId,
    parentTitle: cleanTitleText(value.parentTitle).slice(0, MAX_PARENT_TITLE_CHARS),
    defaultTitle,
    workspaceKey,
    createdAt: Math.floor(createdAt),
    consumed: value.consumed === true,
  }
  const readyTitle = normalizeGeneratedTitle(value.readyTitle)
  if (readyTitle !== '') record.readyTitle = readyTitle
  const seedSeq = Number(value.seedSeq)
  if (Number.isFinite(seedSeq) && seedSeq >= 0) record.seedSeq = Math.floor(seedSeq)
  return record
}

/**
 * Pending-title persistence: an in-memory map plus
 * `$DSH_HOME/session-map/pending-titles.json` (atomic write, previous
 * generation kept as `.bak`, 7-day TTL sweep on load).
 */
export class PendingTitleStore {
  /**
   * @param {{homeDir: string, ttlMs?: number, now?: () => number, writeFileAtomic?: typeof writeFileAtomicCompat}} options
   */
  constructor({ homeDir, ttlMs = PENDING_TITLES_TTL_MS, now = () => Date.now(), writeFileAtomic = writeFileAtomicCompat } = {}) {
    if (typeof homeDir !== 'string' || homeDir === '') {
      throw new AppError(ERROR_CODES.INTERNAL, 'PendingTitleStore needs a resolved DSH home directory')
    }
    this.dir = path.join(homeDir, 'session-map')
    this.file = path.join(this.dir, 'pending-titles.json')
    this.backupFile = path.join(this.dir, 'pending-titles.bak.json')
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : PENDING_TITLES_TTL_MS
    this.now = now
    this.writeFileAtomic = writeFileAtomic
    /** @type {Map<string, object>} childId -> record */
    this.items = new Map()
    this.loading = undefined
    this.writing = undefined
    this.dirty = false
    this.disposed = false
  }

  /** Load once from disk (falls back to `.bak`), sweeping expired records. */
  async load() {
    if (this.loading !== undefined) return this.loading
    this.loading = (async () => {
      let parsed
      for (const file of [this.file, this.backupFile]) {
        try {
          const raw = await readFile(file, 'utf8')
          const candidate = JSON.parse(raw)
          if (isPlainObject(candidate)) {
            parsed = candidate
            break
          }
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            console.warn('[dsh-session-mapper] pending-titles.json unreadable, trying next candidate:', error instanceof Error ? error.message : error)
          }
        }
      }
      if (parsed !== undefined) {
        const version = Number(parsed.schemaVersion)
        const items = isPlainObject(parsed.items) ? parsed.items : {}
        if (!Number.isFinite(version) || version <= PENDING_TITLES_SCHEMA_VERSION) {
          for (const [childId, value] of Object.entries(items)) {
            const record = normalizePendingRecord(value, childId)
            if (record === undefined) continue
            // A consumed record without a delivered title means the previous
            // process died between claiming and renaming. Re-arm it: the next
            // human message re-checks the live title first, so a rename that
            // did land is still respected (and just clears the record).
            if (record.consumed === true && record.readyTitle === undefined) record.consumed = false
            this.items.set(childId, record)
          }
        } else {
          console.warn(`[dsh-session-mapper] pending-titles.json schema v${version} is newer than this plugin; ignoring it`)
        }
      }
      const swept = this.sweep()
      if (swept > 0) this.schedulePersist()
      return this
    })()
    return this.loading
  }

  get(childId) {
    return this.items.get(childId)
  }

  set(record) {
    this.items.set(record.childId, record)
    this.schedulePersist()
    return record
  }

  delete(childId) {
    const deleted = this.items.delete(childId)
    if (deleted) this.schedulePersist()
    return deleted
  }

  /** All records (copies), newest first; optionally one workspace only. */
  list(workspaceKey) {
    const all = [...this.items.values()]
      .filter((record) => workspaceKey === undefined || record.workspaceKey === workspaceKey)
      .sort((left, right) => right.createdAt - left.createdAt)
    return all.map((record) => ({ ...record }))
  }

  /** Drop expired records; returns how many were removed. */
  sweep() {
    const now = this.now()
    let removed = 0
    for (const [childId, record] of this.items) {
      if (now - record.createdAt > this.ttlMs) {
        this.items.delete(childId)
        removed += 1
      }
    }
    return removed
  }

  /**
   * Collect and clear `readyTitle` records (client-side fallback delivery).
   * @param {string} [workspaceKey]
   * @returns {Array<{sessionId: string, title: string}>}
   */
  takeReady(workspaceKey) {
    const updates = []
    for (const [childId, record] of this.items) {
      if (typeof record.readyTitle !== 'string' || record.readyTitle === '') continue
      if (workspaceKey !== undefined && record.workspaceKey !== workspaceKey) continue
      updates.push({ sessionId: childId, title: record.readyTitle })
      this.items.delete(childId)
    }
    if (updates.length > 0) this.schedulePersist()
    return updates
  }

  /** Schedule a coalesced atomic persist of the whole map. */
  schedulePersist() {
    if (this.disposed) return
    this.dirty = true
    if (this.writing !== undefined) return
    this.writing = (async () => {
      while (this.dirty) {
        this.dirty = false
        try {
          await this.#persistNow()
        } catch (error) {
          // ENOENT means the pending directory itself was removed (plugin home
          // cleanup / test-directory teardown); nothing can be persisted then.
          if (error?.code !== 'ENOENT') {
            console.warn('[dsh-session-mapper] failed to persist pending-titles.json:', error instanceof Error ? error.message : error)
          }
        }
      }
    })().finally(() => {
      this.writing = undefined
      // A mutation may land between the loop's last check and this callback;
      // never let that write get stranded.
      if (this.dirty && !this.disposed) this.schedulePersist()
    })
  }

  /** Await every scheduled write (plugin unload / RPC response ordering). */
  async flush() {
    while (this.writing !== undefined) await this.writing
    if (this.dirty) {
      this.schedulePersist()
      while (this.writing !== undefined) await this.writing
    }
  }

  async #persistNow() {
    const data = {
      schemaVersion: PENDING_TITLES_SCHEMA_VERSION,
      updatedAt: this.now(),
      items: Object.fromEntries([...this.items].map(([childId, record]) => [childId, { ...record }])),
    }
    await ensureDir(this.dir)
    try {
      await copyFile(this.file, this.backupFile)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        console.warn('[dsh-session-mapper] could not refresh pending-titles.bak.json:', error instanceof Error ? error.message : error)
      }
    }
    await this.writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  }

  /** Stop accepting writes and release the map (call `flush()` first). */
  dispose() {
    this.disposed = true
    this.dirty = false
    this.items.clear()
  }
}

/** Read one id field, throwing a business `E_INVALID` when malformed. */
function requireId(value, key) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AppError(ERROR_CODES.INVALID, `${key} must be a non-empty string`)
  }
  const trimmed = value.trim()
  if (trimmed.length > MAX_ID_CHARS) throw new AppError(ERROR_CODES.INVALID, `${key} is too long (max ${MAX_ID_CHARS})`)
  return trimmed
}

/**
 * Normalize the Client-supplied title list used for default-title de-duplication.
 *
 * The Client owns the full session snapshot, so handing its visible titles over
 * removes the need for the Host to replay session logs (docs/usage.md#fork-titles-and-lineage
 * §2 "修订 B"). Malformed entries are ignored rather than rejected: a missing title
 * list only weakens the ` #n` suffix, never the fork.
 * @param {unknown} value
 * @returns {string[]} unique, trimmed titles (bounded)
 */
export function normalizeKnownTitles(value) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const title = raw.trim()
    if (title === '' || title.length > MAX_KNOWN_TITLE_CHARS) continue
    if (seen.has(title)) continue
    seen.add(title)
    out.push(title)
    if (out.length >= MAX_KNOWN_TITLES) break
  }
  return out
}

/** Coerce `forkedAt` (epoch ms, epoch seconds or date string) to milliseconds. */
function toTimestamp(value, fallback) {  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Anything below ~1973 in milliseconds is far more likely a seconds stamp.
    return Math.floor(value < 1e11 ? value * 1000 : value)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

/**
 * Phase A + phase B orchestration for one plugin runtime.
 *
 * All state is per-instance; `registerChild` validates the workspace allowlist
 * through `runtime.workspaceResolver` (the same resolver the RPC layer uses).
 */
export class ChildTitler {
  /**
   * @param {object} runtime - SessionMapRuntime (uses `ctx`, `homeDir`, `settings`, `workspaceResolver`)
   * @param {{homeDir?: string, now?: () => number, store?: PendingTitleStore, writeFileAtomic?: Function}} [options]
   */
  constructor(runtime, options = {}) {
    this.runtime = runtime
    this.ctx = runtime?.ctx
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    const homeDir = options.homeDir ?? runtime?.homeDir
    this.store = options.store ?? new PendingTitleStore({
      homeDir,
      now: this.now,
      ...(typeof options.writeFileAtomic === 'function' ? { writeFileAtomic: options.writeFileAtomic } : {}),
    })
    /** @type {Set<AbortController>} in-flight title LLM calls */
    this.active = new Set()
    /** @type {Set<string>} childIds currently being processed */
    this.inFlight = new Set()
    /**
     * Default titles handed out by this instance. The pending store plus the
     * session scan already covers persisted records, but two *concurrent*
     * `registerChild` calls can both finish their async scan before either one
     * writes; reserving the generated title synchronously closes that window.
     * @type {Set<string>}
     */
    this.reservedTitles = new Set()
    this.disposed = false
  }

  /** Load the pending file (idempotent) before reading/writing records. */
  async ensureLoaded() {
    await this.store.load()
    return this
  }

  /** Current settings snapshot (never throws). */
  settingsSnapshot() {
    try {
      return this.runtime?.settings?.get?.() ?? {}
    } catch {
      return {}
    }
  }

  /** Effective (validated) child-title template. */
  template() {
    return resolveChildTitleTemplate(this.settingsSnapshot().childTitleTemplate)
  }

  /** Whether phase B may run (`autoTitleFromFirstMessage` setting). */
  autoTitleEnabled() {
    return this.settingsSnapshot().autoTitleFromFirstMessage !== false
  }

  /**
   * Phase A: build + persist the default title for a freshly forked child.
   *
   * @param {{workspaceRoot?: string, childId?: string, parentId?: string, parentTitle?: string, forkedAt?: unknown, knownTitles?: unknown}} input
   * @returns {Promise<{defaultTitle: string, template: string}>}
   */
  async registerChild(input = {}) {
    if (this.disposed) throw new AppError(ERROR_CODES.INTERNAL, 'titler is disposed')
    await this.ensureLoaded()
    const workspaceRoot = input.workspaceRoot
    if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') {
      throw new AppError(ERROR_CODES.INVALID, 'workspaceRoot must be a non-empty string')
    }
    const childId = requireId(input.childId, 'childId')
    const parentId = requireId(input.parentId, 'parentId')
    const parentTitle = typeof input.parentTitle === 'string' ? input.parentTitle.slice(0, 2000) : ''
    const knownTitles = normalizeKnownTitles(input.knownTitles)
    const info = await this.runtime.workspaceResolver.resolve(workspaceRoot)
    const createdAt = this.now()
    const template = this.template()
    const forkedAt = toTimestamp(input.forkedAt, createdAt)
    const previous = this.store.get(childId)
    // Disambiguate against titles already present in this workspace and against
    // sibling pending records (same-second forks would otherwise get identical
    // default titles). A re-registration of the same child keeps its title.
    let defaultTitle = previous?.defaultTitle
    if (typeof defaultTitle !== 'string' || defaultTitle === '') {
      const existingTitles = await this.#existingWorkspaceTitles(info.root, knownTitles)
      for (const pending of this.store.list(info.key)) {
        if (pending.childId !== childId) existingTitles.add(pending.defaultTitle)
      }
      for (const reserved of this.reservedTitles) existingTitles.add(reserved)
      defaultTitle = makeUniqueChildTitle({
        parentTitle,
        template,
        now: new Date(forkedAt),
        existingTitles,
      })
      this.#reserveTitle(defaultTitle)
    }
    const record = {
      childId,
      parentId,
      parentTitle: cleanTitleText(parentTitle).slice(0, MAX_PARENT_TITLE_CHARS),
      defaultTitle,
      workspaceKey: info.key,
      createdAt,
      consumed: false,
    }
    if (previous?.consumed === true) {
      // Idempotent re-registration must not resurrect phase B for a child that
      // was already titled (or manually renamed) once.
      record.consumed = true
      if (typeof previous.readyTitle === 'string' && previous.readyTitle !== '') record.readyTitle = previous.readyTitle
    }
    const seedSeq = this.#seedWatermark(childId)
    if (seedSeq !== undefined) record.seedSeq = seedSeq
    this.store.set(record)
    try {
      await this.store.flush()
    } catch (error) {
      console.warn('[dsh-session-mapper] could not persist pending title immediately:', error instanceof Error ? error.message : error)
    }
    return { defaultTitle, template }
  }

  /**
   * Phase B listener hook, called synchronously from the shared
   * `session/event` listener. It never throws and never rejects; all work is
   * guarded so a titler bug can never disturb the native session write path.
   *
   * @param {{id?: string, header?: {id?: string}, seq?: number, inheritedEventCount?: number}} session
   * @param {{type?: string, seq?: number, data?: {source?: {kind?: string}, content?: unknown}}} event
   * @returns {Promise<boolean>} whether a title was applied/handed off
   */
  maybeApplyFirstMessage(session, event) {
    let run
    let childId
    try {
      if (this.disposed) return Promise.resolve(false)
      if (!isPlainObject(event) || event.type !== 'user/message') return Promise.resolve(false)
      const data = event.data
      if (!isPlainObject(data) || data.source?.kind !== 'user') return Promise.resolve(false)
      childId = this.#sessionId(session)
      if (childId === undefined) return Promise.resolve(false)
      if (this.inFlight.has(childId)) return Promise.resolve(false)
      this.inFlight.add(childId)
      run = this.#handleFirstMessage(session, childId, event, data)
    } catch (error) {
      this.#warn('first-message title check failed:', error)
      if (childId !== undefined) this.inFlight.delete(childId)
      return Promise.resolve(false)
    }
    return Promise.resolve(run)
      .catch((error) => {
        this.#warn('first-message title generation failed:', error)
        return false
      })
      .finally(() => {
        if (childId !== undefined) this.inFlight.delete(childId)
      })
  }

  /** `title.pending` value items (debug/acceptance; no workspace filter when omitted). */
  async pendingItems({ workspaceKey } = {}) {
    await this.ensureLoaded()
    return this.store.list(workspaceKey).map((record) => ({
      childId: record.childId,
      parentId: record.parentId,
      defaultTitle: record.defaultTitle,
      createdAt: record.createdAt,
      ...(typeof record.readyTitle === 'string' && record.readyTitle !== '' ? { readyTitle: record.readyTitle } : {}),
    }))
  }

  /**
   * Collect `readyTitle` fallbacks for `map.delta.titleUpdates` and clear them.
   * @param {string} [workspaceKey]
   * @returns {Promise<Array<{sessionId: string, title: string}>>}
   */
  async takeReadyTitles(workspaceKey) {
    await this.ensureLoaded()
    const updates = this.store.takeReady(workspaceKey)
    if (updates.length > 0) {
      try {
        await this.store.flush()
      } catch {
        // The next delta retries; delivery is a fallback path only.
      }
    }
    return updates
  }

  /** Abort in-flight model calls and flush the pending file (plugin unload). */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const controller of this.active) {
      try {
        controller.abort()
      } catch {
        // ignore
      }
    }
    this.active.clear()
    this.inFlight.clear()
    this.reservedTitles.clear()
    // Flush first so the last consumed/readyTitle state is durable, then stop
    // accepting writes (the store is not needed after plugin unload).
    void this.store
      .flush()
      .catch(() => {})
      .finally(() => {
        try {
          this.store.dispose()
        } catch {
          // ignore
        }
      })
  }

  /** Async body of phase B (after the synchronous admission checks). */
  async #handleFirstMessage(session, childId, event, data) {
    await this.ensureLoaded()
    const pending = this.store.get(childId)
    if (pending === undefined || pending.consumed === true) return false
    if (!this.#isOwnEvent(session, childId, event, pending)) return false

    // Claim the record synchronously relative to this event *before* any model
    // await, so a replayed/duplicated event can never generate a second title.
    pending.consumed = true
    this.store.set(pending)

    if (!this.autoTitleEnabled()) {
      this.store.delete(childId)
      await this.store.flush()
      return false
    }

    const currentTitle = this.#currentTitle(session, childId)
    if (
      typeof currentTitle === 'string' &&
      currentTitle !== pending.defaultTitle &&
      currentTitle !== pending.parentTitle
    ) {
      // The user (or the client) already chose a different title: respect it.
      this.store.delete(childId)
      await this.store.flush()
      return false
    }

    const text = extractUserMessageText(data)
    let title = ''
    if (text !== '') {
      try {
        title = await this.#generateTitle(childId, text)
      } catch (error) {
        this.#warn(`title generation failed for ${childId}:`, error)
      }
    }
    if (title === '') title = fallbackTitleFromMessage(text)
    if (title === '') {
      // Nothing usable: keep the phase-A default title.
      this.store.delete(childId)
      await this.store.flush()
      return false
    }

    if (this.#rename(session, childId, title)) {
      this.store.delete(childId)
      await this.store.flush()
      return true
    }

    // Native rename path unavailable: park the title for the client to apply
    // through `map.delta.titleUpdates`.
    pending.consumed = true
    pending.readyTitle = title
    this.store.set(pending)
    await this.store.flush()
    return true
  }

  /** Whether the event belongs to this child (not an inherited parent seed). */
  #isOwnEvent(session, childId, event, pending) {
    const seq = Number(event?.seq)
    if (!Number.isFinite(seq)) return true
    let watermark = Number.isFinite(pending.seedSeq) ? pending.seedSeq : undefined
    if (watermark === undefined) watermark = this.#inheritedWatermark(session, childId)
    return watermark === undefined || seq >= watermark
  }

  /**
   * Collect native titles already present in one workspace.
   *
   * Two **cheap** sources only (docs/usage.md#fork-titles-and-lineage "修订 B"):
   *  - the titles the Client already holds in its session snapshot (`knownTitles`,
   *    the authoritative list — it is what the user sees);
   *  - live sessions, whose title folds straight from the in-memory live log.
   *
   * The former implementation also replayed up to {@link MAX_TITLE_SCAN_SESSIONS}
   * persisted session logs through `sessionQuery.readTitleSnapshots()` merely to
   * disambiguate a second-precision timestamp suffix; on a 100-session workspace
   * that measured 4.4–4.7 s per fork and is gone.
   *
   * Everything is soft: a missing/failing source simply yields fewer known titles.
   * @param {string} workspaceRoot
   * @param {Iterable<string>} [knownTitles] titles supplied by the Client
   * @returns {Promise<Set<string>>}
   */
  async #existingWorkspaceTitles(workspaceRoot, knownTitles = []) {
    const titles = new Set()
    // (a) Client snapshot titles: free, complete for what the user can see.
    for (const title of knownTitles) {
      if (typeof title === 'string' && title !== '') titles.add(title)
    }
    // (b) live sessions: authoritative for very recent forks.
    try {
      const sessions = this.ctx?.get?.('sessions')
      const sessionTitle = this.ctx?.get?.('sessionTitle')
      const list = sessions?.list?.()
      for (const session of Array.isArray(list) ? list : []) {
        if (!headerInWorkspace(this.ctx, session?.header, workspaceRoot)) continue
        try {
          const snapshot = sessionTitle?.get?.(session)
          if (typeof snapshot?.title === 'string' && snapshot.title !== '') titles.add(snapshot.title)
        } catch {
          // A single unreadable live title must not abort the fork step.
        }
      }
    } catch (error) {
      this.#warn('live title scan failed:', error)
    }
    return titles
  }

  /** Remember one generated default title (bounded; only recent ones matter). */
  #reserveTitle(title) {
    if (typeof title !== 'string' || title === '') return
    this.reservedTitles.add(title)
    while (this.reservedTitles.size > 1000) {
      const oldest = this.reservedTitles.values().next().value
      this.reservedTitles.delete(oldest)
    }
  }

  /** Fork seed cut (parent events below it must never count as the first message). */
  #inheritedWatermark(session, childId) {
    const candidates = [session, this.#liveSession(childId)]
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === null) continue
      const inherited = Number(candidate.inheritedEventCount)
      if (Number.isFinite(inherited) && inherited >= 0) return Math.floor(inherited)
    }
    return undefined
  }

  /** Live session sequence length at registration time (next appended seq). */
  #seedWatermark(childId) {
    try {
      const live = this.#liveSession(childId)
      if (live === undefined) return undefined
      const seq = Number(live.seq)
      if (Number.isFinite(seq) && seq >= 0) return Math.floor(seq)
      const inherited = Number(live.inheritedEventCount)
      if (Number.isFinite(inherited) && inherited >= 0) return Math.floor(inherited)
      return undefined
    } catch {
      return undefined
    }
  }

  /** Read the live session for a child id (soft dependency). */
  #liveSession(childId) {
    try {
      const sessions = this.ctx?.get?.('sessions')
      if (sessions === undefined || typeof sessions.get !== 'function') return undefined
      return sessions.get(childId) ?? undefined
    } catch {
      return undefined
    }
  }

  /** Current native title (undefined when no title event / service missing). */
  #currentTitle(session, childId) {
    try {
      const service = this.ctx?.get?.('sessionTitle')
      if (service === undefined || typeof service.get !== 'function') return undefined
      const live = this.#liveSession(childId) ?? session
      if (live === undefined) return undefined
      const snapshot = service.get(live)
      return typeof snapshot?.title === 'string' ? snapshot.title : undefined
    } catch {
      return undefined
    }
  }

  /** Append the native `session/title` event (equivalent to a manual rename). */
  #rename(session, childId, title) {
    try {
      const service = this.ctx?.get?.('sessionTitle')
      if (service === undefined || typeof service.rename !== 'function') return false
      const live = this.#liveSession(childId) ?? session
      if (live === undefined || typeof live.id !== 'string' || live.id === '') return false
      const normalized = normalizeGeneratedTitle(title)
      if (normalized === '') return false
      service.rename(live, normalized)
      return true
    } catch (error) {
      this.#warn(`native rename failed for ${childId}:`, error)
      return false
    }
  }

  /** Generate one short title with a bounded timeout and one retry. */
  async #generateTitle(childId, text) {
    const selection = await resolveModel(this.ctx)
    let lastError
    for (let attempt = 0; attempt < TITLE_LLM_MAX_ATTEMPTS; attempt += 1) {
      if (this.disposed) throw new AppError(ERROR_CODES.CANCELLED, 'titler disposed')
      const controller = new AbortController()
      this.active.add(controller)
      let timer
      try {
        const timeout = new Promise((_resolve, reject) => {
          timer = setTimeout(() => {
            try {
              controller.abort()
            } catch {
              // ignore
            }
            reject(new Error(`title generation timed out after ${TITLE_LLM_TIMEOUT_MS}ms`))
          }, TITLE_LLM_TIMEOUT_MS)
          timer.unref?.()
        })
        const raw = await Promise.race([this.#streamTitle(selection, text, controller.signal), timeout])
        const title = normalizeGeneratedTitle(raw)
        if (title !== '') return title
        lastError = new Error('model returned an empty title')
      } catch (error) {
        lastError = error
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        this.active.delete(controller)
      }
    }
    throw lastError ?? new Error(`title generation failed for ${childId}`)
  }

  /** One streamed model call, accumulating visible text deltas. */
  async #streamTitle(selection, text, signal) {
    const llm = this.ctx?.get?.('llm')
    if (llm === undefined || typeof llm.stream !== 'function') {
      throw new AppError(ERROR_CODES.LLM_UNAVAILABLE, 'llm service is unavailable on this host')
    }
    let output = ''
    let finish
    const stream = llm.stream({
      provider: selection.provider,
      model: selection.model,
      system: TITLE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: `用户的第一句话：\n${text}` }] }],
      maxTokens: TITLE_MAX_TOKENS,
      signal,
    })
    for await (const chunk of stream) {
      if (signal?.aborted) throw new AppError(ERROR_CODES.CANCELLED, 'title generation cancelled')
      if (!isPlainObject(chunk)) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        output += chunk.text
        continue
      }
      if (chunk.type === 'finish') finish = chunk
    }
    const reason = finish?.reason
    if (reason?.kind === 'error') {
      const failure = reason.failure
      throw new AppError(
        ERROR_CODES.LLM_UNAVAILABLE,
        `模型调用失败${failure?.code ? `（${failure.code}）` : ''}: ${failure?.message ?? 'unknown error'}`,
      )
    }
    if (reason?.kind === 'aborted' || signal?.aborted) throw new AppError(ERROR_CODES.CANCELLED, 'title generation cancelled')
    if (output.trim() === '') throw new AppError(ERROR_CODES.LLM_UNAVAILABLE, '模型没有返回任何文本内容')
    return output
  }

  /** Session id of the event's session object. */
  #sessionId(session) {
    if (typeof session?.id === 'string' && session.id !== '') return session.id
    if (typeof session?.header?.id === 'string' && session.header.id !== '') return session.header.id
    return undefined
  }

  #warn(message, error) {
    console.warn(`[dsh-session-mapper] titler: ${message}`, error instanceof Error ? error.message : error)
  }
}
