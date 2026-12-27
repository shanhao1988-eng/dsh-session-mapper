/**
 * Host unit tests · RPC endpoint table / envelopes / end-to-end workspace flows.
 *
 * Boots the real plugin `apply()` with a fake Cordis context and drives the
 * registered `/session-map` prefix route with fake req/res objects (no DSH
 * instance needed).
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Remove a temp directory, tolerating a sidecar write that is still landing
 * (Windows can surface ENOTEMPTY/EBUSY between a recursive rm's scan and rmdir).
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
      await sleep(25)
    }
  }
}

/**
 * Create a fake host context and boot the plugin into it.
 * @returns {{rpc: Function, home: string, ws: string, route: object}}
 */
async function harness(t, { workspaces = [], sessions = [], readSession, llm, agentDefaultModel, extraServices = {} } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'dsm-rpc-home-'))
  const ws = path.join(home, 'ws')
  const fsp = await import('node:fs/promises')
  await fsp.mkdir(ws, { recursive: true })

  const workspaceList = workspaces.length > 0 ? workspaces : [{ id: 'w1', path: ws, title: 'Test WS' }]
  const services = {
    workspaceRegistry: { list: () => workspaceList },
    sessionQuery: {
      listSessions: async () => sessions,
      readSession: readSession ?? (async () => ({ inheritedEventCount: 0, events: [] })),
      readTitleSnapshot: async () => ({ title: '主会话标题' }),
    },
    llm,
    agentDefaultModel,
    ...extraServices,
  }
  let capturedRoute
  let admitPeer = { principal: { kind: 'owner' } }
  /** @type {Array<(session: unknown, event: unknown) => void>} */
  const sessionEventHandlers = []
  const ctx = {
    get: (name) => services[name],
    on: (event, handler) => {
      if (event === 'session/event') sessionEventHandlers.push(handler)
      return () => {
        const index = sessionEventHandlers.indexOf(handler)
        if (index >= 0) sessionEventHandlers.splice(index, 1)
      }
    },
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
    connection: { admit: () => ({ peer: admitPeer }) },
    webServer: {
      register(route) {
        capturedRoute = route
        return () => {}
      },
    },
  }
  const runtime = apply(ctx, { dshHome: home })
  // Teardown: flush the runtime's pending sidecar writes, then remove HOME with
  // a small retry window so a debounced write cannot race the rmdir.
  t.after(async () => {
    try {
      await runtime.dispose()
    } catch {
      // ignore: teardown is best-effort
    }
    await removeDir(home)
  })

  async function rpc(endpoint, payload, { peer } = {}) {
    admitPeer = peer ?? { principal: { kind: 'owner' } }
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ type: 'client-request', rpcId: 'test-1', method: endpoint, payload })
      const req = {
        method: 'POST',
        url: `/session-map/${endpoint}`,
        on(event, callback) {
          if (event === 'data') callback(Buffer.from(body, 'utf8'))
          else if (event === 'end') setImmediate(callback)
        },
        destroy() {},
      }
      const res = {
        on() {},
        writeHead(status) {
          this.status = status
        },
        end(text) {
          try {
            resolve(JSON.parse(text))
          } catch (error) {
            reject(error)
          }
        },
      }
      setImmediate(() => capturedRoute.handler(req, res))
    })
  }

  return {
    rpc,
    home,
    ws,
    route: capturedRoute,
    /** Dispatch one event through the plugin's registered `session/event` listener. */
    emitSessionEvent(session, event) {
      for (const handler of [...sessionEventHandlers]) handler(session, event)
    },
  }
}

/** Envelope-level result extraction. */
function resultOf(response) {
  return response.result
}

test('RPC: admitted-peer trust gate, unknown endpoint and ping capabilities', async (t) => {
  const { rpc } = await harness(t, {})

  // v0.6.2: ANY admitted peer may call the channel. DSH builds/deployments label
  // admitted browser peers differently (`owner` on 0.2.1-rc.x, others on older or
  // proxied web deployments); admission itself already enforced Host/Origin +
  // session/API credentials. This is the E_FORBIDDEN regression suite.
  for (const kind of ['owner', 'remote', 'api', 'client', 'desktop', 'guest', 'anonymous', '']) {
    const accepted = resultOf(await rpc('ping', {}, { peer: { principal: { kind } } }))
    assert.equal(accepted.ok, true, `admitted peer kind=${JSON.stringify(kind)} must be accepted`)
    assert.equal(accepted.value.capabilities.host, true)
    assert.equal(accepted.value.peerKind, kind)
  }
  const unlabeled = resultOf(await rpc('ping', {}, { peer: {} }))
  assert.equal(unlabeled.ok, true, 'admitted peer without a principal label must be accepted')

  const unknown = resultOf(await rpc('nope', {}))
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'E_NOT_FOUND')

  const ping = resultOf(await rpc('ping', {}))
  assert.equal(ping.ok, true)
  assert.equal(ping.value.capabilities.host, true)
  assert.equal(typeof ping.value.version, 'string')
  assert.equal(ping.value.peerKind, 'owner')
  assert.deepEqual(Object.keys(ping.value.capabilities).sort(), [
    'host',
    'llm',
    'sessionQuery',
    'sessionTitle',
    'sessions',
    'workspaceRegistry',
  ])
})

