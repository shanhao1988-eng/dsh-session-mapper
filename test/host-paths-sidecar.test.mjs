/**
 * Host unit tests · paths / workspace allowlist / settings / sidecar.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  WorkspaceResolver,
  comparisonKey,
  isInside,
  headerInWorkspace,
  normalizeKnowledgeDirName,
  resolveDshHome,
  samePath,
  slashPath,
  workspaceKeyFor,
} from '../lib/paths.js'
import { DEFAULT_SETTINGS, SettingsStore, mergeSettings, normalizeSettings } from '../lib/settings.js'
import { INDEX_CACHE_VERSION, SidecarStore, createEmptyState, normalizeState } from '../lib/sidecar.js'
import { writeFileAtomicCompat } from '../lib/atomic.js'
import { SessionMapRuntime, workspaceSessionIds } from '../lib/runtime.js'
import {
  clearAllManualUnread,
  clearManualUnread,
  ensureUnreadState,
  pruneUnreadState,
  setManualUnread,
  unreadSnapshot,
} from '../lib/unread.js'
import { AppError } from '../lib/errors.js'

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsm-paths-'))
  t.after(() => removeDir(dir))
  return dir
}

/**
 * Remove a temp dir, tolerating a debounced sidecar write that is still
 * landing (Windows can surface ENOTEMPTY/EBUSY during a recursive rm).
 * Cleanup is best-effort: it must never fail the suite.
 */
async function removeDir(target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true })
      return
    } catch (error) {
      const transient = ['ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES'].includes(error?.code)
      if (!transient || attempt >= 20) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
}

/** Minimal host-context stand-in exposing the services the resolver reads. */
function fakeCtx({ workspaces = [], sessions = [], llm, environments, resolveBySession } = {}) {
  const services = {
    workspaceRegistry: {
      list: () => workspaces,
      ...(environments ? { environments } : {}),
      ...(typeof resolveBySession === 'function' ? { resolveBySession } : {}),
    },
    sessionQuery: { listSessions: async () => sessions, readSession: async () => ({ events: [] }) },
    llm,
  }
  return {
    get(name) {
      return services[name]
    },
  }
}

test('comparisonKey/samePath normalize case and separators on Windows', () => {
  if (process.platform === 'win32') {
    assert.equal(comparisonKey('D:\\Work\\WS'), comparisonKey('d:/work/ws'))
    assert.ok(samePath('D:\\Work\\WS\\', 'd:\\work\\ws'))
  } else {
    assert.equal(comparisonKey('/work/ws'), comparisonKey('/work/ws/'))
    assert.ok(!samePath('/work/ws', '/work/WS'))
  }
  assert.equal(comparisonKey(''), '')
  assert.equal(samePath(undefined, '/x'), false)
})

test('workspaceKeyFor is stable, 16 hex chars, and casing-insensitive on Windows', () => {
  const key = workspaceKeyFor('D:\\Work\\WS')
  assert.match(key, /^[0-9a-f]{16}$/u)
  assert.equal(key, workspaceKeyFor('D:\\Work\\WS'))
  if (process.platform === 'win32') {
    assert.equal(key, workspaceKeyFor('d:/work/ws'))
  } else {
    assert.notEqual(key, workspaceKeyFor('/work/ws'))
  }
})

test('isInside rejects sibling prefixes', () => {
  assert.ok(isInside('D:\\work\\ws', 'D:\\work\\ws\\a.md'))
  assert.ok(isInside('D:\\work\\ws', 'D:\\work\\ws'))
  assert.ok(!isInside('D:\\work\\ws', 'D:\\work\\ws2\\a.md'))
  if (process.platform !== 'win32') {
    assert.ok(!isInside('/work/ws', '/work/ws2/a.md'))
  }
})

test('normalizeKnowledgeDirName keeps default and refuses unsafe names', () => {
  assert.equal(normalizeKnowledgeDirName(undefined), 'session-map-knowledge')
  assert.equal(normalizeKnowledgeDirName('notes'), 'notes')
  for (const bad of ['.hidden', '..', '.', 'a/b', 'a\\b', 'C:\\abs', 'a:b', 'x'.repeat(65)]) {
    assert.throws(() => normalizeKnowledgeDirName(bad), /knowledgeDir/u, `expected rejection for ${JSON.stringify(bad)}`)
  }
})

