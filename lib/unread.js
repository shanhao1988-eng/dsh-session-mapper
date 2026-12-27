/**
 * Unread-session state helpers (docs/usage.md#status-waiting-and-unread, docs/reference.md).
 *
 * The per-workspace sidecar owns four top-level sections:
 *  - `activity[sessionId]` = last *own* `turn/end` (`lastTurnEndAt`,
 *    `lastTurnEndSeq`, `lastTurnEndReason`), maintained by the indexer backfill
 *    and by the realtime `session/event` listener;
 *  - `reads[sessionId]` = last time the user viewed/acknowledged the session
 *    (`map.markRead` / `map.markAllRead`);
 *  - `manualUnread[sessionId]` = explicit "mark as unread" flag, a sticky user
 *    intent that only `map.markAllRead` or an opening/clearing `map.markRead`
 *    (`clearManual: true`) removes (docs/reference.md);
 *  - `unreadBaselineAt` = first-enable timestamp; completions before it count
 *    as read so existing history does not flood the UI.
 *
 * Everything here is pure (no I/O) so the sidecar normalizer, the indexer, the
 * runtime and the unit tests share exactly one definition of "changed".
 */

import { isPlainObject } from './util.js'

/** Reason stored when a `turn/end` carries no usable `data.reason.kind`. */
export const UNKNOWN_TURN_END_REASON = 'unknown'

/** Object keys that would mutate a prototype when used as a map key. */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Whether `key` is safe to use as a session-id map key. */
export function isSessionKey(key) {
  return typeof key === 'string' && key !== '' && !FORBIDDEN_KEYS.has(key)
}

/** Coerce a timestamp (sidecar JSON number) to a positive integer, if possible. */
export function normalizeReadAt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

/** Coerce one `activity[sessionId]` entry; `undefined` when unusable. */
export function normalizeActivityEntry(value) {
  if (!isPlainObject(value)) return undefined
  const lastTurnEndAt = normalizeReadAt(value.lastTurnEndAt)
  if (lastTurnEndAt === undefined) return undefined
  const seq = Number(value.lastTurnEndSeq)
  const reason = typeof value.lastTurnEndReason === 'string' && value.lastTurnEndReason !== ''
    ? value.lastTurnEndReason
    : UNKNOWN_TURN_END_REASON
  return {
    lastTurnEndAt,
    lastTurnEndSeq: Number.isFinite(seq) ? Math.max(0, Math.floor(seq)) : 0,
    lastTurnEndReason: reason,
  }
}

/**
 * Extract the activity record carried by one `turn/end` session event.
 * Inherited (fork-seed) events never reach the realtime listener, and the
 * backfill only inspects the session's own event range.
 * @param {unknown} event - session event envelope `{type, seq, time, data}`
 * @returns {{lastTurnEndAt: number, lastTurnEndSeq: number, lastTurnEndReason: string} | undefined}
 */
export function activityFromTurnEndEvent(event) {
  if (!isPlainObject(event) || event.type !== 'turn/end') return undefined
  if (!isPlainObject(event.data)) return undefined
  const lastTurnEndAt = normalizeReadAt(event.time)
  if (lastTurnEndAt === undefined) return undefined
  const seq = Number(event.seq)
  const kind = event.data.reason?.kind
  return {
    lastTurnEndAt,
    lastTurnEndSeq: Number.isFinite(seq) ? Math.max(0, Math.floor(seq)) : 0,
    lastTurnEndReason: typeof kind === 'string' && kind !== '' ? kind : UNKNOWN_TURN_END_REASON,
  }
}

/** Ensure the unread sections exist on a sidecar state (idempotent). */
export function ensureUnreadState(state) {
  if (!isPlainObject(state.activity)) state.activity = {}
  if (!isPlainObject(state.reads)) state.reads = {}
  if (!isPlainObject(state.manualUnread)) state.manualUnread = {}
  const baseline = normalizeReadAt(state.unreadBaselineAt)
  state.unreadBaselineAt = baseline === undefined ? 0 : baseline
  return state
}

/**
 * Overwrite one session's activity record.
 * A replay of an older/equal event is ignored so a resumed or replayed log can
 * not move the marker backwards; an identical replay is not a state change.
 * @returns {boolean} whether anything changed
 */
export function setActivity(state, sessionId, entry) {
  if (!isPlainObject(state) || !isSessionKey(sessionId)) return false
  ensureUnreadState(state)
  const normalized = normalizeActivityEntry(entry)
  if (normalized === undefined) return false
  const existing = state.activity[sessionId]
  if (isPlainObject(existing)) {
    const existingSeq = Number(existing.lastTurnEndSeq)
    if (Number.isFinite(existingSeq) && existingSeq > normalized.lastTurnEndSeq) return false
    if (
      existingSeq === normalized.lastTurnEndSeq
      && Number(existing.lastTurnEndAt) === normalized.lastTurnEndAt
      && existing.lastTurnEndReason === normalized.lastTurnEndReason
    ) {
      return false
    }
  }
  state.activity[sessionId] = normalized
  return true
}