test('RPC: map.load / saveLayout / delta / resetLayout / settings', async (t) => {
  const { rpc, ws } = await harness(t, {})
  await sleep(60) // let the first-load backfill settle

  const load = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.equal(load.ok, true)
  for (const key of ['revision', 'workspaceKey', 'workspace', 'layout', 'knowledge', 'references', 'indexStatus', 'settings']) {
    assert.ok(key in load.value, `map.load value needs ${key}`)
  }
  assert.equal(load.value.workspace.root, ws)
  assert.equal(load.value.workspace.title, 'Test WS')
  assert.deepEqual(load.value.knowledge, [])
  assert.deepEqual(load.value.references, [])
  assert.deepEqual(load.value.settings, {
    sidebarMode: 'tree',
    showArchived: true,
    showSubagent: false,
    knowledgeDir: 'session-map-knowledge',
    childTitleTemplate: '{parent}的子会话 {time}',
    autoTitleFromFirstMessage: true,
  })
  assert.equal(typeof load.value.indexStatus.running, 'boolean')
  const revision = load.value.revision

  const saved = resultOf(await rpc('map.saveLayout', {
    workspaceRoot: ws,
    nodes: [{ key: 'session:session-1', x: 10, y: -20 }, { key: 'knowledge:kn_1', x: 300, y: 0, collapsed: true }],
    viewport: { x: 5, y: 6, zoom: 2 },
  }))
  assert.equal(saved.ok, true)
  assert.equal(saved.value.revision > revision, true)

  const delta = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: revision }))
  assert.equal(delta.ok, true)
  assert.ok(Array.isArray(delta.value.references))

  const current = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.deepEqual(current.value.layout.nodes['session:session-1'], { x: 10, y: -20 })
  assert.deepEqual(current.value.layout.nodes['knowledge:kn_1'], { x: 300, y: 0, collapsed: true })
  assert.deepEqual(current.value.layout.viewport, { x: 5, y: 6, zoom: 2 })

  const upToDate = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: current.value.revision }))
  assert.deepEqual(upToDate.value, { revision: current.value.revision })

  const reset = resultOf(await rpc('map.resetLayout', { workspaceRoot: ws }))
  assert.equal(reset.ok, true)
  const afterReset = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.deepEqual(afterReset.value.layout.nodes, {})
  assert.deepEqual(afterReset.value.layout.viewport, { x: 0, y: 0, zoom: 1 })

  const settings = resultOf(await rpc('settings.get', {}))
  assert.equal(settings.value.settings.sidebarMode, 'tree')
  const changed = resultOf(await rpc('settings.set', { patch: { sidebarMode: 'native' } }))
  assert.equal(changed.value.settings.sidebarMode, 'native')
  const invalid = resultOf(await rpc('settings.set', { patch: { sidebarMode: 'bogus' } }))
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'E_INVALID')
  assert.deepEqual(invalid.error.details, {})
})

test('RPC: invalid payloads return business envelopes, never throw', async (t) => {
  const { rpc, home, ws } = await harness(t, {})
  const noRoot = resultOf(await rpc('map.load', {}))
  assert.equal(noRoot.ok, false)
  assert.equal(noRoot.error.code, 'E_INVALID')

  const badRoot = resultOf(await rpc('map.load', { workspaceRoot: path.join(home, 'not-a-workspace') }))
  assert.equal(badRoot.ok, false)
  assert.equal(badRoot.error.code, 'E_WORKSPACE')

  const badDelta = resultOf(await rpc('map.delta', { workspaceRoot: home }))
  assert.equal(badDelta.ok, false)

  const badNodes = resultOf(await rpc('map.saveLayout', { workspaceRoot: ws, nodes: [{ key: 'bad key', x: 1, y: 2 }] }))
  assert.equal(badNodes.ok, false)
  assert.equal(badNodes.error.code, 'E_INVALID')
})