test('resolveDshHome honours explicit config, then DSH_HOME', async (t) => {
  const dir = await tempDir(t)
  assert.equal(await resolveDshHome({ dshHome: dir }), path.resolve(dir))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    assert.equal(await resolveDshHome(), path.resolve(dir))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('WorkspaceResolver: registry roots, session cwds, extra roots and rejection', async (t) => {
  const dir = await tempDir(t)
  const registryRoot = path.join(dir, 'registry-ws')
  const sessionRoot = path.join(dir, 'session-ws')
  const extraRoot = path.join(dir, 'extra-ws')
  const resolver = new WorkspaceResolver(fakeCtx({
    workspaces: [{ id: 'w1', path: registryRoot, title: 'Registry WS' }],
    sessions: [{ header: { id: 's1', cwd: sessionRoot } }],
  }), { extraWorkspaces: [extraRoot], ttlMs: 1 })
  const fromRegistry = await resolver.resolve(registryRoot)
  assert.equal(fromRegistry.title, 'Registry WS')
  assert.match(fromRegistry.key, /^[0-9a-f]{16}$/u)

  const fromSession = await resolver.resolve(sessionRoot)
  assert.equal(fromSession.source, 'session')

  const fromExtra = await resolver.resolve(extraRoot)
  assert.equal(fromExtra.source, 'config')

  // The process directory is NOT a whitelist source (dsh web need not start in
  // a workspace; trusting cwd could expose an install directory for writes).
  await assert.rejects(resolver.resolve(process.cwd()), (error) => error.code === 'E_WORKSPACE')

  await assert.rejects(resolver.resolve(path.join(dir, 'nope')), (error) => error.code === 'E_WORKSPACE')
  await assert.rejects(resolver.resolve(''), (error) => error.code === 'E_INVALID')
  await assert.rejects(resolver.resolve(123), (error) => error.code === 'E_INVALID')
})

test('WorkspaceResolver: a workspace created after the cache was warmed is found (refresh on miss)', async (t) => {
  const dir = await tempDir(t)
  const createdLater = path.join(dir, 'created-later')
  const workspaces = []
  const resolver = new WorkspaceResolver(fakeCtx({ workspaces, sessions: [] }), { ttlMs: 60_000 })
  await assert.rejects(resolver.resolve(createdLater), (error) => error.code === 'E_WORKSPACE')
  // Warm cache: add the workspace to the host registry afterwards.
  workspaces.push({ id: 'w2', path: createdLater, title: 'Later WS' })
  const resolved = await resolver.resolve(createdLater)
  assert.equal(resolved.title, 'Later WS')
})

test('WorkspaceResolver: DSH 0.4 registry workspaces resolve through the default environment directories', async (t) => {
  const dir = await tempDir(t)
  const main = path.join(dir, 'main-ws')
  const extra = path.join(dir, 'extra-folder')
  await mkdir(main, { recursive: true })
  await mkdir(extra, { recursive: true })
  // DSH 0.4 Workspace entity: no `path`; directories live on the default environment.
  const environments = {
    get: (id) =>
      id === 'env-1'
        ? { id: 'env-1', resources: [{ kind: 'dir', path: main }, { kind: 'dir', path: extra }] }
        : undefined,
    mainDirectory: (id) => {
      if (id !== 'env-1') throw new Error('unknown environment')
      return main
    },
  }
  const resolver = new WorkspaceResolver(
    fakeCtx({
      workspaces: [{ id: 'w1', defaultEnvironmentId: 'env-1', title: 'Env WS', sessionIds: [] }],
      sessions: [],
      environments,
    }),
    { ttlMs: 60_000 },
  )
  const fromMain = await resolver.resolve(main)
  assert.equal(fromMain.title, 'Env WS')
  assert.equal(fromMain.source, 'registry')
  assert.equal(fromMain.root, path.resolve(main))

  const fromExtra = await resolver.resolve(extra)
  assert.equal(fromExtra.source, 'registry', 'every directory resource of the workspace environment is allowlisted')
  assert.equal(fromExtra.title, 'Env WS')
})

test('WorkspaceResolver: DSH 0.4 falls back to environments.mainDirectory when resources are unreadable', async (t) => {
  const dir = await tempDir(t)
  const main = path.join(dir, 'main-only')
  await mkdir(main, { recursive: true })
  const environments = {
    get: () => undefined,
    mainDirectory: (id) => {
      if (id !== 'env-2') throw new Error('unknown environment')
      return main
    },
  }
  const resolver = new WorkspaceResolver(
    fakeCtx({
      workspaces: [{ id: 'w2', defaultEnvironmentId: 'env-2', title: 'Main Only' }],
      sessions: [],
      environments,
    }),
    { ttlMs: 60_000 },
  )
  const info = await resolver.resolve(main)
  assert.equal(info.source, 'registry')
  assert.equal(info.title, 'Main Only')
})

test('headerInWorkspace: DSH 0.4 registry ownership decides before session cwd', async () => {
  const ownerMain = path.resolve('D:\\fixture\\session-map-test-ws-a')
  const ownerExtra = path.resolve('D:\\fixture\\session-map-test-ws-a-extra')
  const otherMain = path.resolve('D:\\fixture\\session-map-test-ws-b')
  const workspaces = [
    { id: 'w-a', defaultEnvironmentId: 'env-a', title: 'A' },
    { id: 'w-b', defaultEnvironmentId: 'env-b', title: 'B' },
  ]
  const environments = {
    get: (id) =>
      id === 'env-a'
        ? { id, resources: [{ kind: 'dir', path: ownerMain }, { kind: 'dir', path: ownerExtra }] }
        : id === 'env-b'
          ? { id, resources: [{ kind: 'dir', path: otherMain }] }
          : undefined,
  }
  const ctx = fakeCtx({
    workspaces,
    environments,
    resolveBySession: (id) => (id === 's-a' ? workspaces[0] : id === 's-b' ? workspaces[1] : undefined),
  })

  // An owned Session counts for its workspace even when its cwd is the secondary folder.
  assert.equal(headerInWorkspace(ctx, { id: 's-a', cwd: ownerExtra }, ownerMain), true)
  // Ownership wins over a cwd that happens to match another workspace.
  assert.equal(headerInWorkspace(ctx, { id: 's-b', cwd: ownerMain }, ownerMain), false)
  // Sessions the registry does not account keep the historical cwd fallback.
  assert.equal(headerInWorkspace(ctx, { id: 's-unowned', cwd: ownerMain }, ownerMain), true)
  assert.equal(headerInWorkspace(ctx, { id: 's-unowned', cwd: otherMain }, ownerMain), false)
  // No registry ownership API (older builds / bare test fakes): cwd only.
  const legacy = fakeCtx({ workspaces })
  assert.equal(headerInWorkspace(legacy, { id: 's-a', cwd: ownerMain }, ownerMain), true)
  assert.equal(headerInWorkspace(legacy, { id: 's-a', cwd: ownerExtra }, ownerMain), false)
})

test('workspaceSessionIds: prefers registry ownership for DSH 0.4 listings', () => {
  const main = path.resolve('D:\\fixture\\session-map-test-list-main')
  const extra = path.resolve('D:\\fixture\\session-map-test-list-extra')
  const other = path.resolve('D:\\fixture\\session-map-test-list-other')
  const workspaces = [{ id: 'w1', defaultEnvironmentId: 'env1', title: 'W1' }]
  const environments = {
    get: (id) =>
      id === 'env1'
        ? { id, resources: [{ kind: 'dir', path: main }, { kind: 'dir', path: extra }] }
        : id === 'env2'
          ? { id, resources: [{ kind: 'dir', path: other }] }
          : undefined,
  }
  const ctx = fakeCtx({
    workspaces,
    environments,
    resolveBySession: (id) => (id === 's-owned' ? workspaces[0] : id === 's-other' ? { id: 'w2', defaultEnvironmentId: 'env2' } : undefined),
  })
  const records = [
    { header: { id: 's-owned', cwd: extra } },
    { header: { id: 's-other', cwd: main } },
    { header: { id: 's-unowned', cwd: main } },
    { header: { id: 's-unowned-elsewhere', cwd: other } },
  ]
  assert.deepEqual(workspaceSessionIds(records, main, ctx), ['s-owned', 's-unowned'])
  assert.deepEqual(workspaceSessionIds(records, main), ['s-other', 's-unowned'], 'without ctx the legacy cwd rule is kept')
})

test('SettingsStore: defaults, merge validation and persistence', async (t) => {
  const home = await tempDir(t)
  const store = new SettingsStore(home)
  assert.deepEqual(await store.load(), DEFAULT_SETTINGS)
  const updated = await store.set({ sidebarMode: 'native', showSubagent: true })
  assert.equal(updated.sidebarMode, 'native')
  assert.equal(updated.showSubagent, true)
  assert.equal(updated.showArchived, true)

  const onDisk = JSON.parse(await readFile(path.join(home, 'session-map', 'settings.json'), 'utf8'))
  assert.equal(onDisk.sidebarMode, 'native')

  const reloaded = new SettingsStore(home)
  assert.equal((await reloaded.load()).sidebarMode, 'native')

  await assert.rejects(store.set({ sidebarMode: 'bogus' }), (error) => error.code === 'E_INVALID')
  await assert.rejects(store.set({ showArchived: 'yes' }), (error) => error.code === 'E_INVALID')
  await assert.rejects(store.set({ knowledgeDir: '.hidden' }), (error) => error.code === 'E_INVALID')
  // Unknown keys are ignored, not fatal.
  const ignored = await store.set({ futureKey: 1 })
  assert.equal(ignored.futureKey, undefined)
})

test('settings merge/normalize: corrupt values fall back to defaults', () => {
  assert.deepEqual(mergeSettings({}, {}), { ...DEFAULT_SETTINGS })
  assert.deepEqual(normalizeSettings({ sidebarMode: 'weird', showArchived: false }), {
    ...DEFAULT_SETTINGS,
    showArchived: false,
  })
  assert.deepEqual(normalizeSettings(null), { ...DEFAULT_SETTINGS })
})

test('sidecar: revision increments and layout persists through flush', async (t) => {
  const home = await tempDir(t)
  const store = new SidecarStore(home)
  const info = {
    key: 'a1b2c3d4e5f6a7b8',
    root: path.join(home, 'ws'),
    canonicalRoot: path.join(home, 'ws').toLowerCase(),
    title: 'ws',
  }
  const state = await store.open(info)
  assert.equal(state.revision, 0)
  assert.equal(state.layout.viewport.zoom, 1)

  state.layout.nodes['session:s1'] = { x: 12, y: -4 }
  const rev1 = store.touch(state)
  assert.equal(rev1, 1)
  state.layout.nodes['knowledge:k1'] = { x: 100, y: 0, collapsed: true }
  const rev2 = store.touch(state)
  assert.equal(rev2, 2)

  await store.flushAll()
  const file = path.join(home, 'session-map', info.key, 'map.json')
  const raw = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(raw.revision, 2)
  assert.deepEqual(raw.layout.nodes['session:s1'], { x: 12, y: -4 })
  assert.deepEqual(raw.layout.nodes['knowledge:k1'], { x: 100, y: 0, collapsed: true })

  const reopened = new SidecarStore(home)
  const state2 = await reopened.open(info)
  assert.equal(state2.revision, 2)
  assert.deepEqual(state2.layout.nodes['session:s1'], { x: 12, y: -4 })
  assert.equal(state2.index.progress.running, false)
})

test('sidecar: corrupt map.json recovers from map.bak.json', async (t) => {
  const home = await tempDir(t)
  const store = new SidecarStore(home)
  const info = { key: 'c0ffee00c0ffee00', root: path.join(home, 'ws'), canonicalRoot: 'x', title: 'ws' }
  const state = await store.open(info)
  state.layout.nodes['session:a'] = { x: 1, y: 1 }
  store.touch(state)
  await store.flushAll()
  // Second save promotes the first generation into map.bak.json.
  state.layout.nodes['session:b'] = { x: 2, y: 2 }
  store.touch(state)
  await store.flushAll()
  const dir = path.join(home, 'session-map', info.key)
  assert.ok((await readdir(dir)).includes('map.bak.json'))

  await writeFile(path.join(dir, 'map.json'), '{ definitely not json', 'utf8')
  const reopened = new SidecarStore(home)
  const recovered = await reopened.open(info)
  assert.equal(recovered.layout.nodes['session:a']?.x, 1)
  assert.equal(recovered.layout.nodes['session:b'], undefined)
  const files = await readdir(dir)
  assert.ok(files.some((name) => name.startsWith('map.corrupt.')))
})

test('sidecar: unrecoverable corruption quarantines and starts empty', async (t) => {
  const home = await tempDir(t)
  const key = 'deadbeefdeadbeef'
  const dir = path.join(home, 'session-map', key)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'map.json'), 'nope', 'utf8')
  await writeFile(path.join(dir, 'map.bak.json'), 'also nope', 'utf8')

  const store = new SidecarStore(home)
  const state = await store.open({ key, root: '/ws', canonicalRoot: 'x', title: 'ws' })
  assert.equal(state.revision, 0)
  assert.deepEqual(state.layout.nodes, {})
  assert.ok((await readdir(dir)).some((name) => name.startsWith('map.corrupt.')))
})

