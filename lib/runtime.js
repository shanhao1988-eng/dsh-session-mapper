/**
 * Host-side runtime: owns the resolved `$DSH_HOME`, settings, per-workspace
 * sidecar/knowledge state, the reference indexer and the summarizer.
 *
 * `index.js` (the plugin entry) keeps the RPC envelope/owner handling and calls
 * the methods here; every method throws `AppError` on business failures and
 * returns the plain `value` of the frozen contract.
 */

import { resolveDshHome, WorkspaceResolver, comparisonKey, samePath, isInside, slashPath, headerInWorkspace } from './paths.js'
import { SettingsStore } from './settings.js'
import { SidecarStore } from './sidecar.js'
import { KnowledgeStore, normalizeSource, toKnowledgeListItem, DEFAULT_KNOWLEDGE_DIR, validateTitle } from './knowledge.js'
import { SessionIndexer } from './indexer.js'
import { KnowledgeSummarizer } from './summarizer.js'
import { ChildTitler } from './titler.js'
import * as mapApi from './map.js'
import { AppError, ERROR_CODES } from './errors.js'
import { isPlainObject, PLUGIN_VERSION } from './util.js'
import { clearAllManualUnread, clearManualUnread, ensureUnreadState, pruneUnreadState, setManualUnread, setReadAt, unreadSnapshot } from './unread.js'
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

const MAX_WORKSPACE_ROOT_CHARS = 4096
const MAX_ID_CHARS = 256
const MAX_QUERY_CHARS = 200
/** Hard cap for one `map.unreadStates` request (toolbar dropdown workspace list). */
const MAX_UNREAD_WORKSPACES = 64
/** Hard cap for one `map.markRead` batch (clients should use `map.markAllRead`). */
export const MAX_MARK_READ_IDS = 2000
/** `knowledge.adopt` source-file size cap (UX v2 spec §2). */
export const MAX_ADOPT_BYTES = 2 * 1024 * 1024

/** `fs.browse`: hard cap of entries returned for one directory listing. */
export const MAX_BROWSE_ENTRIES = 2000

/**
 * Entry names `fs.browse` never lists (system folders that are unreadable or
 * meaningless to a Markdown picker). Compared lower-case because Windows file
 * names are case-insensitive and the system caps differ across locales.
 */
export const FS_BROWSE_SKIP_NAMES = new Set(['system volume information', 'config.msi', 'recovery'])

/**
 * Directory names `fs.browse` never lists. Any directory whose name starts
 * with `.` is skipped too (`.git`, `.venv`, `.next`…); the explicit list keeps
 * the contract visible.
 */
export const FS_BROWSE_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.dsh',
  '.next',
  '.venv',
  '__pycache__',
])

/** Shortcut ids/labels in their fixed display order (canvas spec §2.1). */
const BROWSE_SHORTCUTS = [
  { id: 'workspace', label: '工作区' },
  { id: 'knowledge', label: '知识目录' },
  { id: 'home', label: '主目录' },
  { id: 'desktop', label: '桌面' },
  { id: 'documents', label: '文档' },
  { id: 'downloads', label: '下载' },
]

/** Require a plain-object payload. */
function requirePayload(payload) {
  if (!isPlainObject(payload)) throw new AppError(ERROR_CODES.INVALID, 'payload must be an object')
  return payload
}

/** Require a non-empty string field, with a length cap. */
function requireString(payload, key, { max = 4096, trim = true } = {}) {
  const value = payload?.[key]
  if (typeof value !== 'string') throw new AppError(ERROR_CODES.INVALID, `${key} must be a string`)
  const text = trim ? value.trim() : value
  if (text === '') throw new AppError(ERROR_CODES.INVALID, `${key} must not be empty`)
  if (text.length > max) throw new AppError(ERROR_CODES.INVALID, `${key} is too long (max ${max})`)
  return text
}

/** Optional string field helper. */
function optionalString(payload, key, { max = 4096 } = {}) {
  const value = payload?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new AppError(ERROR_CODES.INVALID, `${key} must be a string`)
  if (value.length > max) throw new AppError(ERROR_CODES.INVALID, `${key} is too long (max ${max})`)
  return value
}

/**
 * Validate `config.knowledge` (plain object) into summarizer options.
 * @param {unknown} knowledge
 */
export function normalizeKnowledgeConfig(knowledge) {
  const source = isPlainObject(knowledge) ? knowledge : {}
  const config = {}
  if (typeof source.provider === 'string' && source.provider.trim() !== '') config.provider = source.provider.trim()
  if (typeof source.model === 'string' && source.model.trim() !== '') config.model = source.model.trim()
  // `off | low | high | max` for DeepSeek; the llm service validates the exact
  // route and the summarizer drops the option when a model rejects it.
  if (typeof source.reasoningEffort === 'string' && source.reasoningEffort.trim() !== '') {
    config.reasoningEffort = source.reasoningEffort.trim()
  }
  for (const key of ['maxSourceChars', 'chunkChars', 'maxChunks', 'maxTokens']) {
    const value = Number(source[key])
    if (Number.isFinite(value) && value > 0) config[key] = Math.floor(value)
  }
  return config
}

/**
 * Session ids belonging to one workspace out of a
 * `sessionQuery.listSessions()` page. Native registry ownership decides when
 * the build can answer it (DSH 0.4 decoupled membership from `cwd`); otherwise
 * the historical exact cwd match applies (see `headerInWorkspace`).
 * Includes archived sessions (the corpus listing is not archive-filtered) and
 * subagent sessions; the client filters what it displays.
 * @param {unknown[]} records
 * @param {string} workspaceRoot
 * @param {object} [ctx] - host context (registry lookup); omitted → cwd only
 * @returns {string[]}
 */
export function workspaceSessionIds(records, workspaceRoot, ctx) {
  const ids = []
  for (const record of Array.isArray(records) ? records : []) {
    const header = record?.header
    if (!isPlainObject(header) || typeof header.id !== 'string' || header.id === '') continue
    if (!headerInWorkspace(ctx, header, workspaceRoot)) continue
    ids.push(header.id)
  }
  return ids
}

/** Validate/normalize `map.markRead`'s `at` (defaults to now). */
function readTimestampAt(body) {
  const value = body.at
  if (value === undefined || value === null) return Date.now()
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new AppError(ERROR_CODES.INVALID, 'at must be a positive finite millisecond timestamp')
  }
  return Math.floor(value)
}

/**
 * Collect `sessionId` / `sessionIds` from a `map.markRead` payload.
 * @returns {string[]} unique, non-empty session ids
 */