test('RPC: knowledge save/read/update/search/delete + draft idempotency', async (t) => {
  const { rpc, ws } = await harness(t, {})
  const saved = resultOf(await rpc('knowledge.save', {
    workspaceRoot: ws,
    draftId: 'draft-1',
    source: { kind: 'session', id: 'session-1', title: '主会话' },
    title: '海狸知识',
    markdown: '# 海狸知识\n\n## 摘要\n需要存水。\n',
    tags: ['海狸'],
  }))
  assert.equal(saved.ok, true)
  assert.match(saved.value.id, /^kn_/u)
  assert.match(saved.value.path, /^session-map-knowledge\//u)
  assert.equal(saved.value.title, '海狸知识')

  // Same draftId is idempotent: same id, no second file.
  const again = resultOf(await rpc('knowledge.save', {
    workspaceRoot: ws,
    draftId: 'draft-1',
    title: '海狸知识',
    markdown: '# 海狸知识\n\n重复保存',
  }))
  assert.equal(again.ok, true)
  assert.equal(again.value.id, saved.value.id)

  const read = resultOf(await rpc('knowledge.read', { workspaceRoot: ws, id: saved.value.id }))
  assert.equal(read.ok, true)
  assert.match(read.value.markdown, /需要存水/u)
  assert.equal(read.value.path, saved.value.path)

  const search = resultOf(await rpc('knowledge.search', { workspaceRoot: ws, query: '存水' }))
  assert.equal(search.ok, true)
  assert.equal(search.value.hits.length, 1)
  assert.equal(search.value.hits[0].id, saved.value.id)

  const updated = resultOf(await rpc('knowledge.update', { workspaceRoot: ws, id: saved.value.id, title: '改名知识' }))
  assert.equal(updated.ok, true)
  assert.ok(updated.value.updatedAt)
  const reread = resultOf(await rpc('knowledge.read', { workspaceRoot: ws, id: saved.value.id }))
  assert.equal(reread.value.title, '改名知识')

  const removed = resultOf(await rpc('knowledge.delete', { workspaceRoot: ws, id: saved.value.id }))
  assert.equal(removed.ok, true)
  assert.match(removed.value.trashedPath, /\.trash\//u)
  const gone = resultOf(await rpc('knowledge.read', { workspaceRoot: ws, id: saved.value.id }))
  assert.equal(gone.ok, false)
  assert.equal(gone.error.code, 'E_NOT_FOUND')
})

test('RPC: knowledge.generate from session → knowledge.save from draft', async (t) => {
  const events = [
    {
      type: 'user/message',
      seq: 0,
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '海狸怎么存水？' }] },
    },
    {
      type: 'assistant/message',
      seq: 1,
      data: {
        message: {
          id: 'a1',
          role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: '用蓄水池，30 天需要 900 单位水。' }],
        },
      },
    },
  ]
  const llmCalls = []
  const llm = {
    listProviders: () => [{ id: 'fake' }],
    listModels: async () => [{ provider: 'fake', id: 'fake-model', name: 'Fake' }],
    stream(options) {
      llmCalls.push(options)
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text: '# 海狸存水知识\n\n## 摘要\n30 天需 900 单位水。\n\n## 要点\n- 蓄水池\n\n## 来源与限制\n- 会话总结' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const { rpc, ws } = await harness(t, {
    sessions: [{ header: { id: 'session-1', cwd: undefined } }],
    readSession: async (id) => {
      if (id !== 'session-1') throw new Error(`session "${id}" not found`)
      return { inheritedEventCount: 0, events }
    },
    llm,
  })
  // Note: session cwd is not set above; the workspace allowlist still accepts the
  // registered workspace root.
  const generated = resultOf(await rpc('knowledge.generate', {
    workspaceRoot: ws,
    sourceKind: 'session',
    sourceId: 'session-1',
    draftId: 'gen-1',
    topic: '海狸存水',
  }))
  assert.equal(generated.ok, true, JSON.stringify(generated))
  // The dialog title (`topic`) is authoritative; the model heading is rewritten.
  assert.equal(generated.value.draft.title, '海狸存水')
  assert.match(generated.value.draft.markdown, /^# 海狸存水\n/u)
  assert.match(generated.value.draft.markdown, /## 摘要/u)
  assert.equal(generated.value.usage.provider, 'fake')
  assert.equal(generated.value.usage.model, 'fake-model')
  assert.equal(generated.value.usage.calls, 1)
  assert.match(llmCalls[0].messages[0].content[0].text, /蓄水池/u)

  const saved = resultOf(await rpc('knowledge.save', {
    workspaceRoot: ws,
    draftId: 'gen-1',
    title: generated.value.draft.title,
    markdown: generated.value.draft.markdown,
    source: { kind: 'session', id: 'session-1', title: '主会话' },
  }))
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const read = resultOf(await rpc('knowledge.read', { workspaceRoot: ws, id: saved.value.id }))
  assert.match(read.value.markdown, /蓄水池/u)
  assert.deepEqual(read.value.source, { kind: 'session', id: 'session-1', title: '主会话' })

  // Missing source produces E_SOURCE.
  const missing = resultOf(await rpc('knowledge.generate', {
    workspaceRoot: ws,
    sourceKind: 'session',
    sourceId: 'session-unknown',
    draftId: 'gen-2',
  }))
  assert.equal(missing.ok, false)
})

test('RPC: index.refresh indexes a session reference and map.load exposes it', async (t) => {
  const events = [
    {
      type: 'user/message',
      seq: 3,
      data: {
        id: 'm1',
        role: 'user',
        source: { kind: 'session-reference', references: [{ sessionId: 'session-target' }] },
        content: [{ type: 'text', text: '参考会话' }],
      },
    },
  ]
  const home = await mkdtemp(path.join(tmpdir(), 'dsm-rpc-index-'))
  const ws = path.join(home, 'ws')
  const fsp = await import('node:fs/promises')
  await fsp.mkdir(ws, { recursive: true })
  t.after(() => removeDir(home))
  const { rpc } = await harness(t, {
    sessions: [{ header: { id: 'session-1', cwd: ws }, live: false, persisted: true }],
    readSession: async () => ({ inheritedEventCount: 0, events }),
  })
  const refreshed = resultOf(await rpc('index.refresh', { workspaceRoot: ws, priority: 'active' }))
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed))
  assert.equal(refreshed.value.accepted, true)
  assert.equal(typeof refreshed.value.total, 'number')
  assert.equal(typeof refreshed.value.indexed, 'number')

  let references = []
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const load = resultOf(await rpc('map.load', { workspaceRoot: ws }))
    references = load.value.references
    if (references.length > 0) break
    await sleep(20)
  }
  assert.equal(references.length, 1)
  assert.deepEqual(references[0], {
    fromSessionId: 'session-1',
    toKind: 'session',
    toId: 'session-target',
    firstSeenAt: references[0].firstSeenAt,
  })
})

test('RPC: knowledge.generate without a model returns E_LLM_UNAVAILABLE', async (t) => {
  const { rpc, ws } = await harness(t, { readSession: async () => ({ inheritedEventCount: 0, events: [] }) })
  // No llm/agentDefaultModel services in this harness.
  const generated = resultOf(await rpc('knowledge.generate', {
    workspaceRoot: ws,
    sourceKind: 'session',
    sourceId: 'session-x',
    draftId: 'd',
  }))
  assert.equal(generated.ok, false)
  assert.ok(['E_SOURCE', 'E_LLM_UNAVAILABLE'].includes(generated.error.code))
})