test('normalizeState: malformed sections are dropped, progress never stuck running', () => {
  const state = normalizeState({
    schemaVersion: 1,
    revision: 7,
    layout: { nodes: { good: { x: 1, y: 2 }, bad: { x: 'no' } }, viewport: { x: 'a', y: 0, zoom: -1 } },
    references: { s1: [{ targetKind: 'session', targetId: 's2', firstSeenAt: 5, lastSeq: 3 }, { targetKind: 'bogus', targetId: 'x' }] },
    index: {
      version: INDEX_CACHE_VERSION,
      sessions: { s1: { lastSeq: 3, indexedAt: 4 } },
      progress: { scanned: 1, total: 2, running: true },
    },
  }, { key: 'k', root: 'D:\\ws', title: 'ws' })
  assert.equal(state.revision, 7)
  assert.deepEqual(state.layout.nodes, { good: { x: 1, y: 2 } })
  assert.deepEqual(state.layout.viewport, { x: 0, y: 0, zoom: 1 })
  assert.equal(state.references.s1.length, 1)
  assert.equal(state.references.s1[0].targetKind, 'session')
  assert.equal(state.index.progress.running, false)
  assert.equal(state.index.version, INDEX_CACHE_VERSION)
})

test('normalizeState: stale derived-cache version is dropped so backfill can repair edges', () => {
  const state = normalizeState({
    schemaVersion: 1,
    revision: 9,
    layout: { nodes: { 'session:x': { x: 1, y: 1 } } },
    references: { s1: [{ targetKind: 'knowledge', targetId: 'k1', firstSeenAt: 1, lastSeq: 2 }] },
    index: { version: 1, sessions: { s1: { lastSeq: 2, indexedAt: 3 } }, progress: { scanned: 1, total: 1, running: false } },
  }, { key: 'k', root: 'D:\\ws', title: 'ws' })
  assert.equal(state.revision, 9)
  // Layout is user data: kept.
  assert.deepEqual(state.layout.nodes, { 'session:x': { x: 1, y: 1 } })
  // Derived cache: rebuilt by the next backfill.
  assert.deepEqual(state.references, {})
  assert.deepEqual(state.index.sessions, {})
  assert.equal(state.index.version, INDEX_CACHE_VERSION)
})

