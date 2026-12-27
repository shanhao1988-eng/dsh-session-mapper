/**
 * Map snapshot assembly for `map.load` / `map.delta` / `map.saveLayout` /
 * `map.resetLayout` (design §4.3, §7).
 *
 * The graph itself (fork/knowledge/root edges) is assembled client-side from
 * native session data; the Host only owns manual layout, the knowledge list,
 * the reference cache, index progress and the unread state (docs/usage.md#status-waiting-and-unread).
 */

import { AppError, ERROR_CODES } from './errors.js'
import { finiteNumber, isPlainObject } from './util.js'
import { normalizeViewport } from './sidecar.js'
import { toKnowledgeListItem } from './knowledge.js'
import { unreadSnapshot } from './unread.js'

/** Maximum number of manually placed nodes accepted in one `map.saveLayout`. */
export const MAX_LAYOUT_NODES = 5000

/** Maximum number of manual parent-child attaches accepted in one `map.saveLayout`. */
export const MAX_LAYOUT_PARENTS = 5000

/** Maximum number of recorded fork-lineage entries kept per workspace. */
export const MAX_FORK_PARENTS = 5000

/** Session-id shape accepted for recorded fork lineage (platform ids and subagent uuids). */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,299}$/u

/** Absolute coordinate limit; beyond this the client's viewport math breaks (review P2-17). */
export const MAX_LAYOUT_COORDINATE = 1_000_000

/** Allowed node-key shape: `session:<id>` / `knowledge:<id>` / `root:<id>`. */
const NODE_KEY_PATTERN = /^(?:session|knowledge|root):[^\s:][^\s]{0,299}$/u

/** Object keys that would mutate a prototype when merged into a plain object. */
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Deep-ish clone of the layout section (plain JSON data). */
export function cloneLayout(layout) {
  const parents = {}
  if (isPlainObject(layout?.parents)) {
    for (const [childKey, parentKey] of Object.entries(layout.parents)) {
      if (typeof childKey !== 'string' || typeof parentKey !== 'string') continue
      if (childKey === parentKey) continue
      parents[childKey] = parentKey
    }
  }
  const forkParents = {}
  if (isPlainObject(layout?.forkParents)) {
    for (const [childId, parentId] of Object.entries(layout.forkParents)) {
      if (typeof childId !== 'string' || typeof parentId !== 'string') continue
      if (childId === parentId) continue
      forkParents[childId] = parentId
    }
  }
  return {
    version: 1,
    nodes: Object.fromEntries(
      Object.entries(layout?.nodes ?? {}).map(([key, node]) => [
        key,
        { ...node, ...(node.collapsed === true ? { collapsed: true } : {}) },
      ]),
    ),
    parents,
    // Fork lineage recorded by the plugin itself (platform 0.2.2 dropped the
    // native `parentSession` for ordinary forks; docs/architecture.md#compatibility).
    forkParents,
    viewport: { ...(layout?.viewport ?? { x: 0, y: 0, zoom: 1 }) },
  }
}

/** Flatten the sidecar reference cache to the frozen RPC list shape. */
export function flattenReferences(references) {
  const out = []
  if (!isPlainObject(references)) return out
  const sessionIds = Object.keys(references).sort()
  for (const fromSessionId of sessionIds) {
    const entries = Array.isArray(references[fromSessionId]) ? references[fromSessionId] : []
    for (const entry of entries) {
      if (!isPlainObject(entry)) continue
      if (entry.targetKind !== 'session' && entry.targetKind !== 'knowledge') continue
      if (typeof entry.targetId !== 'string' || entry.targetId === '') continue
      out.push({
        fromSessionId,
        toKind: entry.targetKind,
        toId: entry.targetId,
        firstSeenAt: Number.isFinite(entry.firstSeenAt) ? entry.firstSeenAt : 0,
      })
    }
  }
  return out
}

