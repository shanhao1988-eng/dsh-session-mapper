/**
 * Per-workspace map sidecar: layout, reference cache, index progress and the
 * unread-session state (`activity` / `reads` / `manualUnread` /
 * `unreadBaselineAt`).
 *
 * Location: `$DSH_HOME/session-map/<workspaceKey>/map.json` (design §3.4),
 * with a `map.bak.json` previous generation, atomic replacement, 300 ms
 * write coalescing for layout/reference updates, and corruption recovery
 * (`map.corrupt.<ts>.json` + empty state; the graph is rebuilt from native
 * sessions and the knowledge directory, only manual layout is lost).
 */

import { copyFile, readFile, rename, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { writeFileAtomicCompat, ensureDir } from './atomic.js'
import { Debouncer, SCHEMA_VERSION, isPlainObject } from './util.js'
import { isSessionKey, normalizeActivityEntry, normalizeReadAt } from './unread.js'

/** Debounce window for layout/reference sidecar writes (design §3.4). */
export const SIDECAR_DEBOUNCE_MS = 300

/**
 * Version of the derived reference/index cache. Bump whenever the extractor
 * changes so a previously-missed reference edge is rebuilt by the backfill
 * instead of staying stale forever (the cache is derived, never user data).
 *
 * v3 (2026-10-27): the backfill also records unread `activity` (last own
 * `turn/end`), so existing workspaces replay their logs once (docs/usage.md#status-waiting-and-unread).
 */
export const INDEX_CACHE_VERSION = 3

/** `map.recordForkParent` is applied to every entry, so no further check is needed. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,299}$/u

/** Build the empty in-memory sidecar for a workspace. */
export function createEmptyState({ key, root, title }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    workspace: { key, root, title },
    updatedAt: Date.now(),
    revision: 0,
    layout: {
      version: 1,
      nodes: {},
      // manual parent-child attach intent (view organization only): childKey -> parentKey
      parents: {},
      // fork lineage recorded by this plugin (platform fact: DSH >= 0.2.2 no longer
      // writes `parentSession` for ordinary forks, so plugin-initiated forks record
      // childSessionId -> parentSessionId here): docs/architecture.md#compatibility
      forkParents: {},
      viewport: { x: 0, y: 0, zoom: 1 },
    },
    references: {},
    index: {
      version: INDEX_CACHE_VERSION,
      sessions: {},
      knowledge: {},
      progress: { scanned: 0, total: 0, running: false },
    },
    // Unread state (docs/usage.md#status-waiting-and-unread, docs/reference.md§8A). `unreadBaselineAt:
    // 0` means "not initialized yet"; the first `map.load` sets it to `Date.now()`.
    activity: {},
    reads: {},
    // Explicit "mark as unread" flags (docs/reference.md): sessionId -> markedAtMs.
    // Older sidecars simply have no such section and load as `{}`.
    manualUnread: {},
    unreadBaselineAt: 0,
  }
}

/** Coerce one layout node entry; returns undefined for invalid entries. */
export function normalizeLayoutNode(value) {
  if (!isPlainObject(value)) return undefined
  const x = Number(value.x)
  const y = Number(value.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
  const node = { x, y }
  if (value.collapsed === true) node.collapsed = true
  return node
}

/** Coerce a viewport record. */
export function normalizeViewport(value) {
  if (!isPlainObject(value)) return { x: 0, y: 0, zoom: 1 }
  const x = Number(value.x)
  const y = Number(value.y)
  const zoom = Number(value.zoom)
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    zoom: Number.isFinite(zoom) && zoom > 0 ? zoom : 1,
  }
}

/** Coerce one cached reference entry. */
function normalizeReference(value) {
  if (!isPlainObject(value)) return undefined
  const targetKind = value.targetKind
  if (targetKind !== 'session' && targetKind !== 'knowledge') return undefined
  if (typeof value.targetId !== 'string' || value.targetId === '') return undefined
  const firstSeenAt = Number(value.firstSeenAt)
  const lastSeq = Number(value.lastSeq)
  return {
    targetKind,
    targetId: value.targetId,
    firstSeenAt: Number.isFinite(firstSeenAt) ? firstSeenAt : Date.now(),
    lastSeq: Number.isFinite(lastSeq) ? lastSeq : 0,
  }
}

/**
 * Validate/migrate a raw parsed sidecar into the current in-memory shape.
 * Never throws: unusable parts are replaced with defaults.
 */