test('createEmptyState has the frozen schema skeleton', () => {
  const state = createEmptyState({ key: 'k', root: 'r', title: 't' })
  assert.equal(state.schemaVersion, 1)
  assert.equal(state.workspace.key, 'k')
  assert.deepEqual(state.references, {})
  assert.equal(state.index.version, INDEX_CACHE_VERSION)
  assert.deepEqual(state.index.progress, { scanned: 0, total: 0, running: false })
})

/* ------------------------------------------------------------------------- *
 * Review P1-2 / P2-17: write failures must be observable, coordinates clamped
 * ------------------------------------------------------------------------- */

/** Minimal host context for a real SessionMapRuntime. */
function runtimeCtx(workspaceRoot, extraServices = {}) {
  return {
    get(name) {
      if (name === 'workspaceRegistry') return { list: () => [{ id: 'w1', path: workspaceRoot, title: 'ws' }] }
      return extraServices[name]
    },
    on: () => () => {},
    effect: (fn) => {
      try {
        fn()
      } catch {
        // ignore
      }
      return () => {}
    },
    inject(_deps, callback) {
      callback(this)
    },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register: () => () => {} },
  }
}

async function readyRuntime(t, home) {
  const ws = path.join(home, 'ws')
  await mkdir(ws, { recursive: true })
  const runtime = new SessionMapRuntime(runtimeCtx(ws), { dshHome: path.join(home, 'dsh-home') })
  await runtime.ensureReady()
  t.after(async () => {
    try {
      await runtime.dispose()
    } catch {
      // ignore: teardown is best-effort
    }
  })
  return { runtime, ws }
}