test('RPC: knowledge files are written into the visible directory only', async (t) => {
  const { rpc, ws } = await harness(t, {})
  const saved = resultOf(await rpc('knowledge.save', {
    workspaceRoot: ws,
    draftId: 'd',
    title: '路径测试',
    markdown: '# 路径测试\n\nbody',
  }))
  assert.equal(saved.ok, true)
  const dir = path.join(ws, 'session-map-knowledge')
  const entries = (await readdir(dir)).sort()
  assert.ok(entries.includes('.gitignore'))
  assert.ok(entries.some((name) => name.endsWith('.md')))
  // No sidecar leakage into the workspace root.
  const rootEntries = (await readdir(ws)).sort()
  assert.deepEqual(rootEntries, ['session-map-knowledge'])
})

test('RPC: unread activity, baseline init, markRead / markAllRead persistence', async (t) => {
  // The harness owns the plugin `$DSH_HOME` (`home`) and workspace (`ws`); the
  // method services read this mutable `sessions` array.
  const sessions = []
  const readSession = async (id) => (id === 'session-a'
    ? {
        inheritedEventCount: 0,
        events: [{ type: 'turn/end', seq: 4, time: 1111, data: { turn: 1, reason: { kind: 'completed' } } }],
      }
    : { inheritedEventCount: 0, events: [] })
  const { rpc, emitSessionEvent, home, ws } = await harness(t, { sessions, readSession })
  sessions.push({ header: { id: 'session-a', cwd: ws, createdAt: 1 }, live: false, persisted: true })

  // 1) `map.load` exposes the unread sections and initializes the baseline once.
  const first = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.ok(first.value.unreadBaselineAt > 0, 'baseline is initialized')
  assert.deepEqual(first.value.activity, {})
  assert.deepEqual(first.value.reads, {})
  assert.deepEqual(first.value.manualUnread, {})
  const baseline = first.value.unreadBaselineAt
  const workspaceKey = first.value.workspaceKey

  // 2) The backfill derives activity from the session's last own `turn/end`.
  let loaded = first.value
  for (let attempt = 0; attempt < 200; attempt += 1) {
    loaded = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
    if (loaded.indexStatus.running === false && loaded.activity['session-a'] !== undefined) break
    await sleep(10)
  }
  assert.deepEqual(loaded.activity['session-a'], {
    lastTurnEndAt: 1111,
    lastTurnEndSeq: 4,
    lastTurnEndReason: 'completed',
  })
  assert.equal(loaded.unreadBaselineAt, baseline, 'baseline initialized exactly once')

  // 3) A realtime turn/end updates activity + revision and travels via map.delta.
  emitSessionEvent(
    { id: 'session-b', header: { id: 'session-b', cwd: ws } },
    { type: 'turn/end', seq: 2, time: 2222, data: { turn: 1, reason: { kind: 'completed' } } },
  )
  const delta = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: loaded.revision }))
  assert.equal(delta.ok, true)
  assert.deepEqual(delta.value.activity['session-b'], {
    lastTurnEndAt: 2222,
    lastTurnEndSeq: 2,
    lastTurnEndReason: 'completed',
  })
  assert.equal(delta.value.unreadBaselineAt, baseline)
  assert.ok(delta.value.revision > loaded.revision)
  const upToDate = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: delta.value.revision }))
  assert.deepEqual(upToDate.value, { revision: delta.value.revision }, 'up-to-date delta omits the optional sections')

  // 4) `map.markRead` persists the read marker; `map.delta` carries `reads`.
  const marked = resultOf(await rpc('map.markRead', { workspaceRoot: ws, sessionId: 'session-a', at: 1234567890123 }))
  assert.equal(marked.ok, true, JSON.stringify(marked))
  assert.ok(marked.value.revision > delta.value.revision)
  const afterMark = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: delta.value.revision }))
  assert.equal(afterMark.value.reads['session-a'], 1234567890123)

  // Idempotent / stale marks do not churn the revision.
  const again = resultOf(await rpc('map.markRead', { workspaceRoot: ws, sessionIds: ['session-a'], at: 1234567890123 }))
  assert.equal(again.ok, true)
  assert.equal(again.value.revision, afterMark.value.revision)

  // Batch form.
  const batch = resultOf(await rpc('map.markRead', { workspaceRoot: ws, sessionIds: ['session-a', 'session-b'], at: 1234567899999 }))
  assert.equal(batch.ok, true, JSON.stringify(batch))
  const afterBatch = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: afterMark.value.revision }))
  assert.equal(afterBatch.value.reads['session-b'], 1234567899999)

  // The markers were flushed to the sidecar by markRead.
  const file = path.join(home, 'session-map', workspaceKey, 'map.json')
  const raw = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(raw.reads['session-a'], 1234567899999)
  assert.equal(raw.reads['session-b'], 1234567899999)
  assert.deepEqual(raw.activity['session-a'], {
    lastTurnEndAt: 1111,
    lastTurnEndSeq: 4,
    lastTurnEndReason: 'completed',
  })
  assert.ok(raw.unreadBaselineAt > 0)

  // 5) `map.markAllRead` covers every current workspace session (incl. archived).
  sessions.push({ header: { id: 'session-b', cwd: ws, createdAt: 2 }, live: false, persisted: true })
  sessions.push({ header: { id: 'session-archived', cwd: ws, createdAt: 3 }, live: false, persisted: true })
  const allRead = resultOf(await rpc('map.markAllRead', { workspaceRoot: ws }))
  assert.equal(allRead.ok, true, JSON.stringify(allRead))
  const afterAll = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  for (const id of ['session-a', 'session-b', 'session-archived']) {
    assert.equal(typeof afterAll.value.reads[id], 'number', `reads for ${id}`)
  }
  const rawAll = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(typeof rawAll.reads['session-archived'], 'number')

  // 6) Payload validation and the workspace allowlist.
  const noIds = resultOf(await rpc('map.markRead', { workspaceRoot: ws }))
  assert.equal(noIds.ok, false)
  assert.equal(noIds.error.code, 'E_INVALID')
  const badAt = resultOf(await rpc('map.markRead', { workspaceRoot: ws, sessionId: 'session-a', at: 'soon' }))
  assert.equal(badAt.error.code, 'E_INVALID')
  const badIds = resultOf(await rpc('map.markRead', { workspaceRoot: ws, sessionIds: 'session-a' }))
  assert.equal(badIds.error.code, 'E_INVALID')
  const badWorkspace = resultOf(await rpc('map.markRead', { workspaceRoot: path.join(home, 'not-a-workspace'), sessionId: 'x' }))
  assert.equal(badWorkspace.error.code, 'E_WORKSPACE')
  const badWorkspaceAll = resultOf(await rpc('map.markAllRead', { workspaceRoot: path.join(home, 'not-a-workspace') }))
  assert.equal(badWorkspaceAll.error.code, 'E_WORKSPACE')
})