export function normalizeState(raw, { key, root, title }) {
  const base = createEmptyState({ key, root, title })
  if (!isPlainObject(raw)) return base
  const state = base

  if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) state.updatedAt = raw.updatedAt
  const revision = Number(raw.revision)
  state.revision = Number.isFinite(revision) && revision >= 0 ? Math.floor(revision) : 0

  if (isPlainObject(raw.workspace)) {
    if (typeof raw.workspace.root === 'string' && raw.workspace.root !== '') state.workspace.root = raw.workspace.root
    if (typeof raw.workspace.title === 'string' && raw.workspace.title !== '') state.workspace.title = raw.workspace.title
    if (typeof raw.workspace.key === 'string' && raw.workspace.key !== '') state.workspace.key = raw.workspace.key
  }
  // Keep identity authoritative (the caller resolved this workspace now).
  state.workspace.key = key
  if (typeof root === 'string' && root !== '') state.workspace.root = root
  if (typeof title === 'string' && title !== '') state.workspace.title = title

  // Unread state (docs/usage.md#status-waiting-and-unread). Older sidecars have no such
  // sections at all: they load as "empty, baseline uninitialized" instead of
  // failing. Malformed entries are dropped (derived/best-effort data), and the
  // workspace-session cleanup happens later, once a session listing is available.
  if (isPlainObject(raw.activity)) {
    for (const [sessionId, entry] of Object.entries(raw.activity)) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      const normalized = normalizeActivityEntry(entry)
      if (normalized !== undefined) state.activity[sessionId] = normalized
    }
  }
  if (isPlainObject(raw.reads)) {
    for (const [sessionId, value] of Object.entries(raw.reads)) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      const at = normalizeReadAt(value)
      if (at !== undefined) state.reads[sessionId] = at
    }
  }
  // Explicit "mark as unread" flags (docs/reference.md). Missing on older files
  // (defaults to `{}`); malformed entries are dropped like the other sections.
  if (isPlainObject(raw.manualUnread)) {
    for (const [sessionId, value] of Object.entries(raw.manualUnread)) {
      if (!isSessionKey(sessionId)) continue
      const at = normalizeReadAt(value)
      if (at !== undefined) state.manualUnread[sessionId] = at
    }
  }
  const baseline = normalizeReadAt(raw.unreadBaselineAt)
  state.unreadBaselineAt = baseline === undefined ? 0 : baseline

  if (isPlainObject(raw.layout)) {
    if (isPlainObject(raw.layout.nodes)) {
      for (const [nodeKey, nodeValue] of Object.entries(raw.layout.nodes)) {
        const node = normalizeLayoutNode(nodeValue)
        if (node) state.layout.nodes[nodeKey] = node
      }
    }
    // Old files have no `layout.parents`; treat that as "no manual attaches".
    if (isPlainObject(raw.layout.parents)) {
      for (const [childKey, parentKey] of Object.entries(raw.layout.parents)) {
        if (typeof childKey !== 'string' || childKey === '') continue
        if (typeof parentKey !== 'string' || parentKey === '') continue
        if (childKey === parentKey) continue
        state.layout.parents[childKey] = parentKey
      }
    }
    // Recorded fork lineage (childSessionId -> parentSessionId). Older sidecars
    // have no section; malformed entries are dropped like the manual attaches.
    if (isPlainObject(raw.layout.forkParents)) {
      for (const [childId, parentId] of Object.entries(raw.layout.forkParents)) {
        if (typeof childId !== 'string' || childId === '' || childId.length > 300) continue
        if (typeof parentId !== 'string' || parentId === '' || parentId.length > 300) continue
        if (!SESSION_ID_PATTERN.test(childId) || !SESSION_ID_PATTERN.test(parentId)) continue
        if (childId === parentId) continue
        state.layout.forkParents[childId] = parentId
      }
    }
    state.layout.viewport = normalizeViewport(raw.layout.viewport)
  }

  // Derived reference/index cache is only trusted while its extractor version
  // matches; a bump clears it (layout/revision above stay user data).
  const rawIndex = isPlainObject(raw.index) ? raw.index : undefined
  const cacheVersion = Number(rawIndex?.version)
  const cacheIsCurrent = Number.isFinite(cacheVersion) && cacheVersion === INDEX_CACHE_VERSION

  if (cacheIsCurrent && isPlainObject(raw.references)) {
    for (const [fromSessionId, entries] of Object.entries(raw.references)) {
      if (typeof fromSessionId !== 'string' || fromSessionId === '') continue
      const byTarget = new Map()
      for (const entry of Array.isArray(entries) ? entries : []) {
        const normalized = normalizeReference(entry)
        if (!normalized) continue
        const targetKey = `${normalized.targetKind}:${normalized.targetId}`
        const existing = byTarget.get(targetKey)
        if (!existing) {
          byTarget.set(targetKey, normalized)
          continue
        }
        existing.firstSeenAt = Math.min(existing.firstSeenAt, normalized.firstSeenAt)
        existing.lastSeq = Math.max(existing.lastSeq, normalized.lastSeq)
      }
      if (byTarget.size > 0) state.references[fromSessionId] = [...byTarget.values()]
    }
  }

  if (rawIndex !== undefined) {
    if (!cacheIsCurrent) {
      // The extractor changed since this cache was written: the reference/
      // index cache is derived data, so drop it and let the backfill rebuild
      // (layout and revision stay untouched). This is how a fixed mention
      // parser repairs edges that an older build failed to record.
      state.index.sessions = {}
      state.index.knowledge = {}
      state.index.progress = { scanned: 0, total: 0, running: false }
    } else {
      if (isPlainObject(rawIndex.sessions)) {
        for (const [sessionId, entry] of Object.entries(rawIndex.sessions)) {
          if (typeof sessionId !== 'string' || sessionId === '' || !isPlainObject(entry)) continue
          const lastSeq = Number(entry.lastSeq)
          const indexedAt = Number(entry.indexedAt)
          state.index.sessions[sessionId] = {
            lastSeq: Number.isFinite(lastSeq) ? Math.max(0, Math.floor(lastSeq)) : 0,
            indexedAt: Number.isFinite(indexedAt) ? indexedAt : 0,
            ...(entry.skipped === true ? { skipped: true } : {}),
          }
        }
      }
      if (isPlainObject(rawIndex.knowledge)) {
        for (const [knowledgeId, entry] of Object.entries(rawIndex.knowledge)) {
          if (typeof knowledgeId !== 'string' || knowledgeId === '' || !isPlainObject(entry)) continue
          if (typeof entry.path !== 'string' || entry.path === '') continue
          const mtimeMs = Number(entry.mtimeMs)
          state.index.knowledge[knowledgeId] = {
            path: entry.path,
            mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
          }
        }
      }
      if (isPlainObject(rawIndex.progress)) {
        const scanned = Number(rawIndex.progress.scanned)
        const total = Number(rawIndex.progress.total)
        state.index.progress = {
          scanned: Number.isFinite(scanned) ? Math.max(0, Math.floor(scanned)) : 0,
          total: Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0,
          // A crash mid-refresh must not look like a running index forever.
          running: false,
        }
      }
    }
  }

  return state
}