/** Index progress projection for both `map.load` and `map.delta`. */
export function indexStatusOf(state) {
  const progress = state?.index?.progress ?? {}
  return {
    running: progress.running === true,
    scanned: Number.isFinite(progress.scanned) ? progress.scanned : 0,
    total: Number.isFinite(progress.total) ? progress.total : 0,
  }
}

/**
 * Resolve the knowledge→knowledge wiki-link graph (UX v2 spec §2).
 * Links are cosmetic: a document that cannot be read is treated as having no
 * links instead of failing the whole snapshot.
 * @param {object} kstore - KnowledgeStore for the workspace
 * @returns {Promise<{fromId: string, toId: string}[]>}
 */
async function knowledgeLinksOf(kstore) {
  try {
    return await kstore.knowledgeLinks()
  } catch (error) {
    console.warn('[dsh-session-mapper] knowledge link graph failed:', error instanceof Error ? error.message : error)
    return []
  }
}

/**
 * Build the complete `map.load` value.
 * @param {object} runtime - SessionMapRuntime
 * @param {object} workspace - runtime workspace entry
 */
export async function buildMapLoad(runtime, workspace) {
  const { state, kstore, info } = workspace
  const records = await kstore.list()
  const knowledgeLinks = await knowledgeLinksOf(kstore)
  const unread = unreadSnapshot(state)
  return {
    revision: state.revision,
    workspaceKey: info.key,
    workspace: {
      key: info.key,
      root: info.root,
      title: info.title || state.workspace.title || info.root,
    },
    layout: cloneLayout(state.layout),
    knowledge: records.map(toKnowledgeListItem),
    knowledgeLinks,
    references: flattenReferences(state.references),
    indexStatus: indexStatusOf(state),
    // Unread-session state (docs/reference.md§8A.2). `unreadBaselineAt: 0` means the
    // first `map.load` has not initialized it yet; the runtime always does.
    activity: unread.activity,
    reads: unread.reads,
    // Explicit "mark as unread" flags (§8A.1): sessionId -> markedAtMs.
    manualUnread: unread.manualUnread,
    unreadBaselineAt: unread.unreadBaselineAt,
    settings: runtime.settings.get(),
  }
}

/**
 * Build a `map.delta` value. Without per-revision snapshots this returns the
 * full derived sections whenever the client is behind (still bounded by design
 * §3.6 sizes); an up-to-date client gets only `{revision}`.
 * @param {object} runtime
 * @param {object} workspace
 * @param {unknown} sinceRevision
 */
export async function buildMapDelta(runtime, workspace, sinceRevision) {
  const since = finiteNumber(sinceRevision)
  if (since === undefined) throw new AppError(ERROR_CODES.INVALID, 'sinceRevision must be a finite number')
  const { state, kstore, info } = workspace
  if (since === state.revision) return { revision: state.revision }
  const records = await kstore.list()
  const knowledgeLinks = await knowledgeLinksOf(kstore)
  const unread = unreadSnapshot(state)
  return {
    revision: state.revision,
    workspaceKey: info.key,
    references: flattenReferences(state.references),
    knowledge: records.map(toKnowledgeListItem),
    // Knowledge changes carry the resolved wiki-link graph in the same batch
    // (UX v2 spec §2: `map.delta` may include `knowledgeLinks`).
    knowledgeLinks,
    indexStatus: indexStatusOf(state),
    // Sent whenever the client is behind (there are no per-revision snapshots,
    // so a revision bump may have touched any of these sections — contract
    // §8.2/§8A.2). A client that is up to date gets only `{revision}`.
    activity: unread.activity,
    reads: unread.reads,
    manualUnread: unread.manualUnread,
    unreadBaselineAt: unread.unreadBaselineAt,
  }
}

/**
 * Validate an optional `layout.parents` payload (manual attach intent).
 * @param {unknown} input
 * @returns {Record<string,string>} normalized map
 */