test('sidecar: saveNow rejects on write failure and flush surfaces it; success clears the error', async (t) => {
  const home = await tempDir(t)
  const store = new SidecarStore(home, {
    writeFileAtomic: async () => {
      throw new Error('simulated disk full')
    },
  })
  const info = { key: 'f'.repeat(16), root: path.join(home, 'ws'), canonicalRoot: 'c', title: 'ws' }
  const state = await store.open(info)

  await assert.rejects(store.saveNow(state), /simulated disk full/u)
  store.touch(state)
  await assert.rejects(store.flush(info.key), /simulated disk full/u)

  // Recover: a later successful write clears the recorded failure.
  store.writeFileAtomic = writeFileAtomicCompat
  store.touch(state)
  await store.flush(info.key)
  const written = JSON.parse(await readFile(path.join(home, 'session-map', info.key, 'map.json'), 'utf8'))
  assert.equal(written.workspace.key, info.key)
  store.dispose()
})

test('runtime.mapSaveLayout returns E_INTERNAL with path/reason when the sidecar write fails', async (t) => {
  const home = await tempDir(t)
  const { runtime, ws } = await readyRuntime(t, home)
  await runtime.openWorkspace(ws)
  runtime.sidecar.writeFileAtomic = async () => {
    throw new Error('simulated write failure')
  }
  await assert.rejects(
    runtime.mapSaveLayout({ workspaceRoot: ws, nodes: [{ key: 'session:s1', x: 1, y: 2 }] }),
    (error) => error instanceof AppError
      && error.code === 'E_INTERNAL'
      && typeof error.details.path === 'string'
      && error.details.path.endsWith('map.json')
      && /simulated write failure/u.test(error.details.reason),
  )
  // The failed write must not be retried into a success by the (now healthy) writer.
  runtime.sidecar.writeFileAtomic = writeFileAtomicCompat
  const ok = await runtime.mapSaveLayout({ workspaceRoot: ws, nodes: [{ key: 'session:s1', x: 3, y: 4 }] })
  assert.equal(typeof ok.revision, 'number')
})

/* ------------------------------------------------------------------------- *
 * Unread session state in the sidecar (docs/unread-design.md §2, contract §8.1)
 * ------------------------------------------------------------------------- */

test('sidecar: unread sections default, migrate from older maps and drop malformed entries', () => {
  const empty = createEmptyState({ key: 'k', root: 'r', title: 't' })
  assert.deepEqual(empty.activity, {})
  assert.deepEqual(empty.reads, {})
  assert.deepEqual(empty.manualUnread, {}) // contract §8A.1: defaults to an empty map
  assert.equal(empty.unreadBaselineAt, 0) // 0 = "not initialized yet", never a timestamp

  // Pre-v0.2 sidecar (no unread fields at all) loads as empty instead of throwing.
  const legacy = normalizeState({ schemaVersion: 1, revision: 4, layout: {} }, { key: 'k2', root: 'D:\\ws', title: 'ws' })
  assert.deepEqual(legacy.activity, {})
  assert.deepEqual(legacy.reads, {})
  assert.deepEqual(legacy.manualUnread, {})
  assert.equal(legacy.unreadBaselineAt, 0)

  const migrated = normalizeState({
    schemaVersion: 1,
    revision: 2,
    activity: {
      good: { lastTurnEndAt: 1234, lastTurnEndSeq: 9, lastTurnEndReason: 'completed' },
      noAt: { lastTurnEndAt: 'nope' },
      noReason: { lastTurnEndAt: 5000, lastTurnEndSeq: '7' },
    },
    reads: { good: 99, negative: -1, stringly: '100' },
    manualUnread: {
      good: 777,
      fractional: 888.9,
      zero: 0,
      negative: -5,
      stringly: '900',
      ['__proto__']: 901,
    },
    unreadBaselineAt: 42.9,
  }, { key: 'k', root: 'D:\\ws', title: 'ws' })
  assert.deepEqual(migrated.activity, {
    good: { lastTurnEndAt: 1234, lastTurnEndSeq: 9, lastTurnEndReason: 'completed' },
    noReason: { lastTurnEndAt: 5000, lastTurnEndSeq: 7, lastTurnEndReason: 'unknown' },
  })
  assert.deepEqual(migrated.reads, { good: 99 })
  // Only finite positive timestamps on safe session-id keys survive (§8A.1).
  assert.deepEqual(migrated.manualUnread, { good: 777, fractional: 888 })
  assert.equal(migrated.unreadBaselineAt, 42)
})

