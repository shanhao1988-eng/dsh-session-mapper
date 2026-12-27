/**
 * Host unit tests · layout.parents (manual attach persistence, C round).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { MAX_LAYOUT_PARENTS, cloneLayout, resetLayout, saveLayout, recordForkParent, forgetForkParent } from '../lib/map.js'
import { createEmptyState, normalizeState } from '../lib/sidecar.js'
import { AppError } from '../lib/errors.js'

function fakeWorkspace() {
  const state = createEmptyState({ key: 'ws-key', root: 'D:\\ws\\demo', title: 'demo' })
  let revision = 0
  const sidecar = {
    touch() {
      revision += 1
      return revision
    },
  }
  return { state, sidecar }
}

function errorCodeOf(fn) {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof AppError, `expected AppError, got ${String(error)}`)
    return error.code
  }
  throw new Error('expected the call to throw')
}

test('saveLayout: parents roundtrip, omission preserves, empty map clears', () => {
  const workspace = fakeWorkspace()
  const first = saveLayout(workspace, {
    nodes: [],
    parents: { 'session:child': 'session:parent', 'knowledge:kn_1': 'session:parent' },
  })
  assert.equal(first.revision, 1)
  assert.deepEqual(workspace.state.layout.parents, {
    'session:child': 'session:parent',
    'knowledge:kn_1': 'session:parent',
  })
  // an omitted parents field (older client / position-only save) keeps the structure
  saveLayout(workspace, { nodes: [{ key: 'session:child', x: 1, y: 2 }] })
  assert.deepEqual(workspace.state.layout.parents, {
    'session:child': 'session:parent',
    'knowledge:kn_1': 'session:parent',
  })
  // an explicit empty object clears it
  saveLayout(workspace, { nodes: [], parents: {} })
  assert.deepEqual(workspace.state.layout.parents, {})
})

test('cloneLayout: exposes parents and sanitizes bad entries', () => {
  const layout = cloneLayout({
    nodes: { 'session:a': { x: 0, y: 0 } },
    parents: { 'session:b': 'session:a', 'session:c': 42, 'session:d': 'session:d' },
    viewport: { x: 1, y: 2, zoom: 0.5 },
  })
  assert.deepEqual(layout.parents, { 'session:b': 'session:a' })
  assert.deepEqual(layout.viewport, { x: 1, y: 2, zoom: 0.5 })
})

test('resetLayout: drops positions but keeps manual attaches', () => {
  const workspace = fakeWorkspace()
  saveLayout(workspace, { nodes: [{ key: 'session:a', x: 5, y: 6 }], parents: { 'session:b': 'session:a' } })
  resetLayout(workspace)
  assert.deepEqual(workspace.state.layout.nodes, {})
  assert.deepEqual(workspace.state.layout.viewport, { x: 0, y: 0, zoom: 1 })
  assert.deepEqual(workspace.state.layout.parents, { 'session:b': 'session:a' })
})

test('saveLayout: invalid parents are rejected with E_INVALID and leave the state unchanged', () => {
  const workspace = fakeWorkspace()
  saveLayout(workspace, { nodes: [], parents: { 'session:b': 'session:a' } })
  const before = JSON.stringify(workspace.state.layout)
  assert.equal(errorCodeOf(() => saveLayout(workspace, { nodes: [], parents: [] })), 'E_INVALID')
  assert.equal(errorCodeOf(() => saveLayout(workspace, { nodes: [], parents: { 'session:b': 'session:b' } })), 'E_INVALID')
  assert.equal(errorCodeOf(() => saveLayout(workspace, { nodes: [], parents: { 'session:b': 'root' } })), 'E_INVALID')
  assert.equal(errorCodeOf(() => saveLayout(workspace, { nodes: [], parents: { 'not-a-key': 'session:a' } })), 'E_INVALID')
  assert.equal(errorCodeOf(() => saveLayout(workspace, { nodes: [], parents: { 'session:b': 42 } })), 'E_INVALID')
  const tooMany = {}
  for (let index = 0; index < MAX_LAYOUT_PARENTS + 1; index += 1) {
    tooMany[`session:child-${index}`] = 'session:parent'
  }
  assert.equal(errorCodeOf(() => saveLayout(workspace, { nodes: [], parents: tooMany })), 'E_INVALID')
  assert.equal(JSON.stringify(workspace.state.layout), before)
})

test('normalizeState: a map.json without layout.parents loads with an empty map', () => {
  const state = normalizeState(
    {
      schemaVersion: 1,
      workspace: { key: 'old', root: 'D:\\ws\\demo', title: 'demo' },
      revision: 3,
      layout: { version: 1, nodes: { 'session:a': { x: 1, y: 2 } }, viewport: { x: 0, y: 0, zoom: 1 } },
      references: {},
      index: { sessions: {}, knowledge: {}, progress: { scanned: 0, total: 0, running: false } },
    },
    { key: 'ws-key', root: 'D:\\ws\\demo', title: 'demo' },
  )
  assert.deepEqual(state.layout.parents, {})
  assert.deepEqual(state.layout.forkParents, {})
  assert.deepEqual(state.layout.nodes, { 'session:a': { x: 1, y: 2 } })
})

// ---------------------------------------------------------------- recorded fork lineage
// DSH >= 0.2.2 stopped writing `parentSession` for ordinary forks, so the plugin
// records the lineage of forks it performs itself (docs/platform-0.2.2-upgrade.md).

test('recordForkParent: stores child->parent, bumps revision and survives map.load', () => {
  const workspace = fakeWorkspace()
  const value = recordForkParent(workspace, {
    childSessionId: 'session-child-1',
    parentSessionId: 'session-parent-1',
  })
  assert.equal(value.revision, 1)
  assert.deepEqual(workspace.state.layout.forkParents, { 'session-child-1': 'session-parent-1' })
  // overwriting the same child is idempotent for the map shape (latest wins)
  recordForkParent(workspace, { childSessionId: 'session-child-1', parentSessionId: 'session-parent-2' })
  assert.deepEqual(workspace.state.layout.forkParents, { 'session-child-1': 'session-parent-2' })
  // cloneLayout (what map.load returns) carries the recorded lineage
  assert.deepEqual(cloneLayout(workspace.state.layout).forkParents, { 'session-child-1': 'session-parent-2' })
  // plain layout saves (positions / manual attaches) never wipe the record
  saveLayout(workspace, { nodes: [{ key: 'session:session-parent-1', x: 3, y: 4 }], parents: {} })
  assert.deepEqual(workspace.state.layout.forkParents, { 'session-child-1': 'session-parent-2' })
})

test('recordForkParent: rejects invalid ids / self-parenting / non-object payloads', () => {
  const workspace = fakeWorkspace()
  const before = JSON.stringify(workspace.state.layout)
  assert.equal(errorCodeOf(() => recordForkParent(workspace, null)), 'E_INVALID')
  assert.equal(errorCodeOf(() => recordForkParent(workspace, {})), 'E_INVALID')
  assert.equal(errorCodeOf(() => recordForkParent(workspace, { childSessionId: 'a b', parentSessionId: 'p' })), 'E_INVALID')
  assert.equal(errorCodeOf(() => recordForkParent(workspace, { childSessionId: 'c', parentSessionId: 42 })), 'E_INVALID')
  assert.equal(errorCodeOf(() => recordForkParent(workspace, { childSessionId: 'same', parentSessionId: 'same' })), 'E_INVALID')
  assert.equal(JSON.stringify(workspace.state.layout), before)
})

test('forgetForkParent: removes one record and is a no-op when absent', () => {
  const workspace = fakeWorkspace()
  recordForkParent(workspace, { childSessionId: 'session-child-1', parentSessionId: 'session-parent-1' })
  assert.deepEqual(forgetForkParent(workspace, { childSessionId: 'session-child-1' }), { revision: 2, removed: true })
  assert.deepEqual(workspace.state.layout.forkParents, {})
  const revision = workspace.state.revision
  assert.deepEqual(forgetForkParent(workspace, { childSessionId: 'session-child-1' }), { revision, removed: false })
})

test('normalizeState: recorded fork lineage round-trips and malformed entries are dropped', () => {
  const state = normalizeState(
    {
      schemaVersion: 1,
      workspace: { key: 'old', root: 'D:\\ws\\demo', title: 'demo' },
      revision: 4,
      layout: {
        version: 1,
        nodes: {},
        parents: {},
        forkParents: { 'session-child-1': 'session-parent-1', bad: 42, 'self': 'self', 'x y': 'p' },
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      references: {},
      index: { sessions: {}, knowledge: {}, progress: { scanned: 0, total: 0, running: false } },
    },
    { key: 'ws-key', root: 'D:\\ws\\demo', title: 'demo' },
  )
  assert.deepEqual(state.layout.forkParents, { 'session-child-1': 'session-parent-1' })
})