function validateParents(input) {
  if (!isPlainObject(input)) {
    throw new AppError(ERROR_CODES.INVALID, 'layout.parents must be a plain object')
  }
  const entries = Object.entries(input)
  if (entries.length > MAX_LAYOUT_PARENTS) {
    throw new AppError(ERROR_CODES.INVALID, `layout.parents exceeds ${MAX_LAYOUT_PARENTS} entries`)
  }
  const parents = {}
  for (const [childKey, parentKey] of entries) {
    if (FORBIDDEN_OBJECT_KEYS.has(childKey) || FORBIDDEN_OBJECT_KEYS.has(parentKey)) {
      throw new AppError(ERROR_CODES.INVALID, 'layout.parents contains a forbidden key')
    }
    if (typeof childKey !== 'string' || !NODE_KEY_PATTERN.test(childKey)) {
      throw new AppError(ERROR_CODES.INVALID, 'layout.parents child key is not a valid node key', { key: childKey })
    }
    if (typeof parentKey !== 'string' || !NODE_KEY_PATTERN.test(parentKey)) {
      throw new AppError(ERROR_CODES.INVALID, 'layout.parents parent key is not a valid node key', { key: childKey })
    }
    if (childKey === parentKey) {
      throw new AppError(ERROR_CODES.INVALID, 'layout.parents must not attach a node to itself', { key: childKey })
    }
    if (childKey === 'root' || parentKey === 'root') {
      throw new AppError(ERROR_CODES.INVALID, 'layout.parents must not attach to the workspace root', { key: childKey })
    }
    parents[childKey] = parentKey
  }
  return parents
}

/**
 * Persist a full manual-layout replacement.
 * @param {object} workspace
 * @param {{nodes?: unknown, parents?: unknown, viewport?: unknown}} payload
 * @returns {{revision: number}}
 */
export function saveLayout(workspace, payload) {
  if (!isPlainObject(payload)) throw new AppError(ERROR_CODES.INVALID, 'layout payload must be an object')
  if (!Array.isArray(payload.nodes)) throw new AppError(ERROR_CODES.INVALID, 'layout.nodes must be an array')
  if (payload.nodes.length > MAX_LAYOUT_NODES) {
    throw new AppError(ERROR_CODES.INVALID, `layout.nodes exceeds ${MAX_LAYOUT_NODES} entries`)
  }
  const nodes = {}
  for (const [index, node] of payload.nodes.entries()) {
    if (!isPlainObject(node)) throw new AppError(ERROR_CODES.INVALID, `layout.nodes[${index}] must be an object`)
    if (typeof node.key !== 'string' || !NODE_KEY_PATTERN.test(node.key)) {
      throw new AppError(ERROR_CODES.INVALID, `layout.nodes[${index}].key is not a valid node key`)
    }
    const x = finiteNumber(node.x)
    const y = finiteNumber(node.y)
    if (x === undefined || y === undefined) {
      throw new AppError(ERROR_CODES.INVALID, `layout.nodes[${index}] needs finite x/y coordinates`)
    }
    if (Math.abs(x) > MAX_LAYOUT_COORDINATE || Math.abs(y) > MAX_LAYOUT_COORDINATE) {
      throw new AppError(
        ERROR_CODES.INVALID,
        `layout.nodes[${index}] coordinates must be within ±${MAX_LAYOUT_COORDINATE}`,
        { key: node.key, x, y, limit: MAX_LAYOUT_COORDINATE },
      )
    }
    nodes[node.key] = { x, y, ...(node.collapsed === true ? { collapsed: true } : {}) }
  }
  const parents = payload.parents === undefined ? undefined : validateParents(payload.parents)
  const { state, sidecar } = workspace
  state.layout.nodes = nodes
  // An omitted `parents` keeps the previous manual attaches (position-only saves and
  // older clients must not wipe the user's structure).
  if (parents !== undefined) state.layout.parents = parents
  if (!isPlainObject(state.layout.parents)) state.layout.parents = {}
  if (payload.viewport !== undefined) state.layout.viewport = normalizeViewport(payload.viewport)
  return { revision: sidecar.touch(state) }
}