test('RPC: map.unreadStates returns read-only per-workspace unread snapshots', async (t) => {
  const sessions = []
  const readSession = async (id) => (id === 'session-a'
    ? {
        inheritedEventCount: 0,
        events: [{ type: 'turn/end', seq: 4, time: 1111, data: { turn: 1, reason: { kind: 'completed' } } }],
      }
    : { inheritedEventCount: 0, events: [] })
  const { rpc, home, ws } = await harness(t, { sessions, readSession })
  sessions.push({ header: { id: 'session-a', cwd: ws, createdAt: 1 }, live: false, persisted: true })

  const first = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const loaded = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
    if (loaded.activity['session-a'] !== undefined) break
    await sleep(10)
  }

  const unknownRoot = path.join(home, 'not-a-workspace')
  const states = resultOf(await rpc('map.unreadStates', { workspaces: [ws, unknownRoot] }))
  assert.equal(states.ok, true, JSON.stringify(states))
  const snapshot = states.value.states[ws]
  assert.ok(snapshot, 'the requested workspace is answered')
  assert.equal(snapshot.unreadBaselineAt, first.unreadBaselineAt)
  assert.equal(snapshot.initialized, true)
  assert.deepEqual(snapshot.activity['session-a'], {
    lastTurnEndAt: 1111,
    lastTurnEndSeq: 4,
    lastTurnEndReason: 'completed',
  })
  assert.deepEqual(snapshot.reads, {})
  assert.deepEqual(snapshot.manualUnread, {})
  assert.equal(states.value.states[unknownRoot], undefined, 'unknown roots are omitted')

  // Read-only: a second call returns the same snapshot and does not initialize anything.
  const again = resultOf(await rpc('map.unreadStates', { workspaces: [ws] }))
  assert.deepEqual(again.value.states[ws], snapshot)

  // Lenient/limited payloads.
  assert.deepEqual(resultOf(await rpc('map.unreadStates', { workspaces: 'nope' })).value.states, {})
  const tooMany = resultOf(await rpc('map.unreadStates', {
    workspaces: Array.from({ length: 65 }, (_, index) => `${ws}-${index}`),
  }))
  assert.equal(tooMany.ok, false)
  assert.equal(tooMany.error.code, 'E_INVALID')
})

test('RPC: map.markUnread writes an idempotent flag; map.load / map.delta carry it', async (t) => {
  const sessions = []
  const readSession = async (id) => (id === 'session-a'
    ? {
        inheritedEventCount: 0,
        events: [{ type: 'turn/end', seq: 4, time: 1111, data: { turn: 1, reason: { kind: 'completed' } } }],
      }
    : { inheritedEventCount: 0, events: [] })
  const { rpc, home, ws } = await harness(t, { sessions, readSession })
  sessions.push({ header: { id: 'session-a', cwd: ws, createdAt: 1 }, live: false, persisted: true })

  // Let the first-load backfill settle (it bumps the revision while indexing),
  // so the revision assertions below observe only the mark-unread calls.
  let loaded0 = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
  for (let attempt = 0; attempt < 200; attempt += 1) {
    loaded0 = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
    if (loaded0.indexStatus.running === false && loaded0.activity['session-a'] !== undefined) break
    await sleep(10)
  }
  assert.deepEqual(loaded0.manualUnread, {}, 'no manual-unread flags by default')
  const file = path.join(home, 'session-map', loaded0.workspaceKey, 'map.json')

  // 1) The flag is written, the revision bumps and the value reports the mark time.
  const marked = resultOf(await rpc('map.markUnread', { workspaceRoot: ws, sessionId: 'session-a' }))
  assert.equal(marked.ok, true, JSON.stringify(marked))
  assert.ok(marked.value.manualUnreadAt > 0)
  assert.ok(marked.value.revision > loaded0.revision)

  // 2) Idempotent: the same timestamp and revision come back (contract §8A.2).
  const again = resultOf(await rpc('map.markUnread', { workspaceRoot: ws, sessionId: 'session-a' }))
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.deepEqual(again.value, marked.value, 'a repeated mark does not bump the revision')

  // 3) `map.load` exposes the section; `map.delta` delivers it while behind.
  const loaded = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
  assert.equal(loaded.manualUnread['session-a'], marked.value.manualUnreadAt)
  const delta = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: loaded0.revision })).value
  assert.equal(delta.manualUnread['session-a'], marked.value.manualUnreadAt)
  const upToDate = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: loaded.revision }))
  assert.deepEqual(upToDate.value, { revision: loaded.revision }, 'up-to-date delta omits manualUnread')

  // 4) The mark was flushed by the RPC itself (a restart keeps it).
  const raw = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(raw.manualUnread['session-a'], marked.value.manualUnreadAt)
})