function collectReadSessionIds(body) {
  const ids = []
  const push = (value) => {
    if (typeof value !== 'string') throw new AppError(ERROR_CODES.INVALID, 'sessionId must be a string')
    const id = value.trim()
    if (id === '') throw new AppError(ERROR_CODES.INVALID, 'sessionId must not be empty')
    if (id.length > MAX_ID_CHARS) throw new AppError(ERROR_CODES.INVALID, `sessionId is too long (max ${MAX_ID_CHARS})`)
    if (!ids.includes(id)) ids.push(id)
  }
  if (body.sessionId !== undefined && body.sessionId !== null) push(body.sessionId)
  if (body.sessionIds !== undefined && body.sessionIds !== null) {
    if (!Array.isArray(body.sessionIds)) {
      throw new AppError(ERROR_CODES.INVALID, 'sessionIds must be an array of strings')
    }
    if (body.sessionIds.length > MAX_MARK_READ_IDS) {
      throw new AppError(ERROR_CODES.INVALID, `sessionIds exceeds ${MAX_MARK_READ_IDS} entries`)
    }
    for (const value of body.sessionIds) push(value)
  }
  return ids
}

/**
 * Require the single `sessionId` of `map.markUnread` (same id shape rule as
 * `map.markRead`; the flag is a user intent, so existence is not checked here —
 * the workspace prune removes ids that disappear later).
 * @param {{sessionId?: unknown}} body
 * @returns {string}
 */
function requireSessionId(body) {
  const value = body.sessionId
  if (typeof value !== 'string') throw new AppError(ERROR_CODES.INVALID, 'sessionId must be a string')
  const id = value.trim()
  if (id === '') throw new AppError(ERROR_CODES.INVALID, 'sessionId must not be empty')
  if (id.length > MAX_ID_CHARS) throw new AppError(ERROR_CODES.INVALID, `sessionId is too long (max ${MAX_ID_CHARS})`)
  return id
}

/**
 * Validate `map.markRead`'s optional `clearManual` flag (docs/reference.md;
 * default `false` — the automatic "left the session" mark must keep the flag).
 * @param {{clearManual?: unknown}} body
 * @returns {boolean}
 */
function clearManualFlag(body) {
  const value = body.clearManual
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw new AppError(ERROR_CODES.INVALID, 'clearManual must be a boolean')
  return value
}

/**
 * Validate `knowledge.adopt`'s optional `allowExternal` flag (default `false`;
 * only an explicit `true` unlocks workspace-external absolute paths).
 * @param {{allowExternal?: unknown}} body
 * @returns {boolean}
 */
function allowExternalFlag(body) {
  const value = body.allowExternal
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw new AppError(ERROR_CODES.INVALID, 'allowExternal must be a boolean')
  return value
}

/** Stable browse ordering: name ascending, case-insensitive, then exact string. */
function compareEntryNames(left, right) {
  const a = left.name.toLowerCase()
  const b = right.name.toLowerCase()
  if (a !== b) return a < b ? -1 : 1
  if (left.name !== right.name) return left.name < right.name ? -1 : 1
  return 0
}

/** `fs.browse` roots: the drive letters that exist, or `/` off Windows. */
async function listBrowseRoots() {
  if (process.platform !== 'win32') return [{ name: '/', path: '/' }]
  const roots = []
  for (let code = 'A'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code += 1) {
    const letter = String.fromCharCode(code)
    const rootPath = `${letter}:\\`
    const info = await stat(rootPath).catch(() => undefined)
    if (info !== undefined && info.isDirectory()) roots.push({ name: `${letter}:`, path: rootPath })
  }
  return roots
}

/** Parent absolute path of a browsed directory (`null` at the filesystem root). */
function browseParentOf(absolute) {
  const parent = path.dirname(absolute)
  return parent === absolute ? null : parent
}

/** Map a filesystem failure to the `fs.browse` business error (spec §2.1). */
function browseFsError(error, target, what) {
  const code = error?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new AppError(ERROR_CODES.NOT_FOUND, `${what} not found: ${target}`, { path: target })
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new AppError(ERROR_CODES.FORBIDDEN, `access denied: ${target}`, { path: target })
  }
  return new AppError(
    ERROR_CODES.INTERNAL,
    `${what} failed: ${error instanceof Error ? error.message : String(error)}`,
    { path: target },
  )
}