/** Drop one session's activity record (the log has no own `turn/end`). */
export function clearActivity(state, sessionId) {
  if (!isPlainObject(state) || !isSessionKey(sessionId)) return false
  ensureUnreadState(state)
  if (state.activity[sessionId] === undefined) return false
  delete state.activity[sessionId]
  return true
}

/**
 * Record a "viewed at" timestamp for one session. Read marks are monotonic:
 * an older timestamp never moves the marker backwards.
 * @returns {boolean} whether anything changed
 */
export function setReadAt(state, sessionId, at) {
  if (!isPlainObject(state) || !isSessionKey(sessionId)) return false
  ensureUnreadState(state)
  const normalized = normalizeReadAt(at)
  if (normalized === undefined) return false
  const existing = normalizeReadAt(state.reads[sessionId])
  if (existing !== undefined && existing >= normalized) return false
  state.reads[sessionId] = normalized
  return true
}

/**
 * Record an explicit "mark as unread" flag (docs/reference.md§8A.2).
 *
 * The flag is a sticky user intent, not a timestamp the UI derives anything
 * from: an existing entry keeps its original `at`, so repeating the mark is
 * idempotent (same value, no write, no revision bump).
 * @param {object} state - sidecar state
 * @param {string} sessionId
 * @param {number} at - mark time (ms)
 * @returns {boolean} whether anything changed
 */
export function setManualUnread(state, sessionId, at) {
  if (!isPlainObject(state) || !isSessionKey(sessionId)) return false
  ensureUnreadState(state)
  const normalized = normalizeReadAt(at)
  if (normalized === undefined) return false
  if (Object.hasOwn(state.manualUnread, sessionId)) return false
  state.manualUnread[sessionId] = normalized
  return true
}

/**
 * Drop one explicit "mark as unread" flag (opening a session, or an explicit
 * "mark as read" with `clearManual: true`).
 * @returns {boolean} whether anything changed
 */
export function clearManualUnread(state, sessionId) {
  if (!isPlainObject(state) || !isSessionKey(sessionId)) return false
  ensureUnreadState(state)
  if (!Object.hasOwn(state.manualUnread, sessionId)) return false
  delete state.manualUnread[sessionId]
  return true
}

/**
 * Drop every explicit "mark as unread" flag ("mark all read", docs/reference.md).
 * Flags whose session is no longer listed must go too, so this does not depend
 * on any session listing.
 * @returns {boolean} whether anything changed
 */
export function clearAllManualUnread(state) {
  if (!isPlainObject(state)) return false
  ensureUnreadState(state)
  const sessionIds = Object.keys(state.manualUnread)
  if (sessionIds.length === 0) return false
  for (const sessionId of sessionIds) delete state.manualUnread[sessionId]
  return true
}

/**
 * Drop `activity`/`reads`/`manualUnread` entries whose session no longer
 * belongs to this workspace (bounded growth, docs/usage.md#status-waiting-and-unread,
 * docs/reference.md).
 * @param {object} state - sidecar state
 * @param {Set<string>|string[]} sessionIds - ids that currently exist
 * @returns {boolean} whether anything changed
 */
export function pruneUnreadState(state, sessionIds) {
  if (!isPlainObject(state)) return false
  ensureUnreadState(state)
  const keep = sessionIds instanceof Set ? sessionIds : new Set(Array.isArray(sessionIds) ? sessionIds : [])
  let changed = false
  for (const section of [state.activity, state.reads, state.manualUnread]) {
    for (const sessionId of Object.keys(section)) {
      if (keep.has(sessionId)) continue
      delete section[sessionId]
      changed = true
    }
  }
  return changed
}

/**
 * Fresh JSON-safe projection of the unread sections for `map.load`/`map.delta`.
 * @param {object} state - sidecar state
 * @returns {{activity: Record<string, object>, reads: Record<string, number>, manualUnread: Record<string, number>, unreadBaselineAt: number}}
 */
export function unreadSnapshot(state) {
  const activity = {}
  if (isPlainObject(state?.activity)) {
    for (const [sessionId, value] of Object.entries(state.activity)) {
      if (!isSessionKey(sessionId)) continue
      const normalized = normalizeActivityEntry(value)
      if (normalized !== undefined) activity[sessionId] = normalized
    }
  }
  const reads = {}
  if (isPlainObject(state?.reads)) {
    for (const [sessionId, value] of Object.entries(state.reads)) {
      if (!isSessionKey(sessionId)) continue
      const at = normalizeReadAt(value)
      if (at !== undefined) reads[sessionId] = at
    }
  }
  const manualUnread = {}
  if (isPlainObject(state?.manualUnread)) {
    for (const [sessionId, value] of Object.entries(state.manualUnread)) {
      if (!isSessionKey(sessionId)) continue
      const at = normalizeReadAt(value)
      if (at !== undefined) manualUnread[sessionId] = at
    }
  }
  const unreadBaselineAt = normalizeReadAt(state?.unreadBaselineAt)
  return { activity, reads, manualUnread, unreadBaselineAt: unreadBaselineAt === undefined ? 0 : unreadBaselineAt }
}
