/**
 * Path / DSH-home / workspace-allowlist helpers (design §3.1, §4.3).
 *
 * Every RPC that carries a `workspaceRoot` must prove that root belongs to this
 * host before anything is read or written: the map sidecar and the visible
 * knowledge directory are both keyed by it. Two sources feed the allowlist:
 *  - `workspaceRegistry.list()` (official workspace directories: DSH 0.4 keeps
 *    them on each workspace's default environment as `{ kind: 'dir', path }`
 *    resources; earlier builds expose a single `workspace.path`), and
 *  - `sessionQuery.listSessions()` headers' `cwd` (roots that only appear in
 *    session history but are still real workspaces of this profile).
 */

import { homedir } from 'node:os'
import path from 'node:path'
import { realpath } from 'node:fs/promises'
import { sha1, isPlainObject } from './util.js'
import { AppError, ERROR_CODES } from './errors.js'

const MAX_WORKSPACE_ROOT_CHARS = 4096

/**
 * Resolve `$DSH_HOME`.
 *
 * Precedence: explicit `config.dshHome` → official `@deepseek-ai/dsh-home-paths`
 * `resolveDshHome()` → `$DSH_HOME` → `~/.dsh`. The official package reads the
 * same environment variable, so the fallback only matters in unit tests.
 *
 * @param {{dshHome?: string}} [config]
 * @returns {Promise<string>} absolute normalized home directory
 */
export async function resolveDshHome(config = {}) {
  if (typeof config?.dshHome === 'string' && config.dshHome.trim() !== '') {
    return path.resolve(config.dshHome.trim())
  }
  try {
    const mod = await import('@deepseek-ai/dsh-home-paths')
    if (typeof mod?.resolveDshHome === 'function') {
      const home = mod.resolveDshHome()
      if (typeof home === 'string' && home !== '') return path.resolve(home)
    }
  } catch {
    // Standalone (unit test) run: fall through to the environment/default.
  }
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv.trim())
  return path.join(homedir(), '.dsh')
}

/** True on Windows-like path semantics (case-insensitive, `\` separator). */
export function isWindows() {
  return process.platform === 'win32'
}

/** Normalize a path for cross-platform *comparison* (absolute, `/`, lowercased on Windows). */
export function comparisonKey(target) {
  if (typeof target !== 'string' || target.trim() === '') return ''
  let resolved
  try {
    resolved = path.resolve(target)
  } catch {
    return ''
  }
  let key = resolved.replaceAll('\\', '/')
  // Windows also accepts `C:` without a separator; path.resolve normalizes that
  // to `C:\`, so only lowercasing remains.
  if (isWindows()) key = key.toLowerCase()
  return key
}

/** Convert a native path to the display form used in RPC payloads (`/` separators). */
export function slashPath(target) {
  return String(target ?? '').replaceAll('\\', '/')
}

/** Stable sidecar key: sha1(canonicalRoot).slice(0, 16). */
export function workspaceKeyFor(root) {
  return sha1(comparisonKey(root)).slice(0, 16)
}

/**
 * Resolve a possibly-symlinked absolute path, tolerating a missing tail: the
 * deepest existing ancestor is canonicalized and the missing segments are
 * re-appended (matching how the platform watcher spells paths).
 * @returns {Promise<string>} best-effort canonical path
 */
export async function canonicalizeExisting(target) {
  let current = path.resolve(target)
  const missing = []
  for (;;) {
    try {
      const canonical = await realpath(current)
      if (missing.length === 0) return canonical
      return path.join(canonical, ...missing.reverse())
    } catch (error) {
      if (error?.code !== 'ENOENT') return path.resolve(target)
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(target)
      missing.push(path.basename(current))
      current = parent
    }
  }
}

/** Whether `child` is `parent` or lives underneath it (lexical check). */
export function isInside(parent, child) {
  const parentKey = comparisonKey(parent)
  const childKey = comparisonKey(child)
  if (parentKey === '' || childKey === '') return false
  if (parentKey === childKey) return true
  const normalizedParent = parentKey.endsWith('/') ? parentKey : `${parentKey}/`
  return childKey.startsWith(normalizedParent)
}