/**
 * Record one fork lineage entry (child session -> parent session).
 *
 * DSH 0.2.2 stopped writing `parentSession` for ordinary forks
 * (`docs/architecture.md#compatibility`), so the plugin records the relation for
 * the forks *it* performs. This is a fact about the session log lineage, not a
 * view preference: the client prefers a native `parentId` when the platform
 * provides one and falls back to this record otherwise.
 *
 * @param {object} workspace - runtime workspace entry
 * @param {{childSessionId?: unknown, parentSessionId?: unknown}} payload
 * @returns {{revision: number, childSessionId: string, parentSessionId: string}}
 */
export function recordForkParent(workspace, payload) {
  if (!isPlainObject(payload)) throw new AppError(ERROR_CODES.INVALID, 'fork lineage payload must be an object')
  const childSessionId = payload.childSessionId
  const parentSessionId = payload.parentSessionId
  if (typeof childSessionId !== 'string' || !SESSION_ID_PATTERN.test(childSessionId)) {
    throw new AppError(ERROR_CODES.INVALID, 'childSessionId is not a valid session id', { field: 'childSessionId' })
  }
  if (typeof parentSessionId !== 'string' || !SESSION_ID_PATTERN.test(parentSessionId)) {
    throw new AppError(ERROR_CODES.INVALID, 'parentSessionId is not a valid session id', { field: 'parentSessionId' })
  }
  if (childSessionId === parentSessionId) {
    throw new AppError(ERROR_CODES.INVALID, 'a session cannot be its own fork parent', { sessionId: childSessionId })
  }
  const { state, sidecar } = workspace
  if (!isPlainObject(state.layout.forkParents)) state.layout.forkParents = {}
  const existing = state.layout.forkParents
  if (!Object.hasOwn(existing, childSessionId) && Object.keys(existing).length >= MAX_FORK_PARENTS) {
    throw new AppError(ERROR_CODES.INVALID, `layout.forkParents exceeds ${MAX_FORK_PARENTS} entries`)
  }
  existing[childSessionId] = parentSessionId
  return { revision: sidecar.touch(state), childSessionId, parentSessionId }
}

/**
 * Drop one recorded fork lineage entry (used when the recorded relation turns
 * out to be wrong, e.g. the platform starts writing `parentSession` again).
 * @param {object} workspace - runtime workspace entry
 * @param {{childSessionId?: unknown}} payload
 * @returns {{revision: number, removed: boolean}}
 */
export function forgetForkParent(workspace, payload) {
  if (!isPlainObject(payload)) throw new AppError(ERROR_CODES.INVALID, 'fork lineage payload must be an object')
  const childSessionId = payload.childSessionId
  if (typeof childSessionId !== 'string' || !SESSION_ID_PATTERN.test(childSessionId)) {
    throw new AppError(ERROR_CODES.INVALID, 'childSessionId is not a valid session id', { field: 'childSessionId' })
  }
  const { state, sidecar } = workspace
  if (!isPlainObject(state.layout.forkParents) || !Object.hasOwn(state.layout.forkParents, childSessionId)) {
    return { revision: state.revision, removed: false }
  }
  delete state.layout.forkParents[childSessionId]
  return { revision: sidecar.touch(state), removed: true }
}

/** Drop every manual position and reset the viewport; manual attaches survive. */
export function resetLayout(workspace) {
  const { state, sidecar } = workspace
  state.layout.nodes = {}
  if (!isPlainObject(state.layout.parents)) state.layout.parents = {}
  state.layout.viewport = { x: 0, y: 0, zoom: 1 }
  return { revision: sidecar.touch(state) }
}
