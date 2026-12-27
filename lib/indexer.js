/**
 * Reference indexer (design §3.5, §4.4) + unread activity tracking
 * (docs/usage.md#status-waiting-and-unread).
 *
 * Two paths feed the same sidecar cache:
 *  - realtime: a read-only `session/event` listener on `user/message` and
 *    `turn/end` events;
 *  - backfill: `index.refresh` reads persisted/live session logs in small
 *    batches (concurrency 2, 20 per batch) and derives the same references and
 *    the last own `turn/end` per session.
 *
 * The listener is strictly observe-only: every callback body is wrapped in
 * try/catch so a plugin bug can never disturb native session writes.
 *
 * References recognized:
 *  1. native `@session`: a `user/message` whose `data.source.kind ===
 *     'session-reference'` carries `source.references[].sessionId` (authoritative,
 *     do not parse the rewritten mention text);
 *  2. native `@file`: a direct user message (`data.source.kind === 'user'`)
 *     whose text contains `@path` / `@"path with spaces"` tokens that resolve to
 *     a knowledge document of the same workspace.
 */

import { AppError, ERROR_CODES } from './errors.js'
import { isPlainObject, yieldEventLoop } from './util.js'
import { comparisonKey, headerInWorkspace } from './paths.js'
import { matchMentionInRecords, trimMentionProse } from './knowledge.js'
import { activityFromTurnEndEvent, clearActivity, pruneUnreadState, setActivity } from './unread.js'

/** Event cap per session for backfill (design §4.4). */
export const MAX_EVENTS_PER_SESSION = 4000

/** Sessions read per batch. */
export const INDEX_BATCH_SIZE = 20

/** Concurrent `readSession` calls inside a batch. */
export const INDEX_CONCURRENCY = 2

/**
 * `@file` mention grammar from design §3.5 (plain, optionally double-quoted).
 *
 * The start-of-token boundary is "not an ASCII identifier character" rather
 * than `^|\s`: Chinese prose regularly writes `用@dir/x.md 总结` with the `@`
 * glued directly to the previous Han character (review P2-18). An ASCII email
 * address (`foo@bar.com`) still does not match because `o` is a word char.
 */
export const FILE_MENTION_PATTERN = /(?<![A-Za-z0-9_])@(?:"([^"]+)"|([^\s]+))/gu

/** Trailing punctuation commonly glued to a mention in prose. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}"'，。；：！？）、】》]+$/u

/**
 * Clean one matched mention token: stop at embedded sentence punctuation
 * (`@a.md，并用…` must not swallow the rest of the sentence) and trim trailing
 * marks/quotes. Quoted mentions keep their content verbatim.
 */
function cleanMentionToken(raw, quoted) {
  if (quoted) return raw.trim()
  return trimMentionProse(raw).replace(TRAILING_PUNCTUATION, '').trim()
}

/**
 * Extract normalized `@file` mention tokens from message text.
 * Quoted mentions may contain spaces; trailing punctuation is trimmed.
 * @param {string} text
 * @returns {string[]} unique mention paths in first-seen order
 */
export function extractFileMentions(text) {
  const source = String(text ?? '')
  const mentions = []
  const pattern = new RegExp(FILE_MENTION_PATTERN.source, FILE_MENTION_PATTERN.flags)
  let match
  while ((match = pattern.exec(source)) !== null) {
    const quoted = match[1] !== undefined
    const raw = (match[1] ?? match[2] ?? '').trim()
    if (raw === '') continue
    const token = cleanMentionToken(raw, quoted)
    if (token === '') continue
    if (!quoted && token.length < raw.length) {
      // The token swallowed trailing prose up to the next whitespace; resume
      // right after the cleaned path so a following mention hidden in that
      // prose (`@a.md、然后@b.md`) is still discovered.
      const atIndex = match.index + match[0].indexOf('@')
      pattern.lastIndex = atIndex + token.length
    }
    if (!mentions.includes(token)) mentions.push(token)
  }
  return mentions
}

/**
 * Text content of a session message event payload.
 * Handles both `user/message` (`data` is the message) and wrapped shapes.
 * @param {{content?: unknown, message?: {content?: unknown}}} messageLike
 */