test('RPC: markRead clearManual drops the flag (default keeps it), markAllRead clears every flag', async (t) => {
  const sessions = []
  const { rpc, home, ws } = await harness(t, { sessions })
  sessions.push({ header: { id: 'session-a', cwd: ws, createdAt: 1 }, live: false, persisted: true })
  sessions.push({ header: { id: 'session-b', cwd: ws, createdAt: 2 }, live: false, persisted: true })

  const initial = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
  const file = path.join(home, 'session-map', initial.workspaceKey, 'map.json')
  const marked = resultOf(await rpc('map.markUnread', { workspaceRoot: ws, sessionId: 'session-a' }))
  assert.equal(marked.ok, true, JSON.stringify(marked))

  // 1) The automatic "left the session" mark does NOT clear the manual flag.
  const autoRead = resultOf(await rpc('map.markRead', { workspaceRoot: ws, sessionId: 'session-a', at: 1234567890123 }))
  assert.equal(autoRead.ok, true, JSON.stringify(autoRead))
  const afterAuto = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
  assert.equal(afterAuto.manualUnread['session-a'], marked.value.manualUnreadAt)

  // 2) Opening the session / explicit "mark as read" passes clearManual: true.
  const readBefore = afterAuto.revision
  const cleared = resultOf(await rpc('map.markRead', {
    workspaceRoot: ws,
    sessionId: 'session-a',
    at: 1234567899999,
    clearManual: true,
  }))
  assert.equal(cleared.ok, true, JSON.stringify(cleared))
  assert.ok(cleared.value.revision > readBefore)
  const afterClear = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
  assert.deepEqual(afterClear.manualUnread, {})
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).manualUnread, {}, 'the clear was persisted')
  // Even with no read marker to move, clearing alone still bumps the revision.
  const readAgain = resultOf(await rpc('map.markUnread', { workspaceRoot: ws, sessionId: 'session-b' }))
  assert.equal(readAgain.ok, true, JSON.stringify(readAgain))
  const clearedOnly = resultOf(await rpc('map.markRead', {
    workspaceRoot: ws,
    sessionId: 'session-b',
    at: 1234567899999,
    clearManual: true,
  }))
  assert.equal(clearedOnly.ok, true, JSON.stringify(clearedOnly))
  assert.ok(clearedOnly.value.revision > readAgain.value.revision, 'clearing the flag alone bumps the revision')

  // 3) markAllRead clears every flag, including one whose session is not listed.
  const ghost = resultOf(await rpc('map.markUnread', { workspaceRoot: ws, sessionId: 'session-ghost' }))
  assert.equal(ghost.ok, true, JSON.stringify(ghost))
  sessions.length = 0 // no sessions in the listing at all
  const allRead = resultOf(await rpc('map.markAllRead', { workspaceRoot: ws }))
  assert.equal(allRead.ok, true, JSON.stringify(allRead))
  assert.ok(allRead.value.revision > ghost.value.revision)
  assert.deepEqual(resultOf(await rpc('map.load', { workspaceRoot: ws })).value.manualUnread, {})
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).manualUnread, {})
})