/** Whether two paths name the same location on this platform. */
export function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = comparisonKey(left)
  const b = comparisonKey(right)
  return a !== '' && a === b
}

/**
 * Normalize the knowledge directory config value: a single visible directory
 * name (a leading dot would hide knowledge docs from native `@file`
 * completion, which the design explicitly relies on).
 * @param {unknown} value
 * @returns {string} the safe directory name
 * @throws {AppError} E_INVALID for unsafe values
 */
export function normalizeKnowledgeDirName(value) {
  if (value === undefined || value === null || value === '') return 'session-map-knowledge'
  if (typeof value !== 'string') throw new AppError(ERROR_CODES.INVALID, 'knowledgeDir must be a string')
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..') {
    throw new AppError(ERROR_CODES.INVALID, 'knowledgeDir is not a valid directory name')
  }
  if (trimmed.startsWith('.')) {
    throw new AppError(ERROR_CODES.INVALID, 'knowledgeDir must not start with "." (it must stay visible to @file completion)')
  }
  if (/[\\/:*?"<>|\u0000-\u001f]/u.test(trimmed)) {
    throw new AppError(ERROR_CODES.INVALID, 'knowledgeDir must be a single directory name without separators or reserved characters')
  }
  if (trimmed.length > 64) throw new AppError(ERROR_CODES.INVALID, 'knowledgeDir is too long')
  return trimmed
}

/** A workspace resolved against the allowlist. */
export class WorkspaceInfo {
  constructor({ root, canonicalRoot, key, title, source }) {
    this.root = root
    this.canonicalRoot = canonicalRoot
    this.key = key
    this.title = title
    this.source = source
  }

  /** The visible knowledge directory for this workspace. */
  knowledgeDir(dirName = 'session-map-knowledge') {
    return path.join(this.root, dirName)
  }
}

/**
 * Directories a registry workspace owns on this host.
 *
 * DSH 0.4 (`docs/architecture.md#compatibility`): a
 * `Workspace` no longer has `path`; `defaultEnvironmentId` names an environment
 * whose ordered `resources` are `{ kind: 'dir', path }`. All of them are real
 * workspace folders (the main directory first), so all of them are allowlisted.
 * Earlier builds expose the single directory as `path` / `root` / `directory`.
 *
 * @param {object} item - registry workspace entity
 * @param {{get?: Function, mainDirectory?: Function}} [environments] - registry.environments
 * @returns {string[]} raw directory spellings (not yet normalized)
 */
function registryDirectories(item, environments) {
  const dirs = []
  const seen = new Set()
  const push = (dir) => {
    if (typeof dir !== 'string' || dir.trim() === '') return
    const key = comparisonKey(dir)
    if (key === '' || seen.has(key)) return
    seen.add(key)
    dirs.push(dir)
  }

  // Pre-0.4 registry entity (or a test double): one directory on the entity.
  push(item.path)
  push(item.root)
  push(item.directory)

  const environmentId = item.defaultEnvironmentId
  if (environmentId !== undefined && environmentId !== null && environments && typeof environments === 'object') {
    let environment
    try {
      environment = typeof environments.get === 'function' ? environments.get(environmentId) : undefined
    } catch {
      environment = undefined
    }
    const resources = Array.isArray(environment?.resources) ? environment.resources : []
    let anyResource = false
    for (const resource of resources) {
      if (!isPlainObject(resource)) continue
      if (resource.kind !== undefined && resource.kind !== 'dir') continue
      if (typeof resource.path !== 'string') continue
      anyResource = true
      push(resource.path)
    }
    // Defensive: if the environment store exposes only the main directory, use it.
    if (!anyResource && typeof environments.mainDirectory === 'function') {
      try {
        push(environments.mainDirectory(environmentId))
      } catch {
        /* unknown environment: skip this workspace rather than failing the allowlist */
      }
    }
  }
  return dirs
}