/** SessionMapRuntime: one instance per plugin activation. */
export class SessionMapRuntime {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context
   * @param {Record<string, unknown>} [config] - plugin config from cordis.patch.yml
   */
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = isPlainObject(config) ? config : {}
    /** @type {Map<string, object>} canonical root -> workspace entry */
    this.workspaces = new Map()
    /** @type {Map<string, Promise<object>>} canonical root -> in-flight first open (single-flight) */
    this.openingWorkspaces = new Map()
    this.disposed = false
    this.initError = undefined
    this.ready = this.#initialize().catch((error) => {
      this.initError = error
      console.warn('[dsh-session-mapper] runtime initialization failed:', error)
      return this
    })
  }

  async #initialize() {
    this.homeDir = await resolveDshHome(this.config)
    this.settings = new SettingsStore(this.homeDir)
    await this.settings.load()
    this.sidecar = new SidecarStore(this.homeDir)
    this.workspaceResolver = new WorkspaceResolver(this.ctx, {
      extraWorkspaces: Array.isArray(this.config.extraWorkspaces) ? this.config.extraWorkspaces : [],
      ...(Number.isFinite(this.config.workspaceAllowlistTtlMs) ? { ttlMs: this.config.workspaceAllowlistTtlMs } : {}),
    })
    this.indexer = new SessionIndexer(this)
    this.summarizer = new KnowledgeSummarizer(this, normalizeKnowledgeConfig(this.config.knowledge))
    this.titler = new ChildTitler(this, { homeDir: this.homeDir })
    console.log(`[dsh-session-mapper] host runtime ready (DSH_HOME=${this.homeDir})`)
    return this
  }

  /** Subscribe to native session events (observe-only), once the runtime is ready. */
  attach() {
    void this.ready.then(() => {
      if (this.disposed) return
      try {
        this.indexer.attach()
      } catch (error) {
        console.warn('[dsh-session-mapper] failed to attach session/event listener:', error instanceof Error ? error.message : error)
      }
    })
  }

  /** No-op hook the indexer can call after it mutates a workspace sidecar. */
  notifyWorkspaceChanged(_workspace) {
    // Reserved for future push-based invalidation; deltas are polled by the client.
  }

  /** `ping` value: version + capability flags. */
  pingValue() {
    const has = (name) => {
      try {
        return Boolean(this.ctx?.get?.(name))
      } catch {
        return false
      }
    }
    return {
      version: PLUGIN_VERSION,
      capabilities: {
        host: true,
        llm: has('llm'),
        sessionQuery: has('sessionQuery'),
        workspaceRegistry: has('workspaceRegistry'),
        // Child-title dependencies (soft: the titler degrades when missing).
        sessionTitle: has('sessionTitle'),
        sessions: has('sessions'),
      },
    }
  }

  /** Forward one native session event to the child titler (observe-only). */
  notifySessionEvent(session, event) {
    try {
      void this.titler?.maybeApplyFirstMessage?.(session, event)
    } catch (error) {
      console.warn('[dsh-session-mapper] titler listener failed:', error instanceof Error ? error.message : error)
    }
  }

  /** `fork.childCreated`: build the default title + persist the pending record. */
  async forkChildCreated(payload) {
    await this.ensureReady()
    const body = requirePayload(payload)
    const workspaceRoot = requireString(body, 'workspaceRoot', { max: MAX_WORKSPACE_ROOT_CHARS })
    const childId = requireString(body, 'childId', { max: MAX_ID_CHARS })
    const parentId = requireString(body, 'parentId', { max: MAX_ID_CHARS })
    const parentTitle = optionalString(body, 'parentTitle', { max: 2000 }) ?? ''
    const forkedAt = body.forkedAt
    // Client-supplied workspace titles for de-duplication (docs/usage.md#fork-titles-and-lineage
    // §2 "修订 B"): the Host must not replay session logs for this. The titler
    // normalizes/bounds the list; a malformed value only weakens the ` #n` suffix.
    const knownTitles = Array.isArray(body.knownTitles) ? body.knownTitles : undefined
    return this.titler.registerChild({ workspaceRoot, childId, parentId, parentTitle, forkedAt, knownTitles })
  }

  /** `title.pending`: pending child-title records (debug/acceptance surface). */
  async titlePending(payload) {
    await this.ensureReady()
    const body = isPlainObject(payload) ? payload : {}
    let workspaceKey
    if (body.workspaceRoot !== undefined && body.workspaceRoot !== null) {
      if (typeof body.workspaceRoot !== 'string') throw new AppError(ERROR_CODES.INVALID, 'workspaceRoot must be a string')
      const info = await this.workspaceResolver.resolve(body.workspaceRoot)
      workspaceKey = info.key
    }
    return { items: await this.titler.pendingItems({ workspaceKey }) }
  }

  /** Await initialization and surface a stored startup failure. */
  async ensureReady() {
    await this.ready
    if (this.initError !== undefined) {
      throw new AppError(
        ERROR_CODES.INTERNAL,
        `plugin runtime failed to initialize: ${this.initError instanceof Error ? this.initError.message : String(this.initError)}`,
      )
    }
    return this
  }

  /**
   * Resolve + lazily open a workspace (validates against the allowlist).
   *
   * Single-flight per canonical root: the client fires several RPCs at page
   * start (`map.load` + `index.refresh` + `settings`…), and without this dedupe
   * two concurrent first opens built two workspace entries — each holding a
   * different sidecar state and registering independently with the indexer.
   * Concurrent callers now await one open and share the same object.
   * @param {unknown} workspaceRoot
   * @returns {Promise<object>} workspace entry
   */
  async openWorkspace(workspaceRoot) {
    await this.ensureReady()
    if (this.disposed) throw new AppError(ERROR_CODES.INTERNAL, 'plugin runtime is disposed')
    if (typeof workspaceRoot !== 'string') throw new AppError(ERROR_CODES.INVALID, 'workspaceRoot must be a string')
    if (workspaceRoot.length > MAX_WORKSPACE_ROOT_CHARS) throw new AppError(ERROR_CODES.INVALID, 'workspaceRoot is too long')
    const info = await this.workspaceResolver.resolve(workspaceRoot)
    const existing = this.workspaces.get(info.canonicalRoot)
    if (existing !== undefined) {
      this.refreshWorkspace(existing, info)
      return existing
    }
    const inFlight = this.openingWorkspaces.get(info.canonicalRoot)
    if (inFlight !== undefined) return inFlight
    const opening = this.#openWorkspace(info)
    this.openingWorkspaces.set(info.canonicalRoot, opening)
    try {
      return await opening
    } finally {
      // A failed open must not wedge this workspace: the next call retries.
      if (this.openingWorkspaces.get(info.canonicalRoot) === opening) this.openingWorkspaces.delete(info.canonicalRoot)
    }
  }

  /** Keep a cached workspace entry in sync with the freshly resolved info. */
  refreshWorkspace(workspace, info) {
    workspace.info = info
    const dirName = this.settings.get().knowledgeDir || DEFAULT_KNOWLEDGE_DIR
    if (workspace.kstore.dirName !== dirName) {
      workspace.kstore = new KnowledgeStore({ root: info.root, dirName })
    }
    return workspace
  }

  /** First-open path: sidecar state + knowledge store + indexer registration. */
  async #openWorkspace(info) {
    const state = await this.sidecar.open(info)
    if (this.disposed) throw new AppError(ERROR_CODES.INTERNAL, 'plugin runtime is disposed')
    // Defensive: another path may have published the entry while the sidecar
    // load was in flight (shared-sidecar identity is the same object anyway).
    const published = this.workspaces.get(info.canonicalRoot)
    if (published !== undefined) return this.refreshWorkspace(published, info)
    const dirName = this.settings.get().knowledgeDir || DEFAULT_KNOWLEDGE_DIR
    const kstore = new KnowledgeStore({ root: info.root, dirName })
    const workspace = { info, state, kstore, sidecar: this.sidecar }
    this.workspaces.set(info.canonicalRoot, workspace)
    this.indexer.registerWorkspace(workspace)
    return workspace
  }

  /** Extract `workspaceRoot` from a payload and open the workspace. */
  async workspaceFrom(payload) {
    const body = requirePayload(payload)
    const root = requireString(body, 'workspaceRoot', { max: MAX_WORKSPACE_ROOT_CHARS })
    return this.openWorkspace(root)
  }

  /** `map.load` */
  async mapLoad(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const sessionRecords = await this.prepareUnreadState(workspace)
    const value = await mapApi.buildMapLoad(this, workspace)
    // First map open kicks the background backfill (design §4.4); reuse the
    // session listing the unread cleanup already fetched when possible.
    if (workspace.backfillStarted !== true) {
      workspace.backfillStarted = true
      const currentSessionId = typeof body.currentSessionId === 'string' ? body.currentSessionId : undefined
    void this.indexer.refresh(workspace, { currentSessionId, records: sessionRecords }).catch((error) => {
        console.warn('[dsh-session-mapper] initial backfill failed:', error instanceof Error ? error.message : error)
      })
    }
    return value
  }

  /**
   * First-`map.load` unread preparation (docs/usage.md#status-waiting-and-unread):
   *  - initialize `unreadBaselineAt` once so existing completed sessions count
   *    as read instead of flooding the UI;
   *  - drop `activity`/`reads`/`manualUnread` entries whose session no longer
   *    exists in this workspace (bounded growth; the corpus listing is
   *    authoritative).
   * @param {object} workspace - runtime workspace entry
   * @returns {Promise<unknown[]|undefined>} the session listing (reused by the backfill)
   */
  async prepareUnreadState(workspace) {
    const { state } = workspace
    ensureUnreadState(state)
    let changed = false
    if (state.unreadBaselineAt <= 0) {
      state.unreadBaselineAt = Date.now()
      changed = true
    }
    let records
    if (workspace.unreadPruned !== true) {
      try {
        records = await this.listSessionRecords()
      } catch (error) {
        console.warn('[dsh-session-mapper] could not list sessions for unread cleanup:', error instanceof Error ? error.message : error)
      }
      if (records !== undefined) {
        workspace.unreadPruned = true
        if (pruneUnreadState(state, new Set(workspaceSessionIds(records, workspace.info.root, this.ctx)))) changed = true
      }
    }
    if (changed) workspace.sidecar.touch(state, { immediate: true })
    return records
  }

  /** `sessionQuery.listSessions()` when the service is available. */
  async listSessionRecords() {
    const sessionQuery = this.ctx?.get?.('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery.listSessions !== 'function') return undefined
    return sessionQuery.listSessions()
  }

  /** `map.delta` */
  async mapDelta(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const value = await mapApi.buildMapDelta(this, workspace, body.sinceRevision)
    // Fallback delivery for titles produced while the native `sessionTitle`
    // service / live session was unavailable (design §2 phase B step 6).
    const titleUpdates = await this.titler.takeReadyTitles(workspace.info.key)
    if (titleUpdates.length > 0) value.titleUpdates = titleUpdates
    return value
  }

  /**
   * Flush one workspace's sidecar write and surface a failure as `E_INTERNAL`
   * with the sidecar path + reason (never ACK a state that was not persisted).
   * @param {object} workspace - runtime workspace entry
   * @param {string} what - section name for the error message, e.g. `layout`
   */
  async flushSidecar(workspace, what) {
    try {
      await this.sidecar.flush(workspace.info.key)
    } catch (error) {
      throw new AppError(
        ERROR_CODES.INTERNAL,
        `failed to persist the map ${what}: ${error instanceof Error ? error.message : String(error)}`,
        {
          path: this.sidecar.mapPath(workspace.info.key),
          reason: error instanceof Error ? error.message : String(error),
        },
      )
    }
  }

  /**
   * `map.saveLayout`.
   *
   * The write is flushed synchronously so a failed persist surfaces as
   * `E_INTERNAL` (with the sidecar path and reason) instead of ACKing a layout
   * that was never saved (review P1-2).
   */
  async mapSaveLayout(payload) {
    const workspace = await this.workspaceFrom(payload)
    const value = mapApi.saveLayout(workspace, requirePayload(payload))
    await this.flushSidecar(workspace, 'layout')
    return value
  }

  /** `map.resetLayout` (also flushed, see `map.saveLayout`). */
  async mapResetLayout(payload) {
    const workspace = await this.workspaceFrom(payload)
    const value = mapApi.resetLayout(workspace)
    await this.flushSidecar(workspace, 'layout')
    return value
  }

  /**
   * `map.recordForkParent`: persist the fork lineage of a child session the
   * plugin itself forked (platform 0.2.2 no longer writes `parentSession`).
   * Flushed synchronously so a lost write surfaces instead of silently
   * dropping the only lineage record (docs/architecture.md#compatibility).
   */
  async mapRecordForkParent(payload) {
    const workspace = await this.workspaceFrom(payload)
    const value = mapApi.recordForkParent(workspace, requirePayload(payload))
    await this.flushSidecar(workspace, 'fork lineage')
    return value
  }

  /** `map.forgetForkParent`: drop one recorded fork lineage entry. */
  async mapForgetForkParent(payload) {
    const workspace = await this.workspaceFrom(payload)
    const value = mapApi.forgetForkParent(workspace, requirePayload(payload))
    await this.flushSidecar(workspace, 'fork lineage')
    return value
  }

  /**
   * `map.markRead`: record that the user has seen one or more sessions
   * (`{workspaceRoot, sessionId?, sessionIds?, at?, clearManual?}`,
   * docs/usage.md#status-waiting-and-unread, docs/reference.md).
   * `at` defaults to now; read marks are monotonic (an older timestamp never
   * moves the marker backwards), so repeated/idempotent calls are cheap.
   * `clearManual: true` also drops the explicit "mark as unread" flags of the
   * same sessions (opening a session / explicit "mark as read"); the automatic
   * leave-session mark omits it so a manual flag survives navigation.
   * @returns {Promise<{revision: number}>}
   */
  async mapMarkRead(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const at = readTimestampAt(body)
    const clearManual = clearManualFlag(body)
    const sessionIds = collectReadSessionIds(body)
    if (sessionIds.length === 0) {
      throw new AppError(ERROR_CODES.INVALID, 'map.markRead needs sessionId or sessionIds')
    }
    let changed = false
    for (const sessionId of sessionIds) {
      if (setReadAt(workspace.state, sessionId, at)) changed = true
      if (clearManual && clearManualUnread(workspace.state, sessionId)) changed = true
    }
    if (!changed) return { revision: workspace.state.revision }
    const revision = workspace.sidecar.touch(workspace.state)
    await this.flushSidecar(workspace, 'read state')
    return { revision }
  }

  /**
   * `map.markUnread`: explicit "mark as unread" flag for one session
   * (`{workspaceRoot, sessionId}`, docs/reference.md). Idempotent: an existing flag
   * keeps its original timestamp and leaves the revision untouched.
   * @returns {Promise<{revision: number, manualUnreadAt: number}>}
   */
  async mapMarkUnread(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const sessionId = requireSessionId(body)
    if (!setManualUnread(workspace.state, sessionId, Date.now())) {
      const existing = workspace.state.manualUnread?.[sessionId]
      // `setManualUnread` only refuses an already-present flag or an unusable id;
      // a value that is not a stored number means the id cannot be a map key.
      if (typeof existing !== 'number') {
        throw new AppError(ERROR_CODES.INVALID, 'sessionId is not a valid session id', { sessionId })
      }
      return { revision: workspace.state.revision, manualUnreadAt: existing }
    }
    const revision = workspace.sidecar.touch(workspace.state)
    await this.flushSidecar(workspace, 'unread flag')
    return { revision, manualUnreadAt: workspace.state.manualUnread[sessionId] }
  }

  /**
   * `map.markAllRead`: mark every session of this workspace read, including
   * archived and subagent sessions (the client filters what it displays), and
   * drop every explicit "mark as unread" flag (docs/reference.md). The flags are
   * cleared even when the session listing is empty or no longer contains them.
   * @returns {Promise<{revision: number}>}
   */
  async mapMarkAllRead(payload) {
    const workspace = await this.workspaceFrom(payload)
    const records = await this.listSessionRecords()
    if (records === undefined) {
      throw new AppError(ERROR_CODES.INTERNAL, 'sessionQuery service is unavailable on this host')
    }
    const sessionIds = workspaceSessionIds(records, workspace.info.root, this.ctx)
    const now = Date.now()
    let changed = false
    for (const sessionId of sessionIds) {
      if (setReadAt(workspace.state, sessionId, now)) changed = true
    }
    if (clearAllManualUnread(workspace.state)) changed = true
    if (!changed) return { revision: workspace.state.revision }
    const revision = workspace.sidecar.touch(workspace.state)
    await this.flushSidecar(workspace, 'read state')
    return { revision }
  }

  /**
   * `map.unreadStates`: read-only unread snapshots for the toolbar workspace
   * dropdown, so the client can compute "N 条未读" for every workspace without
   * loading each map. Only allowlisted roots are answered; unknown/untrusted
   * roots are silently omitted (the client shows no badge for them). This never
   * writes a sidecar and never triggers per-workspace indexing.
   * @returns {Promise<{states: Record<string, object>, at: number}>}
   */
  async mapUnreadStates(payload) {
    await this.ensureReady()
    const body = isPlainObject(payload) ? payload : {}
    const roots = Array.isArray(body.workspaces) ? body.workspaces : []
    if (roots.length > MAX_UNREAD_WORKSPACES) {
      throw new AppError(ERROR_CODES.INVALID, `workspaces must not contain more than ${MAX_UNREAD_WORKSPACES} entries`)
    }
    const states = {}
    for (const raw of roots) {
      if (typeof raw !== 'string' || raw.trim() === '') continue
      try {
        const info = await this.workspaceResolver.resolve(raw)
        const state = await this.sidecar.open(info)
        const snapshot = unreadSnapshot(state)
        // `initialized=false` means the plugin has never managed this workspace
        // (no baseline yet): the client treats it as "no unread" instead of
        // counting the whole history.
        states[raw] = { ...snapshot, initialized: snapshot.unreadBaselineAt > 0 }
      } catch {
        // Unknown / untrusted root: omit it.
      }
    }
    return { states, at: Date.now() }
  }

  /** `index.refresh` */
  async indexRefresh(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const currentSessionId = optionalString(body, 'currentSessionId', { max: MAX_ID_CHARS })
    return this.indexer.refresh(workspace, { currentSessionId })
  }

  /** `index.status` (extra endpoint, design §4.3) */
  async indexStatus(payload) {
    const workspace = await this.workspaceFrom(payload)
    return mapApi.indexStatusOf(workspace.state)
  }

  /** `knowledge.generate` */
  async knowledgeGenerate(payload, context = {}) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const sourceKind = body.sourceKind
    if (sourceKind !== 'session' && sourceKind !== 'knowledge') {
      throw new AppError(ERROR_CODES.INVALID, 'sourceKind must be "session" or "knowledge"')
    }
    const sourceId = requireString(body, 'sourceId', { max: MAX_ID_CHARS })
    const topic = optionalString(body, 'topic', { max: 4000 })
    const instructions = optionalString(body, 'instructions', { max: 8000 })
    const draftId = optionalString(body, 'draftId', { max: MAX_ID_CHARS })
    const result = await this.summarizer.generate(
      workspace,
      { sourceKind, sourceId, topic, instructions, draftId },
      { signal: context.signal },
    )
    return result.value
  }

  /** `knowledge.save` (idempotent per `draftId`, design §4.3). */
  async knowledgeSave(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const draftId = requireString(body, 'draftId', { max: MAX_ID_CHARS })
    const workspaceKey = workspace.info.key

    const existingId = this.summarizer.drafts.savedKnowledgeId(workspaceKey, draftId)
    if (existingId !== undefined) {
      try {
        const existing = await workspace.kstore.read(existingId)
        return {
          id: existing.id,
          path: existing.relPath,
          title: existing.title,
          createdAt: existing.createdAt,
        }
      } catch {
        // The idempotently-saved file disappeared: fall through and save again.
      }
    }

    const draft = this.summarizer.drafts.get(workspaceKey, draftId)
    let title = optionalString(body, 'title', { max: 300 })
    if (title === undefined || title.trim() === '') title = draft?.title
    const markdownInput = optionalString(body, 'markdown', { max: 2 * 1024 * 1024 })
    const markdown = markdownInput !== undefined && markdownInput.trim() !== '' ? markdownInput : draft?.markdown
    if (typeof title !== 'string' || title.trim() === '') {
      throw new AppError(ERROR_CODES.INVALID, 'knowledge.save needs a title (payload or generate draft)')
    }
    if (typeof markdown !== 'string' || markdown.trim() === '') {
      throw new AppError(ERROR_CODES.INVALID, 'knowledge.save needs markdown (payload or generate draft)')
    }
    const tags = Array.isArray(body.tags) ? body.tags : undefined
    const source = normalizeSource(body.source) ?? draft?.source ?? null
    const record = await workspace.kstore.create({
      title: validateTitle(title),
      markdown,
      tags,
      source,
    })
    this.summarizer.drafts.markSaved(workspaceKey, draftId, record.id)
    workspace.sidecar.touch(workspace.state)
    this.notifyWorkspaceChanged(workspace)
    return {
      id: record.id,
      path: record.relPath,
      title: record.title,
      createdAt: record.createdAt,
    }
  }

  /**
   * Best-effort display title for one session (used as `source.title` by
   * `knowledge.adopt`; same service/usage as the summarizer).
   * @param {string} sessionId
   * @returns {Promise<string>}
   */
  async #sessionTitleFor(sessionId) {
    const sessionQuery = this.ctx?.get?.('sessionQuery')
    if (sessionQuery !== undefined && typeof sessionQuery.readTitleSnapshot === 'function') {
      try {
        const snapshot = await sessionQuery.readTitleSnapshot(sessionId)
        if (typeof snapshot?.title === 'string' && snapshot.title.trim() !== '') {
          return snapshot.title.trim()
        }
      } catch {
        // A missing title is cosmetic; the session id is still a usable label.
      }
    }
    return sessionId
  }

  /**
   * Validate one workspace-external absolute Markdown path for
   * `knowledge.adopt` with `allowExternal: true` (§2.2): after `realpath` it
   * must be a regular `.md` file of at most 2 MiB. The returned `origin` is the
   * canonical absolute path with POSIX separators, so different spellings of
   * the same file dedupe to one knowledge document.
   *
   * @param {string} rawPath - RPC-supplied absolute path
   * @returns {Promise<{absPath: string, relPath: string, inKnowledgeDir: boolean, origin: string}>}
   */
  async #resolveExternalAdoptSource(rawPath) {
    let absolute
    try {
      absolute = path.resolve(rawPath)
    } catch {
      throw new AppError(ERROR_CODES.INVALID, 'path is not a valid file path', { path: rawPath })
    }
    let real
    try {
      real = await realpath(absolute)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw new AppError(ERROR_CODES.NOT_FOUND, `file not found: ${rawPath}`, { path: rawPath })
      }
      throw new AppError(
        ERROR_CODES.INVALID,
        `cannot resolve path: ${error instanceof Error ? error.message : String(error)}`,
        { path: rawPath },
      )
    }
    if (path.extname(real).toLowerCase() !== '.md') {
      throw new AppError(ERROR_CODES.INVALID, 'only Markdown (.md) files can be adopted', { path: rawPath })
    }
    const info = await stat(real).catch(() => undefined)
    if (info === undefined) throw new AppError(ERROR_CODES.NOT_FOUND, `file not found: ${rawPath}`, { path: rawPath })
    if (!info.isFile()) {
      throw new AppError(ERROR_CODES.INVALID, 'path does not point to a regular file', { path: rawPath })
    }
    if (info.size > MAX_ADOPT_BYTES) {
      throw new AppError(ERROR_CODES.INVALID, `file is larger than ${MAX_ADOPT_BYTES} bytes`, {
        path: rawPath,
        size: info.size,
        limit: MAX_ADOPT_BYTES,
      })
    }
    const origin = slashPath(real)
    // `relPath` only feeds the title fallback for a copy; `origin` is explicit.
    return { absPath: real, relPath: origin, inKnowledgeDir: false, origin }
  }

  /**
   * Validate + canonicalize one `knowledge.adopt` source path (spec §2).
   *
   * The path may be workspace-relative or absolute; it must be a `.md` file
   * inside the workspace (both lexically and after `realpath`) and at most
   * 2 MiB. Files that are direct children of the knowledge directory are
   * reported as `inKnowledgeDir` (frontmatter is completed in place).
   *
   * With `allowExternal: true`, an absolute path outside the workspace is
   * accepted through `#resolveExternalAdoptSource`; relative paths and paths
   * that only escape via `..` still resolve against the workspace.
   *
   * @param {object} workspace - runtime workspace entry
   * @param {string} rawPath - RPC-supplied path
   * @param {{allowExternal?: boolean}} [options]
   * @returns {Promise<{absPath: string, relPath: string, inKnowledgeDir: boolean, origin?: string}>}
   */
  async #resolveAdoptSource(workspace, rawPath, { allowExternal = false } = {}) {
    const root = workspace.info.root
    if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\u0000')) {
      throw new AppError(ERROR_CODES.INVALID, 'path must be a non-empty string')
    }
    const absoluteInput = path.isAbsolute(rawPath)
    let absolute
    try {
      absolute = absoluteInput ? path.resolve(rawPath) : path.resolve(root, rawPath)
    } catch {
      throw new AppError(ERROR_CODES.INVALID, 'path is not a valid file path', { path: rawPath })
    }
    // Accept the spelling the workspace was registered with and its canonical
    // form (a workspace root may itself be reached through a junction).
    const realRoot = await realpath(root).catch(() => undefined)
    const lexicallyInside = isInside(root, absolute) || (realRoot !== undefined && isInside(realRoot, absolute))
    if (!lexicallyInside) {
      if (!allowExternal || !absoluteInput) {
        throw new AppError(ERROR_CODES.SOURCE, 'path is outside the workspace root', { path: rawPath })
      }
      return this.#resolveExternalAdoptSource(rawPath)
    }
    if (path.extname(absolute).toLowerCase() !== '.md') {
      throw new AppError(ERROR_CODES.INVALID, 'only Markdown (.md) files can be adopted', { path: rawPath })
    }
    let real
    try {
      real = await realpath(absolute)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw new AppError(ERROR_CODES.NOT_FOUND, `file not found: ${rawPath}`, { path: rawPath })
      }
      throw new AppError(
        ERROR_CODES.SOURCE,
        `cannot resolve path: ${error instanceof Error ? error.message : String(error)}`,
        { path: rawPath },
      )
    }
    if (realRoot === undefined || !isInside(realRoot, real)) {
      throw new AppError(ERROR_CODES.SOURCE, 'path resolves outside the workspace root', { path: rawPath })
    }
    const info = await stat(real).catch(() => undefined)
    if (info === undefined) throw new AppError(ERROR_CODES.NOT_FOUND, `file not found: ${rawPath}`, { path: rawPath })
    if (!info.isFile()) {
      throw new AppError(ERROR_CODES.INVALID, 'path does not point to a regular file', { path: rawPath })
    }
    if (info.size > MAX_ADOPT_BYTES) {
      throw new AppError(ERROR_CODES.INVALID, `file is larger than ${MAX_ADOPT_BYTES} bytes`, {
        path: rawPath,
        size: info.size,
        limit: MAX_ADOPT_BYTES,
      })
    }
    const kstoreDir = path.resolve(workspace.kstore.dir)
    const dirReal = await realpath(kstoreDir).catch(() => undefined)
    const inKnowledgeDir = dirReal !== undefined && samePath(dirReal, path.dirname(real))
    if (inKnowledgeDir) {
      // Write through the lexical knowledge-dir path (the store's safety check
      // is lexical) while reading/validating via the real path above.
      const knowledgeAbsPath = path.join(kstoreDir, path.basename(real))
      return {
        absPath: knowledgeAbsPath,
        relPath: slashPath(path.relative(root, knowledgeAbsPath)),
        inKnowledgeDir: true,
      }
    }
    return {
      absPath: real,
      relPath: slashPath(path.relative(realRoot, real)),
      inKnowledgeDir: false,
    }
  }

  /**
   * `knowledge.adopt` (UX v2 spec §2 + canvas-add-existing-knowledge §2.2):
   * turn a workspace or (with `allowExternal: true`) workspace-external
   * Markdown file into a knowledge document without model generation.
   *
   * Payload: `{workspaceRoot, path, sessionId?, allowExternal?}`. Returns
   * `{id, title, path, copied, adoptedFrom}`.
   */
  async knowledgeAdopt(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const rawPath = requireString(body, 'path', { max: 4096 })
    const allowExternal = allowExternalFlag(body)
    let sessionId
    if (body.sessionId !== undefined && body.sessionId !== null) {
      if (typeof body.sessionId !== 'string') throw new AppError(ERROR_CODES.INVALID, 'sessionId must be a string')
      sessionId = body.sessionId.trim()
      if (sessionId === '') throw new AppError(ERROR_CODES.INVALID, 'sessionId must not be empty')
      if (sessionId.length > MAX_ID_CHARS) {
        throw new AppError(ERROR_CODES.INVALID, `sessionId is too long (max ${MAX_ID_CHARS})`)
      }
    }
    const source = await this.#resolveAdoptSource(workspace, rawPath, { allowExternal })
    const kstore = workspace.kstore
    const sessionSource = sessionId === undefined
      ? null
      : { kind: 'session', id: sessionId, title: await this.#sessionTitleFor(sessionId) }

    // Dedupe (spec §2): an adopted copy of the same origin for the same
    // session is returned as-is instead of copying the file again. A
    // workspace-external source uses its absolute POSIX path as the origin.
    if (!source.inKnowledgeDir) {
      const origin = source.origin ?? source.relPath
      const existing = await kstore.findAdopted(origin, sessionId)
      if (existing !== undefined) {
        return {
          id: existing.id,
          title: existing.title,
          path: existing.relPath,
          copied: false,
          adoptedFrom: existing.origin ?? origin,
        }
      }
    }

    const adopted = await kstore.adopt({
      absPath: source.absPath,
      relPath: source.relPath,
      inKnowledgeDir: source.inKnowledgeDir,
      source: sessionSource,
      ...(source.origin === undefined ? {} : { origin: source.origin }),
    })
    workspace.sidecar.touch(workspace.state)
    this.notifyWorkspaceChanged(workspace)
    return {
      id: adopted.record.id,
      title: adopted.record.title,
      path: adopted.record.relPath,
      copied: adopted.copied,
      adoptedFrom: adopted.adoptedFrom,
    }
  }

  /**
   * `fs.browse` (canvas-add-existing-knowledge v2 §2.1): the explorer-style
   * picker's only data source.
   *
   * Payload: `{path?, workspaceRoot?}`. An omitted/blank `path` returns the
   * machine roots (existing Windows drive letters, `/` elsewhere) plus the
   * shortcut locations; an absolute directory path lists that directory's
   * sub-folders and Markdown files.
   *
   * Read-only by construction: only directory metadata (name/kind/size/mtime)
   * leaves this method — no file content is read, symbolic links/junctions are
   * never followed, and nothing is written or deleted.
   *
   * @param {{path?: unknown, workspaceRoot?: unknown}} payload
   * @returns {Promise<object>} roots- or dir-mode value (docs §2.1)
   */
  async fsBrowse(payload) {
    const body = requirePayload(payload)
    // The knowledge-directory setting decides the `knowledge` shortcut, so let
    // the runtime settle first. `this.ready` never rejects (init failures are
    // stored), so a browse still works when initialization failed.
    await this.ready
    const rawWorkspaceRoot = optionalString(body, 'workspaceRoot', { max: MAX_WORKSPACE_ROOT_CHARS })
    // A blank workspaceRoot is the same as none: never derive a shortcut from cwd.
    const workspaceRoot = rawWorkspaceRoot === undefined || rawWorkspaceRoot.trim() === ''
      ? undefined
      : rawWorkspaceRoot.trim()
    const rawPath = body.path
    if (rawPath !== undefined && rawPath !== null && typeof rawPath !== 'string') {
      throw new AppError(ERROR_CODES.INVALID, 'path must be a string')
    }
    const requested = typeof rawPath === 'string' ? rawPath.trim() : ''
    if (requested === '') {
      return {
        mode: 'roots',
        path: '',
        parent: null,
        roots: await listBrowseRoots(),
        shortcuts: await this.#browseShortcuts(workspaceRoot),
        entries: [],
        truncated: false,
        scanned: 0,
      }
    }
    if (requested.includes('\u0000')) {
      throw new AppError(ERROR_CODES.INVALID, 'path must not contain NUL characters', { path: requested })
    }
    if (!path.isAbsolute(requested)) {
      throw new AppError(ERROR_CODES.INVALID, 'path must be an absolute directory path', { path: requested })
    }
    let absolute
    try {
      absolute = path.resolve(requested)
    } catch {
      throw new AppError(ERROR_CODES.INVALID, 'path is not a valid directory path', { path: requested })
    }
    const listing = await this.#browseDir(absolute)
    return {
      mode: 'dir',
      path: absolute,
      parent: browseParentOf(absolute),
      roots: [],
      shortcuts: await this.#browseShortcuts(workspaceRoot),
      entries: listing.entries,
      truncated: listing.truncated,
      scanned: listing.scanned,
    }
  }

  /**
   * Effective knowledge directory for a browsed workspace root: the real store
   * directory of an already-open workspace (`workspace.kstore.dir`, re-pointed
   * whenever the knowledge-directory setting changes), else the configured
   * directory name under that root. The shortcut still only appears when the
   * resulting path exists as a directory (checked by the caller).
   * @param {string} [workspaceRoot]
   * @returns {string|undefined}
   */
  #browseKnowledgeDir(workspaceRoot) {
    if (workspaceRoot === undefined) return undefined
    let absolute
    try {
      absolute = path.resolve(workspaceRoot)
    } catch {
      return undefined
    }
    for (const workspace of this.workspaces.values()) {
      if (typeof workspace?.kstore?.dir !== 'string' || workspace.kstore.dir === '') continue
      if (samePath(workspace.info?.root, absolute) || samePath(workspace.info?.canonicalRoot, absolute)) {
        return path.resolve(workspace.kstore.dir)
      }
    }
    const dirName = this.settings?.get?.().knowledgeDir || DEFAULT_KNOWLEDGE_DIR
    return path.resolve(absolute, dirName)
  }

  /**
   * Shortcut locations for the explorer sidebar, in the fixed spec order
   * (`workspace`, `knowledge`, `home`, `desktop`, `documents`, `downloads`).
   * Targets that do not exist as a directory are omitted; duplicates (a
   * workspace that is the home directory, a missing payload) keep the first id.
   * @param {string} [workspaceRoot]
   * @returns {Promise<{id: string, label: string, path: string}[]>}
   */
  async #browseShortcuts(workspaceRoot) {
    const home = homedir()
    /** @type {Record<string, string|undefined>} */
    const targets = {
      workspace: workspaceRoot,
      knowledge: this.#browseKnowledgeDir(workspaceRoot),
      home,
      desktop: path.join(home, 'Desktop'),
      documents: path.join(home, 'Documents'),
      downloads: path.join(home, 'Downloads'),
    }
    const shortcuts = []
    const seen = new Set()
    for (const { id, label } of BROWSE_SHORTCUTS) {
      const target = targets[id]
      if (typeof target !== 'string' || target.trim() === '') continue
      let absolute
      try {
        absolute = path.resolve(target)
      } catch {
        continue
      }
      const key = comparisonKey(absolute)
      if (key === '' || seen.has(key)) continue
      const info = await stat(absolute).catch(() => undefined)
      if (info === undefined || !info.isDirectory()) continue
      seen.add(key)
      shortcuts.push({ id, label, path: absolute })
    }
    return shortcuts
  }

  /**
   * One directory listing for `fs.browse`: folders first, then `.md` files,
   * each group name-ascending (case-insensitive). Reads `absDir` itself, never
   * descends, and returns at most `MAX_BROWSE_ENTRIES` entries.
   * @param {string} absolute - resolved absolute directory path
   * @returns {Promise<{entries: object[], truncated: boolean, scanned: number}>}
   */
  async #browseDir(absolute) {
    let info
    try {
      info = await stat(absolute)
    } catch (error) {
      throw browseFsError(error, absolute, 'directory')
    }
    if (!info.isDirectory()) {
      throw new AppError(ERROR_CODES.INVALID, `not a directory: ${absolute}`, { path: absolute })
    }
    let dirents
    try {
      dirents = await readdir(absolute, { withFileTypes: true })
    } catch (error) {
      throw browseFsError(error, absolute, 'directory listing')
    }

    const dirs = []
    const files = []
    for (const dirent of dirents) {
      const name = dirent.name
      // Never follow symbolic links / junctions (readdir reports junctions as
      // symbolic links on Windows).
      if (dirent.isSymbolicLink()) continue
      if (name.startsWith('$')) continue
      const lower = name.toLowerCase()
      if (FS_BROWSE_SKIP_NAMES.has(lower)) continue
      if (dirent.isDirectory()) {
        if (lower.startsWith('.') || FS_BROWSE_SKIP_DIRS.has(lower)) continue
        dirs.push({ kind: 'dir', name })
        continue
      }
      if (!dirent.isFile()) continue
      if (path.extname(name).toLowerCase() !== '.md') continue
      files.push({ kind: 'file', name })
    }
    dirs.sort(compareEntryNames)
    files.sort(compareEntryNames)
    const truncated = dirs.length + files.length > MAX_BROWSE_ENTRIES
    const listed = dirs.concat(files).slice(0, MAX_BROWSE_ENTRIES)

    const entries = []
    for (const item of listed) {
      const absPath = path.join(absolute, item.name)
      if (item.kind === 'dir') {
        entries.push({ kind: 'dir', name: item.name, path: absPath })
        continue
      }
      // A file that vanished (or became unreadable) between readdir and stat is
      // dropped rather than failing the whole listing.
      const fileInfo = await stat(absPath).catch(() => undefined)
      if (fileInfo === undefined || !fileInfo.isFile()) continue
      entries.push({
        kind: 'file',
        name: item.name,
        path: absPath,
        size: fileInfo.size,
        mtimeMs: fileInfo.mtimeMs,
      })
    }
    return { entries, truncated, scanned: dirents.length }
  }

  /** `knowledge.read` */
  async knowledgeRead(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const id = requireString(body, 'id', { max: MAX_ID_CHARS })
    const record = await workspace.kstore.read(id)
    return {
      id: record.id,
      path: record.relPath,
      title: record.title,
      markdown: record.markdown,
      tags: record.tags,
      source: record.source,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  }

  /** `knowledge.update` */
  async knowledgeUpdate(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const id = requireString(body, 'id', { max: MAX_ID_CHARS })
    const patch = {}
    if (body.title !== undefined) patch.title = requireString(body, 'title', { max: 300 })
    if (body.markdown !== undefined) {
      if (typeof body.markdown !== 'string') throw new AppError(ERROR_CODES.INVALID, 'markdown must be a string')
      if (body.markdown.length > 2 * 1024 * 1024) throw new AppError(ERROR_CODES.INVALID, 'markdown is too large')
      patch.markdown = body.markdown
    }
    if (body.tags !== undefined) {
      if (!Array.isArray(body.tags)) throw new AppError(ERROR_CODES.INVALID, 'tags must be an array of strings')
      patch.tags = body.tags.filter((tag) => typeof tag === 'string')
    }
    if (Object.keys(patch).length === 0) throw new AppError(ERROR_CODES.INVALID, 'knowledge.update needs title, markdown or tags')
    const result = await workspace.kstore.update(id, patch)
    workspace.sidecar.touch(workspace.state)
    this.notifyWorkspaceChanged(workspace)
    return {
      id: result.id,
      path: result.relPath,
      ...(result.previousRelPath === result.relPath ? {} : { previousPath: result.previousRelPath }),
      title: result.title,
      updatedAt: result.updatedAt,
    }
  }

  /** `knowledge.delete` */
  async knowledgeDelete(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const id = requireString(body, 'id', { max: MAX_ID_CHARS })
    const result = await workspace.kstore.delete(id)
    workspace.sidecar.touch(workspace.state)
    this.notifyWorkspaceChanged(workspace)
    return { trashedPath: result.trashedPath }
  }

  /** `knowledge.search` */
  async knowledgeSearch(payload) {
    const workspace = await this.workspaceFrom(payload)
    const body = requirePayload(payload)
    const query = optionalString(body, 'query', { max: MAX_QUERY_CHARS }) ?? ''
    return workspace.kstore.search(query)
  }

  /**
   * `knowledge.list`: read-only metadata listing for the `@` mention menu
   * (docs/usage.md#mention-knowledge-in-chat). No document body is read and no
   * lazily-created state is written; an unusable workspace still fails with
   * `E_WORKSPACE` from `workspaceFrom()` like the other `knowledge.*` methods.
   *
   * Ordering is `updatedAt` descending, with missing/unparseable timestamps
   * falling back to `createdAt` (and then to the epoch), tie-broken by the
   * workspace-relative path so the list is stable across calls.
   * @returns {Promise<{items: object[], count: number}>}
   */
  async knowledgeList(payload) {
    const workspace = await this.workspaceFrom(payload)
    const records = await workspace.kstore.list()
    const sortKey = (record) => {
      const updated = Date.parse(record.updatedAt)
      if (Number.isFinite(updated)) return updated
      const created = Date.parse(record.createdAt)
      return Number.isFinite(created) ? created : 0
    }
    const items = records
      .map((record) => ({ record, key: sortKey(record) }))
      .sort((left, right) => {
        if (left.key !== right.key) return right.key - left.key
        const leftPath = typeof left.record.relPath === 'string' ? left.record.relPath : ''
        const rightPath = typeof right.record.relPath === 'string' ? right.record.relPath : ''
        if (leftPath !== rightPath) return leftPath < rightPath ? -1 : 1
        const leftId = typeof left.record.id === 'string' ? left.record.id : ''
        const rightId = typeof right.record.id === 'string' ? right.record.id : ''
        return leftId === rightId ? 0 : (leftId < rightId ? -1 : 1)
      })
      .map((entry) => toKnowledgeListItem(entry.record))
    return { items, count: items.length }
  }

  /** `settings.get` */
  async settingsGet() {
    await this.ensureReady()
    return { settings: this.settings.get() }
  }

  /** `settings.set` */
  async settingsSet(payload) {
    await this.ensureReady()
    const body = requirePayload(payload)
    if (!isPlainObject(body.patch)) throw new AppError(ERROR_CODES.INVALID, 'settings.set needs a patch object')
    const settings = await this.settings.set(body.patch)
    // A knowledge-directory change re-points every open workspace.
    for (const workspace of this.workspaces.values()) {
      if (workspace.kstore.dirName !== settings.knowledgeDir) {
        workspace.kstore = new KnowledgeStore({
          root: workspace.info.root,
          dirName: settings.knowledgeDir || DEFAULT_KNOWLEDGE_DIR,
        })
      }
    }
    return { settings }
  }

  /**
   * Release listeners and flush pending sidecar writes (plugin unload).
   * Awaitable so tests/verification can remove their temp HOME only after the
   * last debounced write has landed (avoids rmdir/ENOTEMPTY races).
   * @returns {Promise<void>}
   */
  async dispose() {
    if (this.disposed) return
    this.disposed = true
    try {
      this.titler?.dispose()
    } catch {
      // ignore
    }
    try {
      this.summarizer?.dispose()
    } catch {
      // ignore
    }
    try {
      this.indexer?.dispose()
    } catch {
      // ignore
    }
    this.workspaces.clear()
    this.openingWorkspaces.clear()
    const sidecar = this.sidecar
    if (sidecar === undefined) return
    try {
      await sidecar.flushAll()
    } catch {
      // A failed write is already logged; teardown must not throw.
    }
    try {
      sidecar.dispose()
    } catch {
      // ignore
    }
  }
}