test('runtime.map.load: initializes the unread baseline once, prunes orphans and persists', async (t) => {
  const home = await tempDir(t)
  const ws = path.join(home, 'ws')
  await mkdir(ws, { recursive: true })
  const dshHome = path.join(home, 'dsh-home')
  const key = workspaceKeyFor(ws)
  const dir = path.join(dshHome, 'session-map', key)
  await mkdir(dir, { recursive: true })
  // A map.json from an older build: stale index cache, orphan unread entries,
  // and (importantly) no `unreadBaselineAt` field.
  await writeFile(path.join(dir, 'map.json'), JSON.stringify({
    schemaVersion: 1,
    revision: 7,
    workspace: { key, root: ws, title: 'ws' },
    layout: { version: 1, nodes: { 'session:keep': { x: 1, y: 2 } }, parents: {}, viewport: { x: 0, y: 0, zoom: 1 } },
    references: {},
    index: {
      version: 1,
      sessions: { keep: { lastSeq: 1, indexedAt: 1 } },
      knowledge: {},
      progress: { scanned: 1, total: 1, running: true },
    },
    activity: {
      keep: { lastTurnEndAt: 1000, lastTurnEndSeq: 5, lastTurnEndReason: 'completed' },
      gone: { lastTurnEndAt: 2000, lastTurnEndSeq: 9, lastTurnEndReason: 'completed' },
    },
    reads: { keep: 111, gone: 222 },
    manualUnread: { keep: 555, gone: 666 },
  }, null, 2), 'utf8')

  const sessions = [{ header: { id: 'keep', cwd: ws, createdAt: 1 }, live: false, persisted: true }]
  const runtime = new SessionMapRuntime(runtimeCtx(ws, {
    sessionQuery: {
      listSessions: async () => sessions,
      readSession: async () => ({
        inheritedEventCount: 0,
        events: [{ type: 'turn/end', seq: 6, time: 3000, data: { turn: 1, reason: { kind: 'completed' } } }],
      }),
    },
  }), { dshHome })
  await runtime.ensureReady()
  t.after(async () => {
    try {
      await runtime.dispose()
    } catch {
      // ignore: teardown is best-effort
    }
  })

  const first = await runtime.mapLoad({ workspaceRoot: ws })
  assert.equal(first.workspaceKey, key)
  assert.ok(first.unreadBaselineAt > 0, 'baseline is initialized on the first map.load')
  assert.deepEqual(Object.keys(first.activity), ['keep'], 'orphan activity pruned')
  assert.deepEqual(first.reads, { keep: 111 }, 'orphan reads pruned')
  assert.deepEqual(first.manualUnread, { keep: 555 }, 'orphan manual-unread flags pruned')
  // Layout survives the index-cache migration.
  assert.deepEqual(first.layout.nodes['session:keep'], { x: 1, y: 2 })

  // The async backfill re-reads the (version-bumped) session and refreshes activity.
  let latest
  for (let attempt = 0; attempt < 200; attempt += 1) {
    latest = await runtime.mapLoad({ workspaceRoot: ws })
    if (latest.indexStatus.running === false && latest.activity.keep?.lastTurnEndAt === 3000) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.deepEqual(latest.activity.keep, { lastTurnEndAt: 3000, lastTurnEndSeq: 6, lastTurnEndReason: 'completed' })
  assert.equal(latest.unreadBaselineAt, first.unreadBaselineAt, 'baseline initialized exactly once')
  assert.equal(latest.activity.gone, undefined)

  await runtime.sidecar.flushAll()
  const raw = JSON.parse(await readFile(path.join(dir, 'map.json'), 'utf8'))
  assert.equal(raw.unreadBaselineAt, first.unreadBaselineAt)
  assert.deepEqual(raw.reads, { keep: 111 })
  assert.deepEqual(raw.manualUnread, { keep: 555 }, 'pruned manual-unread flags are persisted')
  assert.equal(raw.activity.gone, undefined)
  assert.equal(raw.index.version, INDEX_CACHE_VERSION)
  assert.equal(raw.layout.nodes['session:keep'].x, 1)
})

test('runtime.mapMarkRead: a failed sidecar write surfaces E_INTERNAL with path/reason', async (t) => {
  const home = await tempDir(t)
  const { runtime, ws } = await readyRuntime(t, home)
  await runtime.openWorkspace(ws)
  runtime.sidecar.writeFileAtomic = async () => {
    throw new Error('simulated read-state write failure')
  }
  await assert.rejects(
    runtime.mapMarkRead({ workspaceRoot: ws, sessionId: 'session-1' }),
    (error) => error instanceof AppError
      && error.code === 'E_INTERNAL'
      && typeof error.details.path === 'string'
      && error.details.path.endsWith('map.json')
      && /simulated read-state write failure/u.test(error.details.reason),
  )
})

test('unread helpers: manualUnread flags snapshot/prune/clear semantics (contract §8A.1)', () => {
  const state = createEmptyState({ key: 'k', root: 'r', title: 't' })
  ensureUnreadState(state)
  assert.deepEqual(unreadSnapshot(state).manualUnread, {})

  // A new flag is stored, floored, and reported by the snapshot.
  assert.equal(setManualUnread(state, 's1', 111.9), true)
  assert.deepEqual(state.manualUnread, { s1: 111 })
  assert.deepEqual(unreadSnapshot(state).manualUnread, { s1: 111 })
  // Idempotent: an existing flag keeps its original timestamp.
  assert.equal(setManualUnread(state, 's1', 222), false)
  assert.equal(state.manualUnread.s1, 111)
  // Unusable ids/timestamps are refused.
  assert.equal(setManualUnread(state, '', 333), false)
  assert.equal(setManualUnread(state, '__proto__', 333), false)
  assert.equal(setManualUnread(state, 's2', Number.NaN), false)
  assert.equal(setManualUnread(state, 's2', -1), false)
  assert.equal(setManualUnread(state, 's2', 0), false)
  assert.deepEqual(unreadSnapshot(state).manualUnread, { s1: 111 })

  // Pruning follows the workspace session listing like activity/reads.
  assert.equal(setManualUnread(state, 'gone', 444), true)
  assert.equal(pruneUnreadState(state, new Set(['s1'])), true)
  assert.deepEqual(state.manualUnread, { s1: 111 })
  assert.equal(pruneUnreadState(state, new Set(['s1'])), false)

  // Explicit clears (one session / everything) report whether they changed.
  assert.equal(clearManualUnread(state, 's1'), true)
  assert.equal(clearManualUnread(state, 's1'), false)
  assert.equal(clearAllManualUnread(state), false)
  setManualUnread(state, 'a', 1)
  setManualUnread(state, 'b', 2)
  assert.equal(clearAllManualUnread(state), true)
  assert.deepEqual(state.manualUnread, {})
})

test('runtime.mapMarkUnread: idempotent flag, persisted and reloaded from disk', async (t) => {
  const home = await tempDir(t)
  const dshHome = path.join(home, 'dsh-home')
  const { runtime, ws } = await readyRuntime(t, home)
  const workspace = await runtime.openWorkspace(ws)

  const first = await runtime.mapMarkUnread({ workspaceRoot: ws, sessionId: 'session-a' })
  assert.equal(typeof first.revision, 'number')
  assert.ok(first.manualUnreadAt > 0)
  // Repeated mark is free: same timestamp, same revision (contract §8A.2).
  const again = await runtime.mapMarkUnread({ workspaceRoot: ws, sessionId: 'session-a' })
  assert.deepEqual(again, first)

  // The RPC flushed the flag to the sidecar itself.
  const file = path.join(dshHome, 'session-map', workspace.info.key, 'map.json')
  const raw = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(raw.manualUnread['session-a'], first.manualUnreadAt)

  // A fresh store over the same HOME loads the flag back (a restart keeps it).
  const reopened = new SidecarStore(dshHome)
  t.after(() => reopened.dispose())
  const reloaded = await reopened.open(workspace.info)
  assert.equal(reloaded.manualUnread['session-a'], first.manualUnreadAt)

  // Invalid payloads are business errors, not exceptions escaping the handler.
  await assert.rejects(
    runtime.mapMarkUnread({ workspaceRoot: ws, sessionId: '   ' }),
    (error) => error instanceof AppError && error.code === 'E_INVALID',
  )
  await assert.rejects(
    runtime.mapMarkUnread({ workspaceRoot: ws }),
    (error) => error instanceof AppError && error.code === 'E_INVALID',
  )
})

test('runtime.map.load: a map.json without manualUnread loads the section as empty', async (t) => {
  const home = await tempDir(t)
  const ws = path.join(home, 'ws')
  await mkdir(ws, { recursive: true })
  const dshHome = path.join(home, 'dsh-home')
  const key = workspaceKeyFor(ws)
  const dir = path.join(dshHome, 'session-map', key)
  await mkdir(dir, { recursive: true })
  // A pre-v0.9 sidecar: no `manualUnread` field at all (contract §8A.1 compat).
  await writeFile(path.join(dir, 'map.json'), JSON.stringify({
    schemaVersion: 1,
    revision: 3,
    workspace: { key, root: ws, title: 'ws' },
    layout: {},
    references: {},
    activity: {},
    reads: {},
    unreadBaselineAt: 1000,
  }, null, 2), 'utf8')

  const sessions = [{ header: { id: 'keep', cwd: ws, createdAt: 1 }, live: false, persisted: true }]
  const runtime = new SessionMapRuntime(runtimeCtx(ws, {
    sessionQuery: {
      listSessions: async () => sessions,
      readSession: async () => ({ inheritedEventCount: 0, events: [] }),
    },
  }), { dshHome })
  await runtime.ensureReady()
  t.after(async () => {
    try {
      await runtime.dispose()
    } catch {
      // ignore: teardown is best-effort
    }
  })

  const load = await runtime.mapLoad({ workspaceRoot: ws })
  assert.ok('manualUnread' in load, 'map.load always exposes the section')
  assert.deepEqual(load.manualUnread, {})
})

test('map.saveLayout clamps coordinates to ±1e6 and rejects out-of-range values', async (t) => {
  const home = await tempDir(t)
  const { runtime, ws } = await readyRuntime(t, home)
  await assert.rejects(
    runtime.mapSaveLayout({ workspaceRoot: ws, nodes: [{ key: 'session:s1', x: 1_000_001, y: 0 }] }),
    (error) => error instanceof AppError && error.code === 'E_INVALID' && error.details.limit === 1_000_000,
  )
  await assert.rejects(
    runtime.mapSaveLayout({ workspaceRoot: ws, nodes: [{ key: 'session:s1', x: 0, y: -1e7 }] }),
    (error) => error instanceof AppError && error.code === 'E_INVALID',
  )
  // Boundary values are accepted.
  const ok = await runtime.mapSaveLayout({ workspaceRoot: ws, nodes: [{ key: 'session:s1', x: -1_000_000, y: 1_000_000 }] })
  assert.equal(typeof ok.revision, 'number')
})

/* ------------------------------------------------------------------------- *
 * Concurrency: concurrent first open must not build two sidecar states and
 * flush a stale snapshot over the canonical map.json (isolated regression).
 * ------------------------------------------------------------------------- */

test('sidecar.open: concurrent first opens share one state object and load once', async (t) => {
  const home = await tempDir(t)
  const root = path.join(home, 'ws')
  const info = { key: 'abcdef0123456789', root, canonicalRoot: comparisonKey(root), title: 'ws' }
  const store = new SidecarStore(home)
  // Count mapPath resolutions as a proxy for "how many #load passes ran".
  let mapPathCalls = 0
  const originalMapPath = store.mapPath.bind(store)
  store.mapPath = (key) => {
    mapPathCalls += 1
    return originalMapPath(key)
  }

  const [first, second, third] = await Promise.all([store.open(info), store.open(info), store.open(info)])
  assert.equal(first, second, 'concurrent opens return the same object')
  assert.equal(second, third)
  assert.equal(store.stateByKey(info.key), first, 'the shared object is the cached winner')
  assert.equal(mapPathCalls, 1, 'the sidecar is loaded exactly once')

  // Mutations through either caller land in the one canonical state, and the
  // flush writes that state (not an initial snapshot).
  first.layout.nodes['session:a'] = { x: 1, y: 2 }
  store.touch(first)
  second.activity.s1 = { lastTurnEndAt: 1000, lastTurnEndSeq: 5, lastTurnEndReason: 'completed' }
  store.touch(second)
  await store.flushAll()
  const raw = JSON.parse(await readFile(path.join(home, 'session-map', info.key, 'map.json'), 'utf8'))
  assert.equal(raw.revision, second.revision)
  assert.deepEqual(raw.layout.nodes['session:a'], { x: 1, y: 2 })
  assert.deepEqual(raw.activity.s1, { lastTurnEndAt: 1000, lastTurnEndSeq: 5, lastTurnEndReason: 'completed' })
  store.dispose()
})

test('sidecar.scheduleSave: a debouncer created from a stale object writes the canonical state', async (t) => {
  const home = await tempDir(t)
  const root = path.join(home, 'ws')
  const info = { key: '0123456789abcdef', root, canonicalRoot: comparisonKey(root), title: 'ws' }
  const store = new SidecarStore(home)
  const canonical = await store.open(info)
  // Simulate the old race: an obsolete state object for the same key creates
  // the debouncer first; a later touch/flush must still persist `canonical`.
  const stale = createEmptyState({ key: info.key, root, title: 'ws' })
  stale.revision = 99
  store.scheduleSave(stale)
  canonical.layout.nodes['session:live'] = { x: 7, y: 8 }
  store.touch(canonical)
  await store.flush(info.key)

  const raw = JSON.parse(await readFile(path.join(home, 'session-map', info.key, 'map.json'), 'utf8'))
  assert.equal(raw.revision, canonical.revision, 'stale revision 99 must not reach the disk')
  assert.deepEqual(raw.layout.nodes['session:live'], { x: 7, y: 8 })
  assert.equal(raw.unreadBaselineAt, 0)
  store.dispose()
})

test('runtime.openWorkspace: concurrent first opens share one workspace and register once', async (t) => {
  const home = await tempDir(t)
  const ws = path.join(home, 'ws')
  await mkdir(ws, { recursive: true })
  const runtime = new SessionMapRuntime(runtimeCtx(ws), { dshHome: path.join(home, 'dsh-home') })
  await runtime.ensureReady()
  t.after(async () => {
    try {
      await runtime.dispose()
    } catch {
      // ignore: teardown is best-effort
    }
  })

  const registrations = []
  const originalRegister = runtime.indexer.registerWorkspace.bind(runtime.indexer)
  runtime.indexer.registerWorkspace = (workspace) => {
    registrations.push(workspace)
    return originalRegister(workspace)
  }

  const [first, second, third] = await Promise.all([
    runtime.openWorkspace(ws),
    runtime.openWorkspace(ws),
    runtime.openWorkspace(ws),
  ])
  assert.equal(first, second, 'concurrent opens return the same workspace entry')
  assert.equal(second, third)
  assert.equal(first.state, second.state, 'they share one sidecar state')
  assert.equal(runtime.workspaces.size, 1)
  assert.equal(registrations.length, 1, 'the indexer registers the workspace once')

  // The unread baseline is still initialized exactly once under concurrent map.load.
  const [load1, load2] = await Promise.all([
    runtime.mapLoad({ workspaceRoot: ws }),
    runtime.mapLoad({ workspaceRoot: ws, currentSessionId: 'session-x' }),
  ])
  assert.ok(load1.unreadBaselineAt > 0)
  assert.equal(load1.unreadBaselineAt, load2.unreadBaselineAt)
  assert.equal(runtime.indexer.workspaces.size, 1)
})