/**
 * Whether one Session belongs to the workspace identified by `workspaceRoot`.
 *
 * DSH 0.4 makes workspace membership independent of a Session's directory
 * (`docs/architecture.md#compatibility`): the registry
 * accounts Session ids, and a Session's first-turn `cwd` need not equal the
 * workspace's main directory. When the registry can answer
 * `resolveBySession(id)`, its workspace directories decide. Sessions the registry
 * does not account (subagents, older registries) keep the historical `cwd` rule.
 *
 * @param {object} ctx - host context exposing `workspaceRegistry`
 * @param {{id?: string, cwd?: string}|undefined} header - Session header
 * @param {string} workspaceRoot - workspace root being indexed/queried
 * @returns {boolean}
 */
export function headerInWorkspace(ctx, header, workspaceRoot) {
  const sessionId = header?.id
  if (typeof sessionId === 'string' && sessionId !== '') {
    let registry
    try {
      registry = ctx?.get?.('workspaceRegistry')
    } catch {
      registry = undefined
    }
    if (registry && typeof registry.resolveBySession === 'function') {
      try {
        const owner = registry.resolveBySession(sessionId)
        if (owner !== undefined && owner !== null) {
          const ownerDirs = registryDirectories(owner, registry.environments)
          if (ownerDirs.length > 0) return ownerDirs.some((dir) => samePath(dir, workspaceRoot))
        }
      } catch {
        /* registry lookup unavailable for this session: fall back to cwd */
      }
    }
  }
  return samePath(header?.cwd, workspaceRoot)
}

/**
 * Cached workspace allowlist resolver.
 *
 * The allowlist is expensive to rebuild (a session corpus listing), so it is
 * cached briefly and invalidated explicitly when a workspace is created/opened.
 */