export function messageText(messageLike) {
  const content = Array.isArray(messageLike?.content)
    ? messageLike.content
    : Array.isArray(messageLike?.message?.content)
      ? messageLike.message.content
      : []
  const parts = []
  for (const block of content) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * Synchronously classify one session event into reference candidates.
 * @param {unknown} event - session event envelope `{type, seq, data}`
 * @returns {{sessionRefs: string[], fileMentions: string[]} | null}
 */
export function classifyUserMessageEvent(event) {
  if (!isPlainObject(event) || event.type !== 'user/message') return null
  const data = event.data
  if (!isPlainObject(data)) return null
  const source = data.source
  if (!isPlainObject(source)) return null
  if (source.kind === 'session-reference') {
    const refs = []
    for (const reference of Array.isArray(source.references) ? source.references : []) {
      if (isPlainObject(reference) && typeof reference.sessionId === 'string' && reference.sessionId !== '') {
        refs.push(reference.sessionId)
      }
    }
    return { sessionRefs: refs, fileMentions: [] }
  }
  if (source.kind === 'user') {
    return { sessionRefs: [], fileMentions: extractFileMentions(messageText(data)) }
  }
  return null
}

/**
 * Add one reference to a `references` map, deduplicating by target.
 * @param {Record<string, Array<{targetKind: string, targetId: string, firstSeenAt: number, lastSeq: number}>>} references
 * @param {string} fromSessionId
 * @param {'session'|'knowledge'} targetKind
 * @param {string} targetId
 * @param {number} seq - log sequence number of the observing event
 * @param {number} [now]
 * @returns {boolean} whether anything changed
 */
export function addReference(references, fromSessionId, targetKind, targetId, seq, now = Date.now()) {
  if (typeof fromSessionId !== 'string' || fromSessionId === '') return false
  if (typeof targetId !== 'string' || targetId === '') return false
  if (targetKind !== 'session' && targetKind !== 'knowledge') return false
  // A session referencing itself is not an edge.
  if (targetKind === 'session' && targetId === fromSessionId) return false
  if (!isPlainObject(references)) return false
  let list = references[fromSessionId]
  if (!Array.isArray(list)) {
    list = []
    references[fromSessionId] = list
  }
  const normalizedSeq = Number.isFinite(seq) ? seq : 0
  const existing = list.find((entry) => entry.targetKind === targetKind && entry.targetId === targetId)
  if (existing !== undefined) {
    if (normalizedSeq > existing.lastSeq) {
      existing.lastSeq = normalizedSeq
      return true
    }
    return false
  }
  list.push({
    targetKind,
    targetId,
    firstSeenAt: now,
    lastSeq: normalizedSeq,
  })
  return true
}

/**
 * Order backfill candidates: the current session and its parent/children first,
 * then newest first. The old `priority` option never had an effect and has been
 * removed; backfill is always active-first.
 */
export function orderCandidates(records, { currentSessionId } = {}) {
  const list = Array.isArray(records) ? [...records] : []
  const byId = new Map(list.map((record) => [record?.header?.id, record]))
  const activeIds = new Set()
  if (typeof currentSessionId === 'string' && currentSessionId !== '') {
    const current = byId.get(currentSessionId)
    activeIds.add(currentSessionId)
    if (current?.header?.parentSession) activeIds.add(current.header.parentSession)
    for (const record of list) {
      if (record?.header?.parentSession === currentSessionId) activeIds.add(record.header.id)
    }
  }
  const score = (record) => (activeIds.has(record?.header?.id) ? 0 : 1)
  list.sort((left, right) => {
    const byScore = score(left) - score(right)
    if (byScore !== 0) return byScore
    const createdLeft = Number(left?.header?.createdAt) || 0
    const createdRight = Number(right?.header?.createdAt) || 0
    return createdRight - createdLeft
  })
  return list
}

/** Run async tasks with bounded concurrency, awaiting all outcomes. */
async function runWithConcurrency(items, limit, worker) {
  const queue = [...items]
  const workers = []
  const size = Math.max(1, limit | 0)
  for (let index = 0; index < size; index += 1) {
    workers.push((async () => {
      while (queue.length > 0) {
        const item = queue.shift()
        try {
          await worker(item)
        } catch (error) {
          console.warn('[dsh-session-mapper] index worker failed:', error instanceof Error ? error.message : error)
        }
      }
    })())
  }
  await Promise.all(workers)
}

/** Session id out of the live Session shape (`session.id` or `session.header.id`). */
function sessionIdOf(session) {
  if (typeof session?.id === 'string' && session.id !== '') return session.id
  if (typeof session?.header?.id === 'string' && session.header.id !== '') return session.header.id
  return undefined
}

/** Reference indexer: realtime listener + backfill jobs. */
export class SessionIndexer {
  /** @param {object} runtime - SessionMapRuntime (ctx + workspace registry access) */
  constructor(runtime) {
    this.runtime = runtime
    this.ctx = runtime.ctx
    /** @type {Map<string, object>} canonical root -> workspace entry */
    this.workspaces = new Map()
    this.disposer = undefined
    this.disposed = false
  }

  /** Subscribe to `session/event` once; returns the disposer. */
  attach() {
    if (this.disposer !== undefined) return this.disposer
    try {
      const disposer = this.ctx?.on?.('session/event', (session, event) => this.onSessionEvent(session, event))
      this.disposer = typeof disposer === 'function' ? disposer : undefined
    } catch (error) {
      console.warn('[dsh-session-mapper] could not subscribe to session/event:', error instanceof Error ? error.message : error)
    }
    return this.disposer
  }

  /** Register a workspace whose events this indexer may cache. */
  registerWorkspace(workspace) {
    this.workspaces.set(workspace.info.canonicalRoot, workspace)
    return workspace
  }

  /** Forget a workspace (plugin unload / tests). */
  unregisterWorkspace(canonicalRoot) {
    this.workspaces.delete(canonicalRoot)
  }

  /** Find the workspace entry for a session cwd. */
  findByCwd(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return undefined
    return this.workspaces.get(comparisonKey(cwd))
  }

  /**
   * Find the opened workspace that accounts a Session. DSH 0.4 decoupled
   * workspace membership from `cwd`, so registry ownership is tried first and
   * the cwd lookup stays as the fallback for unowned/subagent Sessions.
   * @param {{id?: string, header?: {id?: string, cwd?: string}}} session
   * @returns {object|undefined} opened workspace entry
   */
  findForSession(session) {
    if (this.workspaces.size === 0) return undefined
    const header = isPlainObject(session?.header) ? session.header : {}
    const headerId = typeof header.id === 'string' && header.id !== '' ? header.id : undefined
    const probe = { id: headerId ?? sessionIdOf(session), cwd: header.cwd ?? session?.cwd }
    for (const workspace of this.workspaces.values()) {
      if (headerInWorkspace(this.ctx, probe, workspace.info.root)) return workspace
    }
    return undefined
  }

  /**
   * Drop `activity`/`reads`/`manualUnread` entries for sessions missing from
   * the workspace's authoritative session listing.
   * @param {object} entry - runtime workspace entry
   * @param {unknown[]} records - `sessionQuery.listSessions()` page
   * @returns {boolean} whether the sidecar state changed
   */
  pruneUnread(entry, records) {
    const keep = new Set()
    for (const record of Array.isArray(records) ? records : []) {
      const header = record?.header
      if (!isPlainObject(header) || typeof header.id !== 'string' || header.id === '') continue
      if (!headerInWorkspace(this.ctx, header, entry.info.root)) continue
      keep.add(header.id)
    }
    if (!pruneUnreadState(entry.state, keep)) return false
    entry.sidecar.touch(entry.state)
    this.runtime.notifyWorkspaceChanged?.(entry)
    return true
  }

  /**
   * Realtime listener body. Must never throw into the session commit path.
   * @param {{id?: string, header?: {id?: string, cwd?: string}}} session
   * @param {{type?: string, seq?: number, data?: unknown}} event
   */
  onSessionEvent(session, event) {
    // The session-map titler (child-title design) shares this listener: run it
    // before the workspace lookup (a child may not be in an opened workspace
    // yet) and keep it fully contained — the indexer path below is unaffected.
    try {
      this.runtime.notifySessionEvent?.(session, event)
    } catch (error) {
      console.warn('[dsh-session-mapper] titler hook swallowed an error:', error)
    }
    try {
      if (!isPlainObject(event)) return
      if (event.type === 'turn/end') {
        // Unread activity (docs/usage.md#status-waiting-and-unread): persisted appends only,
        // so every event seen here is an own event (fork seeds are not published).
        this.recordTurnEnd(session, event)
        return
      }
      if (event.type !== 'user/message') return
      const fromSessionId = sessionIdOf(session)
      if (fromSessionId === undefined) return
      const workspace = this.findForSession(session)
      if (workspace === undefined) return
      const classified = classifyUserMessageEvent(event)
      if (classified === null) return
      if (classified.sessionRefs.length === 0 && classified.fileMentions.length === 0) return
      void this.applyClassified(workspace, fromSessionId, event, classified).catch((error) => {
        console.warn('[dsh-session-mapper] realtime reference indexing failed:', error instanceof Error ? error.message : error)
      })
    } catch (error) {
      // Observe-only guarantee: swallow everything.
      console.warn('[dsh-session-mapper] session/event listener swallowed an error:', error)
    }
  }

  /**
   * Record one realtime `turn/end` as the session's last-activity fact.
   *
   * The Host stores facts only: when this is the session the user is currently
   * viewing, the client marks it read (design §3 last bullet). Never throws.
   * @param {{id?: string, header?: {id?: string, cwd?: string}}} session
   * @param {unknown} event - `turn/end` session event
   * @returns {boolean} whether the workspace activity changed
   */
  recordTurnEnd(session, event) {
    try {
      const sessionId = sessionIdOf(session)
      if (sessionId === undefined) return false
      const workspace = this.findForSession(session)
      if (workspace === undefined) return false
      const entry = activityFromTurnEndEvent(event)
      if (entry === undefined) return false
      if (!setActivity(workspace.state, sessionId, entry)) return false
      workspace.sidecar.touch(workspace.state)
      this.runtime.notifyWorkspaceChanged?.(workspace)
      return true
    } catch (error) {
      console.warn('[dsh-session-mapper] turn/end listener swallowed an error:', error)
      return false
    }
  }

  /**
   * Apply one classified event to the workspace sidecar.
   * @param {object} workspace
   * @param {string} fromSessionId
   * @param {{seq?: number}} event
   * @param {{sessionRefs: string[], fileMentions: string[]}} classified
   */
  async applyClassified(workspace, fromSessionId, event, classified) {
    const seq = Number.isFinite(event?.seq) ? event.seq : 0
    let changed = false
    for (const targetSessionId of classified.sessionRefs) {
      if (addReference(workspace.state.references, fromSessionId, 'session', targetSessionId, seq)) changed = true
    }
    if (classified.fileMentions.length > 0) {
      // Refresh metadata (short-TTL cached) so a knowledge file saved seconds
      // ago still matches this message.
      const records = await workspace.kstore.list({ force: false })
      for (const mention of classified.fileMentions) {
        const record = matchMentionInRecords(records, mention, workspace.info.root)
        if (record === undefined) continue
        if (addReference(workspace.state.references, fromSessionId, 'knowledge', record.id, seq)) changed = true
      }
    }
    if (!changed) return
    workspace.state.index.sessions[fromSessionId] = {
      lastSeq: Math.max(seq, workspace.state.index.sessions[fromSessionId]?.lastSeq ?? 0),
      indexedAt: Date.now(),
    }
    workspace.sidecar.touch(workspace.state)
    this.runtime.notifyWorkspaceChanged?.(workspace)
  }

  /**
   * Start (or join) a background backfill for one workspace.
   * @param {object} workspace - runtime workspace entry
 * @param {{currentSessionId?: string, signal?: AbortSignal, records?: unknown[]}} [options]
   *   `records` reuses an already-fetched `sessionQuery.listSessions()` page
   *   (`map.load` lists sessions once for the unread cleanup).
   * @returns {Promise<{accepted: boolean, total: number, indexed: number}>}
   */
  async refresh(workspace, options = {}) {
    const sessionQuery = this.ctx?.get?.('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery.listSessions !== 'function' || typeof sessionQuery.readSession !== 'function') {
      throw new AppError(ERROR_CODES.INTERNAL, 'sessionQuery service is unavailable on this host')
    }
    const entry = this.workspaces.get(workspace.info.canonicalRoot)
    if (entry === undefined) throw new AppError(ERROR_CODES.INTERNAL, 'workspace index is not attached')
    if (entry.job?.running === true) {
      return { accepted: true, total: entry.job.total, indexed: Object.keys(entry.state.index.sessions).length }
    }

    const records = Array.isArray(options.records) ? options.records : await sessionQuery.listSessions(options.signal)
    const list = Array.isArray(records) ? records : []
    // Drop unread state for sessions that no longer belong to this workspace
    // (bounded growth, docs/usage.md#status-waiting-and-unread). The listing is authoritative.
    this.pruneUnread(entry, list)
    const known = entry.state.index.sessions
    const candidates = list.filter((record) => {
      const header = record?.header
      if (!isPlainObject(header) || typeof header.id !== 'string') return false
      if (!headerInWorkspace(this.ctx, header, workspace.info.root)) return false
      const indexed = known[header.id]
      // First sight, or a live session whose log may have grown since (its new
      // events are also covered by the realtime listener; this is the restart
      // recovery path). Persisted sessions never change once closed.
      return indexed === undefined || record.live === true
    })
    const ordered = orderCandidates(candidates, {
      currentSessionId: options.currentSessionId,
    })

    const job = {
      running: true,
      total: ordered.length,
      processed: 0,
      cancelled: false,
    }
    entry.job = job
    entry.state.index.progress = { running: true, scanned: 0, total: ordered.length }
    entry.sidecar.touch(entry.state)
    this.runtime.notifyWorkspaceChanged?.(entry)
    void this.#runJob(entry, job, ordered, sessionQuery)
    return { accepted: true, total: ordered.length, indexed: Object.keys(known).length }
  }

  /** Backfill loop: batches of 20 with a bounded read concurrency. */
  async #runJob(entry, job, candidates, sessionQuery) {
    try {
      for (let offset = 0; offset < candidates.length; offset += INDEX_BATCH_SIZE) {
        if (this.disposed || job.cancelled) break
        const batch = candidates.slice(offset, offset + INDEX_BATCH_SIZE)
        await runWithConcurrency(batch, INDEX_CONCURRENCY, (record) => this.#indexOne(entry, sessionQuery, record))
        job.processed = Math.min(offset + batch.length, candidates.length)
        entry.state.index.progress = {
          running: true,
          scanned: job.processed,
          total: job.total,
        }
        entry.sidecar.touch(entry.state)
        this.runtime.notifyWorkspaceChanged?.(entry)
        await yieldEventLoop()
      }
    } catch (error) {
      console.warn('[dsh-session-mapper] index.refresh job failed:', error instanceof Error ? error.message : error)
    } finally {
      job.running = false
      entry.job = undefined
      entry.state.index.progress = {
        running: false,
        scanned: job.processed,
        total: job.total,
      }
      entry.sidecar.touch(entry.state)
      this.runtime.notifyWorkspaceChanged?.(entry)
    }
  }

  /** Index one session log (excluding inherited events). */
  async #indexOne(entry, sessionQuery, record) {
    const sessionId = record?.header?.id
    if (typeof sessionId !== 'string' || sessionId === '') return
    const known = entry.state.index.sessions
    let result
    try {
      result = await sessionQuery.readSession(sessionId)
    } catch (error) {
      known[sessionId] = { lastSeq: 0, indexedAt: Date.now(), skipped: true }
      console.warn(`[dsh-session-mapper] index skipped unreadable session ${sessionId}:`, error instanceof Error ? error.message : error)
      return
    }
    const inherited = Number.isFinite(result?.inheritedEventCount) ? Math.max(0, result.inheritedEventCount) : 0
    const events = Array.isArray(result?.events) ? result.events : []
    if (events.length > MAX_EVENTS_PER_SESSION) {
      known[sessionId] = { lastSeq: events.length, indexedAt: Date.now(), skipped: true }
      return
    }
    const owned = inherited > 0 ? events.slice(inherited) : events
    let changed = false
    let lastSeq = 0
    let lastTurnEnd
    let knowledgeRecords
    for (const event of owned) {
      if (Number.isFinite(event?.seq)) lastSeq = Math.max(lastSeq, event.seq)
      // Unread activity: only this session's own last `turn/end` counts; the
      // inherited fork prefix above is skipped (docs/usage.md#status-waiting-and-unread).
      const turnEnd = activityFromTurnEndEvent(event)
      if (turnEnd !== undefined) lastTurnEnd = turnEnd
      const classified = classifyUserMessageEvent(event)
      if (classified === null) continue
      for (const targetSessionId of classified.sessionRefs) {
        if (addReference(entry.state.references, sessionId, 'session', targetSessionId, event.seq)) changed = true
      }
      if (classified.fileMentions.length === 0) continue
      if (knowledgeRecords === undefined) knowledgeRecords = await entry.kstore.list()
      for (const mention of classified.fileMentions) {
        const target = matchMentionInRecords(knowledgeRecords, mention, entry.info.root)
        if (target === undefined) continue
        if (addReference(entry.state.references, sessionId, 'knowledge', target.id, event.seq)) changed = true
      }
    }
    if (lastTurnEnd !== undefined) {
      if (setActivity(entry.state, sessionId, lastTurnEnd)) changed = true
    } else if (clearActivity(entry.state, sessionId)) {
      // A re-read log without an own turn/end must not keep a stale marker.
      changed = true
    }
    known[sessionId] = { lastSeq, indexedAt: Date.now() }
    if (changed) entry.sidecar.touch(entry.state)
  }

  /** Release subscriptions and stop cooperating jobs. */
  dispose() {
    this.disposed = true
    try {
      this.disposer?.()
    } catch {
      // ignore
    }
    this.disposer = undefined
    for (const entry of this.workspaces.values()) {
      if (entry.job) entry.job.cancelled = true
      entry.job = undefined
    }
    this.workspaces.clear()
  }
}