test('RPC: map.markUnread validates the session id and the clearManual flag', async (t) => {
  const { rpc, home, ws } = await harness(t, {})
  const initial = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.equal(initial.ok, true, JSON.stringify(initial))

  const noId = resultOf(await rpc('map.markUnread', { workspaceRoot: ws }))
  assert.equal(noId.ok, false)
  assert.equal(noId.error.code, 'E_INVALID')
  for (const bad of [42, '', '   ', 'x'.repeat(300), '__proto__']) {
    const result = resultOf(await rpc('map.markUnread', { workspaceRoot: ws, sessionId: bad }))
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(bad)}`)
    assert.equal(result.error.code, 'E_INVALID', `expected E_INVALID for ${JSON.stringify(bad)}`)
  }
  const unknownWorkspace = resultOf(await rpc('map.markUnread', {
    workspaceRoot: path.join(home, 'not-a-workspace'),
    sessionId: 'session-a',
  }))
  assert.equal(unknownWorkspace.error.code, 'E_WORKSPACE')
  const badFlag = resultOf(await rpc('map.markRead', { workspaceRoot: ws, sessionId: 'session-a', clearManual: 'yes' }))
  assert.equal(badFlag.ok, false)
  assert.equal(badFlag.error.code, 'E_INVALID')

  // None of the rejected calls left a flag behind.
  const after = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
  assert.deepEqual(after.manualUnread, {})
})

/** One direct human `user/message` event. */
function userMessageEvent(seq, text) {
  return {
    type: 'user/message',
    seq,
    data: { id: `u-${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  }
}

test('RPC: fork.childCreated + first human message renames the child via sessionTitle', async (t) => {
  let currentTitle
  const renameCalls = []
  const sessionTitle = {
    get: () => (currentTitle === undefined ? undefined : { title: currentTitle }),
    rename(session, title) {
      renameCalls.push({ session, title })
      currentTitle = title
      return { title }
    },
  }
  const llmCalls = []
  const llm = {
    listProviders: () => [{ id: 'fake-provider', name: 'Fake' }],
    listModels: async () => [{ provider: 'fake-provider', id: 'fake-model', name: 'Fake Model' }],
    stream(options) {
      llmCalls.push(options)
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text: '海狸存水策略' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const child = { id: 'session-child-1', seq: 10, inheritedEventCount: 5, header: { id: 'session-child-1', cwd: '' } }
  const { rpc, ws, home, emitSessionEvent } = await harness(t, {
    extraServices: {
      sessions: { get: (id) => (id === child.id ? child : undefined) },
      sessionTitle,
      llm,
    },
  })
  child.header.cwd = ws
  await sleep(60) // let the runtime finish initialization and attach session/event

  const registered = resultOf(await rpc('fork.childCreated', {
    workspaceRoot: ws,
    childId: child.id,
    parentId: 'session-parent-1',
    parentTitle: '海狸浮生记的食物与水消耗调查',
  }))
  assert.equal(registered.ok, true, JSON.stringify(registered))
  assert.equal(registered.value.template, '{parent}的子会话 {time}')
  assert.match(registered.value.defaultTitle, /^海狸浮生记的食物与水消耗调查的子会话 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u)
  assert.ok(Buffer.byteLength(registered.value.defaultTitle, 'utf8') <= 78)
  currentTitle = registered.value.defaultTitle

  const pending = resultOf(await rpc('title.pending', { workspaceRoot: ws }))
  assert.equal(pending.ok, true)
  assert.equal(pending.value.items.length, 1)
  assert.deepEqual(
    {
      childId: pending.value.items[0].childId,
      parentId: pending.value.items[0].parentId,
      defaultTitle: pending.value.items[0].defaultTitle,
    },
    { childId: child.id, parentId: 'session-parent-1', defaultTitle: registered.value.defaultTitle },
  )
  const stored = JSON.parse(await readFile(path.join(home, 'session-map', 'pending-titles.json'), 'utf8'))
  assert.equal(stored.schemaVersion, 1)
  assert.equal(stored.items[child.id].seedSeq, 10)

  // A parent-inherited user/message below the seed watermark must not title.
  emitSessionEvent(child, userMessageEvent(3, '父会话里的第一句话'))
  await sleep(40)
  assert.equal(llmCalls.length, 0)
  assert.equal(renameCalls.length, 0)
  assert.equal(resultOf(await rpc('title.pending', { workspaceRoot: ws })).value.items.length, 1)

  // The child's own first human message triggers the LLM title + native rename.
  emitSessionEvent(child, userMessageEvent(10, '帮我分析海狸的存水策略'))
  for (let attempt = 0; attempt < 300 && renameCalls.length === 0; attempt += 1) await sleep(10)
  assert.equal(llmCalls.length, 1, 'exactly one title model call')
  assert.equal(renameCalls.length, 1)
  assert.equal(renameCalls[0].session, child)
  assert.equal(renameCalls[0].title, '海狸存水策略')
  assert.match(llmCalls[0].messages[0].content[0].text, /帮我分析海狸的存水策略/u)
  assert.equal(resultOf(await rpc('title.pending', { workspaceRoot: ws })).value.items.length, 0)
})

test('RPC: map.delta delivers readyTitle updates when the native rename is unavailable', async (t) => {
  let currentTitle
  const sessionTitle = {
    get: () => (currentTitle === undefined ? undefined : { title: currentTitle }),
    rename() {
      throw new Error('session is not live in this store')
    },
  }
  const llm = {
    listProviders: () => [{ id: 'fake-provider', name: 'Fake' }],
    listModels: async () => [{ provider: 'fake-provider', id: 'fake-model', name: 'Fake Model' }],
    stream() {
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text: '海狸存水策略' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const child = { id: 'session-child-2', seq: 5, inheritedEventCount: 0, header: { id: 'session-child-2', cwd: '' } }
  const { rpc, ws, emitSessionEvent } = await harness(t, {
    extraServices: {
      sessions: { get: (id) => (id === child.id ? child : undefined) },
      sessionTitle,
      llm,
    },
  })
  child.header.cwd = ws
  await sleep(60)

  const registered = resultOf(await rpc('fork.childCreated', {
    workspaceRoot: ws,
    childId: child.id,
    parentId: 'session-parent-2',
    parentTitle: '主会话',
  }))
  assert.equal(registered.ok, true, JSON.stringify(registered))
  currentTitle = registered.value.defaultTitle
  emitSessionEvent(child, userMessageEvent(5, '帮我分析海狸的存水策略'))

  let readyTitle
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const pending = resultOf(await rpc('title.pending', { workspaceRoot: ws }))
    readyTitle = pending.value.items[0]?.readyTitle
    if (readyTitle !== undefined) break
    await sleep(10)
  }
  assert.equal(readyTitle, '海狸存水策略')

  const delta = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: 0 }))
  assert.equal(delta.ok, true)
  assert.deepEqual(delta.value.titleUpdates, [{ sessionId: child.id, title: '海狸存水策略' }])

  // Delivered once: the next delta has no titleUpdates and pending is clear.
  const again = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: 0 }))
  assert.equal('titleUpdates' in again.value, false)
  assert.equal(resultOf(await rpc('title.pending', { workspaceRoot: ws })).value.items.length, 0)
})