/** Sidecar store: lazy per-workspace state + serialized atomic writes. */
export class SidecarStore {
  /**
   * @param {string} homeDir - resolved `$DSH_HOME`
   * @param {{writeFileAtomic?: (file: string, content: string, options: {mode?: number}) => Promise<unknown>}} [options]
   *   `writeFileAtomic` is injectable for tests that must observe write failures.
   */
  constructor(homeDir, options = {}) {
    this.rootDir = path.join(homeDir, 'session-map')
    this.writeFileAtomic = typeof options.writeFileAtomic === 'function' ? options.writeFileAtomic : writeFileAtomicCompat
    /** @type {Map<string, object>} workspaceKey -> state */
    this.states = new Map()
    /** @type {Map<string, Promise<object>>} workspaceKey -> in-flight first open (single-flight) */
    this.openings = new Map()
    /** @type {Map<string, import('./paths.js').WorkspaceInfo>} workspaceKey -> info */
    this.infos = new Map()
    /** @type {Map<string, Debouncer>} */
    this.debouncers = new Map()
    /** @type {Map<string, Promise<void>>} per-key write chain */
    this.writeChains = new Map()
    /** @type {Map<string, Error>} last failed write per workspace key */
    this.writeErrors = new Map()
    /** @type {Set<string>} keys whose on-disk schema is newer than this build */
    this.readOnlyKeys = new Set()
    /** @type {Map<string, object>} canonicalRoot -> state */
    this.byCanonicalRoot = new Map()
    /** Set by {@link dispose}; late first-open loads must not repopulate caches. */
    this.disposed = false
  }

  /** Absolute map.json path for one workspace key. */
  mapPath(key) {
    return path.join(this.rootDir, key, 'map.json')
  }