export class WorkspaceResolver {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - host context (only `get` is used)
   * @param {{ttlMs?: number, extraWorkspaces?: string[], workspaceRegistry?: {list(): unknown[]}}} [config]
   */
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = config
    this.ttlMs = Number.isFinite(config.ttlMs) && config.ttlMs > 0 ? config.ttlMs : 5000
    this.cachedAt = 0
    this.roots = new Map()
    this.pending = undefined
  }

  /** Drop the cached allowlist (next `resolve` re-reads both sources). */
  invalidate() {
    this.cachedAt = 0
  }

  /**
   * Read the allowlist from the host.
   * @returns {Promise<Map<string, {root: string, title: string, source: string}>>}
   */
  async #collect() {
    /** @type {Map<string, {root: string, title: string, source: string}>} */
    const roots = new Map()
    const add = (dir, title, source) => {
      if (typeof dir !== 'string' || dir.trim() === '') return
      let absolute
      try {
        absolute = path.resolve(dir)
      } catch {
        return
      }
      const key = comparisonKey(absolute)
      if (key === '' || roots.has(key)) return
      roots.set(key, {
        root: absolute,
        title: typeof title === 'string' && title.trim() !== '' ? title.trim() : path.basename(absolute) || absolute,
        source,
      })
    }

    // (a) official workspace registry
    try {
      const registry = this.config.workspaceRegistry ?? this.ctx.get?.('workspaceRegistry')
      const list = registry?.list?.()
      const environments = registry?.environments
      if (Array.isArray(list)) {
        for (const item of list) {
          if (!isPlainObject(item)) continue
          const title = item.title ?? item.name
          for (const dir of registryDirectories(item, environments)) {
            add(dir, title, 'registry')
            // A registry root may itself be reached through a junction; record
            // its canonical spelling too so comparisons survive that.
            const canonical = await canonicalizeExisting(dir).catch(() => undefined)
            if (canonical && comparisonKey(canonical) !== comparisonKey(dir)) add(canonical, title, 'registry')
          }
        }
      }
    } catch (error) {
      console.warn('[dsh-session-mapper] workspaceRegistry unavailable:', error instanceof Error ? error.message : error)
    }

    // (b) session cwds (workspaces that only exist in history)
    try {
      const sessionQuery = this.config.sessionQuery ?? this.ctx.get?.('sessionQuery')
      if (typeof sessionQuery?.listSessions === 'function') {
        const records = await sessionQuery.listSessions()
        for (const record of Array.isArray(records) ? records : []) {
          add(record?.header?.cwd, undefined, 'session')
        }
      }
    } catch (error) {
      console.warn('[dsh-session-mapper] sessionQuery unavailable for workspace allowlist:', error instanceof Error ? error.message : error)
    }

    // NOTE: `process.cwd()` is deliberately NOT trusted here. `dsh web` does
    // not necessarily start in a workspace root (the desktop default workspace
    // lives under ~/Documents), so trusting the process directory could expose
    // an arbitrary install directory as a writable knowledge root. Real roots
    // arrive through the registry or session history above.

    // (d) explicit operator escape hatch (Config.extraWorkspaces)
    const extra = this.config.extraWorkspaces
    if (Array.isArray(extra)) for (const dir of extra) add(dir, undefined, 'config')

    return roots
  }

  /** Refresh the cached allowlist. */
  async refresh() {
    if (this.pending !== undefined) return this.pending
    this.pending = this.#collect()
      .then((roots) => {
        this.roots = roots
        this.cachedAt = Date.now()
        return roots
      })
      .finally(() => {
        this.pending = undefined
      })
    return this.pending
  }

  /** The current allowlist (refreshing when stale). */
  async rootsForRead() {
    if (this.cachedAt !== 0 && Date.now() - this.cachedAt < this.ttlMs) return this.roots
    return this.refresh()
  }

  /**
   * Resolve a requested workspace root against the allowlist.
   * @param {unknown} workspaceRoot - RPC-supplied root
   * @returns {Promise<WorkspaceInfo>}
   * @throws {AppError} E_INVALID for malformed input, E_WORKSPACE when not allowed
   */
  async resolve(workspaceRoot) {
    if (typeof workspaceRoot !== 'string') {
      throw new AppError(ERROR_CODES.INVALID, 'workspaceRoot must be a string')
    }
    const trimmed = workspaceRoot.trim()
    if (trimmed === '') throw new AppError(ERROR_CODES.INVALID, 'workspaceRoot must not be empty')
    if (trimmed.length > MAX_WORKSPACE_ROOT_CHARS) {
      throw new AppError(ERROR_CODES.INVALID, 'workspaceRoot is too long')
    }
    let absolute
    try {
      absolute = path.resolve(trimmed)
    } catch {
      throw new AppError(ERROR_CODES.WORKSPACE, `invalid workspaceRoot: ${trimmed}`)
    }

    const roots = await this.rootsForRead()
    const candidates = new Set([comparisonKey(absolute)])
    const canonical = await canonicalizeExisting(absolute).catch(() => undefined)
    if (canonical) candidates.add(comparisonKey(canonical))

    const lookup = (map) => {
      for (const candidate of candidates) {
        const entry = map.get(candidate)
        if (entry) return { candidate, entry }
      }
      return undefined
    }

    let match = lookup(roots)
    if (!match) {
      // The browser may create a workspace and immediately open its map while a
      // cached allowlist is still warm; refresh once before refusing so a
      // brand-new workspace is not rejected with a stale cache.
      const refreshed = await this.refresh()
      match = lookup(refreshed)
    }
    if (match) {
      return new WorkspaceInfo({
        root: match.entry.root,
        canonicalRoot: match.candidate,
        key: workspaceKeyFor(match.candidate),
        title: match.entry.title,
        source: match.entry.source,
      })
    }

    throw new AppError(ERROR_CODES.WORKSPACE, `workspace is not registered on this host: ${trimmed}`, {
      workspaceRoot: trimmed,
    })
  }
}