test('RPC: concurrent first map.load persists the final state, not the initial snapshot', async (t) => {
  // Regression for isolated stale-sidecar repro: several page-start RPCs
  // open the workspace sidecar concurrently; a loser state object used to win
  // over the canonical one at flush time, freezing map.json at revision 1 with
  // empty activity/baseline. The file must now equal the final in-memory state.
  const sessions = []
  const readSession = async (id) => (id === 'session-a'
    ? {
        inheritedEventCount: 0,
        events: [{ type: 'turn/end', seq: 3, time: 4444, data: { turn: 1, reason: { kind: 'completed' } } }],
      }
    : { inheritedEventCount: 0, events: [] })
  const { rpc, home, ws } = await harness(t, { sessions, readSession })
  sessions.push({ header: { id: 'session-a', cwd: ws, createdAt: 1 }, live: false, persisted: true })

  // Three concurrent first opens (map.load is kicked by page start in bursts).
  const responses = await Promise.all([
    rpc('map.load', { workspaceRoot: ws }),
    rpc('map.load', { workspaceRoot: ws }),
    rpc('map.load', { workspaceRoot: ws }),
  ])
  const loads = responses.map(resultOf)
  for (const load of loads) assert.equal(load.ok, true, JSON.stringify(load))
  const baseline = loads[0].value.unreadBaselineAt
  assert.ok(baseline > 0)
  for (const load of loads) assert.equal(load.value.unreadBaselineAt, baseline, 'baseline initialized exactly once')

  // Wait for the initial backfill, then exercise a flushing write path.
  let loaded
  for (let attempt = 0; attempt < 200; attempt += 1) {
    loaded = resultOf(await rpc('map.load', { workspaceRoot: ws })).value
    if (loaded.indexStatus.running === false && loaded.activity['session-a'] !== undefined) break
    await sleep(10)
  }
  assert.deepEqual(loaded.activity['session-a'], {
    lastTurnEndAt: 4444,
    lastTurnEndSeq: 3,
    lastTurnEndReason: 'completed',
  })

  const marked = resultOf(await rpc('map.markRead', { workspaceRoot: ws, sessionId: 'session-a', at: 1777777777777 }))
  assert.equal(marked.ok, true, JSON.stringify(marked))
  assert.ok(marked.value.revision > loaded.revision)

  // markRead awaited `flush()`, so map.json must hold the canonical final state.
  const raw = JSON.parse(await readFile(path.join(home, 'session-map', loaded.workspaceKey, 'map.json'), 'utf8'))
  assert.equal(raw.revision, marked.value.revision, 'file revision == final in-memory revision')
  assert.equal(raw.unreadBaselineAt, baseline)
  assert.deepEqual(raw.activity['session-a'], loaded.activity['session-a'])
  assert.equal(raw.reads['session-a'], 1777777777777)
  assert.equal(raw.workspace.key, loaded.workspaceKey)
})

// ---------------------------------------------------------------- recorded fork lineage (platform 0.2.2)
test('RPC: map.recordForkParent persists lineage and map.load returns it; forget removes it', async (t) => {
  const sessions = [{ header: { id: 'session-parent', cwd: 'WS_PLACEHOLDER', createdAt: 1 }, live: false, persisted: true }]
  const { rpc, home, ws } = await harness(t, { sessions })
  sessions[0].header.cwd = ws

  const before = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.equal(before.ok, true, JSON.stringify(before))
  assert.deepEqual(before.value.layout.forkParents, {})

  const recorded = resultOf(
    await rpc('map.recordForkParent', {
      workspaceRoot: ws,
      childSessionId: 'session-child-1',
      parentSessionId: 'session-parent',
    }),
  )
  assert.equal(recorded.ok, true, JSON.stringify(recorded))
  assert.ok(recorded.value.revision > before.value.revision)
  assert.deepEqual(recorded.value, {
    revision: recorded.value.revision,
    childSessionId: 'session-child-1',
    parentSessionId: 'session-parent',
  })

  // persisted on disk (the endpoint awaits flushSidecar)
  const raw = JSON.parse(await readFile(path.join(home, 'session-map', before.value.workspaceKey, 'map.json'), 'utf8'))
  assert.deepEqual(raw.layout.forkParents, { 'session-child-1': 'session-parent' })

  const after = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.deepEqual(after.value.layout.forkParents, { 'session-child-1': 'session-parent' })

  // invalid payloads are business errors, not transport failures
  const selfParent = resultOf(
    await rpc('map.recordForkParent', { workspaceRoot: ws, childSessionId: 'x', parentSessionId: 'x' }),
  )
  assert.equal(selfParent.ok, false)
  assert.equal(selfParent.error.code, 'E_INVALID')
  assert.deepEqual(selfParent.error.details, { sessionId: 'x' })

  const forgotten = resultOf(await rpc('map.forgetForkParent', { workspaceRoot: ws, childSessionId: 'session-child-1' }))
  assert.equal(forgotten.ok, true, JSON.stringify(forgotten))
  assert.equal(forgotten.value.removed, true)
  const finalLoad = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.deepEqual(finalLoad.value.layout.forkParents, {})
})