  /** Absolute map.bak.json path. */
  backupPath(key) {
    return path.join(this.rootDir, key, 'map.bak.json')
  }

  /** Directory holding one workspace's sidecar. */
  stateDir(key) {
    return path.join(this.rootDir, key)
  }

  /**
   * Load (or return the cached) state for a workspace.
   *
   * Single-flight per workspace key: the client can fire several `map.load`
   * calls at page start, and two cache-missing opens would otherwise each build
   * their own state object — the loser stayed alive in a caller (and in the
   * debouncer closure) while the winner owned `states`, producing the
   * stale-`map.json` bug. All concurrent callers now observe the same object.
   * @param {import('./paths.js').WorkspaceInfo} info
   */
  async open(info) {
    const cached = this.states.get(info.key)
    if (cached) {
      this.#refreshIdentity(cached, info)
      return cached
    }
    const inFlight = this.openings.get(info.key)
    if (inFlight !== undefined) {
      const state = await inFlight
      this.#refreshIdentity(state, info)
      return state
    }
    const opening = this.#openFresh(info)
    this.openings.set(info.key, opening)
    try {
      return await opening
    } finally {
      // A failed load must not wedge this key: the next `open` retries.
      if (this.openings.get(info.key) === opening) this.openings.delete(info.key)
    }
  }

  /** Keep a freshly loaded / shared state's identity authoritative. */
  #refreshIdentity(state, info) {
    state.workspace.key = info.key
    state.workspace.root = info.root
    if (info.title) state.workspace.title = info.title
    this.infos.set(info.key, info)
    this.byCanonicalRoot.set(info.canonicalRoot, state)
  }

  /** First-load path: build the state, then publish it in the caches. */
  async #openFresh(info) {
    const state = await this.#load(info)
    this.#refreshIdentity(state, info)
    if (!this.disposed) this.states.set(info.key, state)
    return state
  }

  /** Cached state for a canonical root, when this workspace has been opened. */
  stateByCanonicalRoot(canonicalRoot) {
    return this.byCanonicalRoot.get(canonicalRoot)
  }

  /** Cached state for a key. */
  stateByKey(key) {
    return this.states.get(key)
  }

  /** Workspace info for a key. */
  infoByKey(key) {
    return this.infos.get(key)
  }

  /** All opened workspaces. */
  opened() {
    return [...this.states.values()]
  }

  /** @returns {Promise<object>} */
  async #load(info) {
    const key = info.key
    const file = this.mapPath(key)
    let raw
    let primary = null
    try {
      primary = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return createEmptyState(info)
      console.warn('[dsh-session-mapper] cannot read map.json:', error instanceof Error ? error.message : error)
      return createEmptyState(info)
    }

    try {
      raw = JSON.parse(primary)
    } catch {
      raw = undefined
    }
    if (raw !== undefined && isPlainObject(raw)) {
      const version = Number(raw.schemaVersion)
      if (Number.isFinite(version) && version > SCHEMA_VERSION) {
        console.warn(`[dsh-session-mapper] map.json schema v${version} is newer than this plugin (v${SCHEMA_VERSION}); opening read-only`)
        this.readOnlyKeys.add(key)
      }
      return normalizeState(raw, info)
    }

    // Corrupt primary: recover from the previous generation when possible.
    console.warn('[dsh-session-mapper] map.json is corrupt, trying map.bak.json')
    try {
      const backupRaw = JSON.parse(await readFile(this.backupPath(key), 'utf8'))
      await this.#quarantine(file)
      console.warn('[dsh-session-mapper] recovered workspace map from map.bak.json (layout restored)')
      return normalizeState(backupRaw, info)
    } catch {
      await this.#quarantine(file)
      console.warn('[dsh-session-mapper] no usable backup; starting from an empty sidecar')
      return createEmptyState(info)
    }
  }

  /** Move a corrupt file aside so the next write starts clean. */
  async #quarantine(file) {
    try {
      const target = path.join(path.dirname(file), `map.corrupt.${Date.now()}.json`)
      await rename(file, target)
    } catch {
      // best effort only
    }
  }

  /**
   * Mark a state dirty: bump the monotonic revision and schedule one write.
   * @param {object} state
   * @param {{immediate?: boolean}} [options]
   * @returns {number} the new revision
   */
  touch(state, options = {}) {
    state.revision += 1
    state.updatedAt = Date.now()
    // `immediate` callers (indexer batches, knowledge CRUD) do not wait for the
    // write; route the failure through the debouncer-style log rather than an
    // unhandled rejection. `map.saveLayout` additionally awaits `flush()`.
    if (options.immediate === true) {
      // Persist whatever object the store currently owns for this key. A caller
      // holding a state that lost a concurrent first-open race must never write
      // its old snapshot over the canonical one.
      const key = state.workspace.key
      const current = this.states.get(key)
      void this.saveNow(current === undefined ? state : current).catch(() => {})
    } else {
      this.scheduleSave(state)
    }
    return state.revision
  }

  /** Schedule the debounced write for one state. */
  scheduleSave(state) {
    const key = state.workspace.key
    let debouncer = this.debouncers.get(key)
    if (!debouncer) {
      // Do NOT capture `state` in this closure: resolve the store's current
      // state at write time. A debouncer created from an older state object
      // (concurrent first open) used to persist that stale snapshot on every
      // later flush, even when `touch()` was called with the winning state.
      debouncer = new Debouncer(() => {
        const current = this.states.get(key)
        return current === undefined ? undefined : this.saveNow(current)
      }, SIDECAR_DEBOUNCE_MS)
      this.debouncers.set(key, debouncer)
    }
    debouncer.schedule()
  }

  /**
   * Persist a state now (serialized per workspace; previous generation kept
   * as map.bak.json).
   *
   * The returned promise **rejects** when the write fails so callers such as
   * `map.saveLayout` can answer `E_INTERNAL` instead of ACKing a lost layout
   * (review P1-2). The per-key chain itself never rejects, so a failed write
   * cannot wedge later writes.
   * @param {object} state
   * @returns {Promise<void>}
   */
  saveNow(state) {
    const key = state.workspace.key
    // Safety net for the same bug class: always serialize the store's canonical
    // state for this key when it has one, never a stale object handed in.
    const canonical = this.states.get(key)
    const snapshot = canonical !== undefined && canonical !== state ? canonical : state
    if (this.readOnlyKeys.has(key)) return Promise.resolve()
    const previous = this.writeChains.get(key) ?? Promise.resolve()
    const write = previous.then(async () => {
      const file = this.mapPath(key)
      try {
        await ensureDir(this.stateDir(key))
        try {
          await copyFile(file, this.backupPath(key))
        } catch (error) {
          if (error?.code !== 'ENOENT') console.warn('[dsh-session-mapper] could not refresh map.bak.json:', error)
        }
        await this.writeFileAtomic(file, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o644 })
        this.writeErrors.delete(key)
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error))
        failure.path = file
        this.writeErrors.set(key, failure)
        console.warn('[dsh-session-mapper] failed to persist map.json:', failure.message)
        throw failure
      }
    })
    // Keep the chain alive across failures; callers observe `write` directly.
    this.writeChains.set(key, write.catch(() => {}))
    return write
  }

  /**
   * Flush a pending debounced write for one key and surface a write failure
   * (the debounce task itself only logs, because no RPC is attached to it).
   * @param {string} key
   */
  async flush(key) {
    const debouncer = this.debouncers.get(key)
    if (debouncer) await debouncer.flush()
    const chain = this.writeChains.get(key)
    if (chain) await chain
    const failure = this.writeErrors.get(key)
    if (failure !== undefined) throw failure
  }

  /** Flush every pending layout/reference write (plugin unload, tests). */
  async flushAll() {
    await Promise.all([...this.debouncers.values()].map((debouncer) => debouncer.flush()))
    await Promise.all([...this.writeChains.values()])
    const failures = [...this.writeErrors.entries()]
    if (failures.length > 0) {
      const [key, failure] = failures[0]
      throw Object.assign(failure, { workspaceKey: key })
    }
  }

  /** Drop cached states (tests / dispose). */
  dispose() {
    this.disposed = true
    this.openings.clear()
    for (const debouncer of this.debouncers.values()) debouncer.cancel()
    this.debouncers.clear()
    this.states.clear()
    this.infos.clear()
    this.byCanonicalRoot.clear()
    this.readOnlyKeys.clear()
    this.writeErrors.clear()
    this.writeChains.clear()
  }
}

/** Ensure the `$DSH_HOME/session-map` root exists. */
export async function ensureSidecarRoot(homeDir) {
  const rootDir = path.join(homeDir, 'session-map')
  await mkdir(rootDir, { recursive: true })
  return rootDir
}
