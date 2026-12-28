/**
 * Unit tests for the Client half of dsh-session-map.
 *
 * `client.js` is a browser ModuleLoader script: we execute its top-level code in
 * this realm with stubbed `window` / `localStorage` / `document` / React, capture
 * the ModuleLoader config, call the factory to obtain the plugin object, and
 * exercise the exported pure model helpers on `window.__dsm_model`.
 *
 * Run with: node --test test/
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = path.join(HERE, '..', 'client.js')
const CLIENT_CODE = fs.readFileSync(CLIENT_PATH, 'utf8')

function makeLocalStorage() {
  const map = new Map()
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null
    },
    setItem(key, value) {
      map.set(key, String(value))
    },
    removeItem(key) {
      map.delete(key)
    },
    clear() {
      map.clear()
    },
    get length() {
      return map.size
    },
  }
}

function makeDocumentStub() {
  /** Recorded document listeners (acceptance: the capture-phase contextmenu hook). */
  const listeners = []
  const element = () => ({
    style: {},
    dataset: {},
    className: '',
    textContent: '',
    children: [],
    setAttribute() {},
    removeAttribute() {},
    appendChild(child) {
      this.children.push(child)
      return child
    },
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800 }),
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
  })
  return {
    createElement: element,
    head: { appendChild() {} },
    body: { appendChild() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    listeners,
    addEventListener(type, handler, options) {
      if (listeners.some((entry) => entry.type === type && entry.handler === handler)) return
      listeners.push({ type, handler, capture: options === true || options?.capture === true })
    },
    removeEventListener(type, handler) {
      const index = listeners.findIndex((entry) => entry.type === type && entry.handler === handler)
      if (index >= 0) listeners.splice(index, 1)
    },
    visibilityState: 'visible',
  }
}

function makeReactStub() {
  const noop = () => {}
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'Fragment',
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, noop],
    useEffect: noop,
    useLayoutEffect: noop,
    useRef: (initial) => ({ current: initial }),
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    useReducer: (reducer, initial) => [initial, noop],
    useId: () => 'dsm-test-id',
  }
  return react
}

/**
 * Execute client.js in this realm with browser globals stubbed and return the
 * plugin object + pure model helpers. Same realm as the tests, so `Set`/`Map`
 * identity and deep equality behave normally.
 */
function loadClient() {
  let captured
  const windowStub = {
    __ModuleLoader__: {
      load(config) {
        captured = config
      },
    },
    addEventListener() {},
    removeEventListener() {},
    devicePixelRatio: 1,
    innerWidth: 1400,
    innerHeight: 900,
  }
  const localStorage = makeLocalStorage()
  const documentStub = makeDocumentStub()
  const navigatorStub = { clipboard: { writeText: async () => {} } }
  const requestAnimationFrame = (callback) => setTimeout(callback, 0)
  const cancelAnimationFrame = (handle) => clearTimeout(handle)

  // eslint-disable-next-line no-new-func
  const run = new Function(
    'window',
    'localStorage',
    'document',
    'navigator',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    `${CLIENT_CODE}\n//# sourceURL=dsh-session-mapper/client.js`,
  )
  run(windowStub, localStorage, documentStub, navigatorStub, requestAnimationFrame, cancelAnimationFrame)

  assert.ok(captured, 'client.js must call window.__ModuleLoader__.load()')
  assert.equal(captured.id, 'dsh-session-mapper', 'module id must equal the package name')

  const react = makeReactStub()
  const plugin = captured.factory((specifier) => {
    if (specifier === 'react') return react
    throw new Error(`unexpected require("${specifier}")`)
  })
  assert.ok(windowStub.__dsm_model, 'factory must expose window.__dsm_model')
  return { plugin, model: windowStub.__dsm_model, window: windowStub, storage: localStorage, document: documentStub }
}

const { plugin, model } = loadClient()

// ---------------------------------------------------------------- fixtures
function sessionRow(id, overrides = {}) {
  return {
    id,
    displayTitle: overrides.displayTitle ?? id,
    title: overrides.title,
    running: false,
    blank: false,
    retainedBy: {},
    updatedAt: overrides.updatedAt ?? 1000,
    ...overrides,
    id,
  }
}

const ROOT = 'D:\\ws\\demo'

function baseGraphInput(overrides = {}) {
  const sessions = [
    sessionRow('session-parent', { displayTitle: 'Parent', updatedAt: 100 }),
    sessionRow('session-child-a', { displayTitle: 'Child A', parentId: 'session-parent', updatedAt: 200 }),
    sessionRow('session-child-b', { displayTitle: 'Child B', parentId: 'session-parent', updatedAt: 300 }),
    sessionRow('session-top', { displayTitle: 'Top', updatedAt: 400 }),
  ]
  return {
    sessions,
    workspace: { workspaceId: 'w1', path: ROOT, title: 'demo', sessionIds: sessions.map((row) => row.id) },
    archivedSessionIds: [],
    knowledge: [],
    references: [],
    options: { showSubagents: false, showArchived: true },
    ...overrides,
  }
}

function edgeByKind(graph, kind, from, to) {
  return graph.edges.find((edge) => edge.kind === kind && edge.from === from && edge.to === to)
}

// ---------------------------------------------------------------- module shape
test('module contract: id, inject services, apply and pure model exports', () => {
  assert.equal(capturedId(plugin), undefined) // no stray id on exports
  // Cordis 0.3 has no optional inject flag: the list is exactly the required set.
  // `uiSession.sessionStatus` is resolved through `ctx.get()` instead (see
  // docs/upgrade-guide/v0.2.2-rc.2/session-status-package).
  assert.deepEqual(plugin.inject, [
    'slots',
    'sessions',
    'workspaces',
    'layout',
    'locale',
    'connection',
    'uiWorkspace',
    'uiSession',
    'sidebarRight',
  ])
  assert.equal(typeof plugin.apply, 'function')
  for (const name of [
    'buildGraph',
    'filterGraph',
    'tidyLayout',
    'computeLayout',
    'sessionMention',
    'knowledgeMention',
    'parseMentions',
    'toBase64Url',
    'fromBase64Url',
    'computeSidebarTreeLayers',
  ]) {
    assert.equal(typeof model[name], 'function', `__dsm_model.${name}`)
  }
})

function capturedId(plugin) {
  return plugin.id
}

// ---------------------------------------------------------------- graph model
test('buildGraph: fork edges use parentId and order deterministically', () => {
  const graph = model.buildGraph(baseGraphInput())
  const keys = graph.nodes.map((node) => node.key)
  assert.deepEqual(keys, [
    'root',
    'session:session-parent',
    'session:session-child-a',
    'session:session-child-b',
    'session:session-top',
  ])
  assert.deepEqual(
    graph.edges.map((edge) => `${edge.kind}:${edge.from}->${edge.to}`),
    [
      'fork:session:session-parent->session:session-child-a',
      'fork:session:session-parent->session:session-child-b',
      'root:root->session:session-parent',
      'root:root->session:session-top',
    ],
  )
  assert.equal(edgeByKind(graph, 'fork', 'session:session-parent', 'session:session-child-a') !== undefined, true)
  assert.equal(graph.parentOf.get('session:session-child-a'), 'session:session-parent')
  assert.deepEqual(graph.roots, ['root'])
  assert.equal(graph.nodes[0].kind, 'root')
  assert.ok(graph.nodes[0].title)
})
test('buildGraph: parent outside the visible set degrades to a root edge', () => {
  const graph = model.buildGraph(
    baseGraphInput({
      sessions: [
        sessionRow('session-child', { displayTitle: 'Child', parentId: 'session-hidden-parent', updatedAt: 10 }),
        sessionRow('session-hidden-parent', { displayTitle: 'Hidden', cwd: 'D:\\other\\ws', updatedAt: 20 }),
      ],
      workspace: { workspaceId: 'w1', path: ROOT, sessionIds: ['session-child'] },
    }),
  )
  const keys = graph.nodes.map((node) => node.key)
  assert.deepEqual(keys, ['root', 'session:session-child'])
  assert.ok(edgeByKind(graph, 'root', 'root', 'session:session-child'))
  assert.equal(graph.edges.filter((edge) => edge.kind === 'fork').length, 0)
})
test('buildGraph: subagent sessions hidden by default, shown on demand', () => {
  const input = baseGraphInput({
    sessions: [
      sessionRow('session-parent', { displayTitle: 'Parent', updatedAt: 1 }),
      sessionRow('session-sub', {
        displayTitle: 'Subagent',
        parentId: 'session-parent',
        origin: 'subagent',
        updatedAt: 2,
      }),
    ],
    workspace: { workspaceId: 'w1', path: ROOT, sessionIds: ['session-parent', 'session-sub'] },
  })
  const hidden = model.buildGraph(input)
  assert.deepEqual(hidden.nodes.map((node) => node.id), ['root', 'session-parent'])
  assert.equal(hidden.edges.filter((edge) => edge.kind === 'fork').length, 0)

  const shown = model.buildGraph({ ...input, options: { showSubagents: true, showArchived: true } })
  assert.deepEqual(shown.nodes.map((node) => node.id), ['root', 'session-parent', 'session-sub'])
  assert.ok(edgeByKind(shown, 'fork', 'session:session-parent', 'session:session-sub'))
})
test('buildGraph: archived sessions shown (dimmed) or hidden by option', () => {
  const input = baseGraphInput({
    sessions: [
      sessionRow('session-parent', { displayTitle: 'Parent', updatedAt: 1 }),
      sessionRow('session-old', { displayTitle: 'Old', parentId: 'session-parent', updatedAt: 2 }),
    ],
    workspace: { workspaceId: 'w1', path: ROOT, sessionIds: ['session-parent', 'session-old'] },
    archivedSessionIds: ['session-old'],
  })
  const shown = model.buildGraph(input)
  const archivedNode = shown.byKey.get('session:session-old')
  assert.equal(archivedNode.archived, true)
  assert.ok(edgeByKind(shown, 'fork', 'session:session-parent', 'session:session-old'))

  const hidden = model.buildGraph({ ...input, options: { showArchived: false } })
  assert.deepEqual(hidden.nodes.map((node) => node.id), ['root', 'session-parent'])
})
test('buildGraph: knowledge edges from frontmatter source, orphan source -> root', () => {
  const graph = model.buildGraph(
    baseGraphInput({
      knowledge: [
        {
          id: 'kn_1',
          title: 'A',
          path: 'session-map-knowledge/a.md',
          createdAt: 10,
          updatedAt: 10,
          source: { kind: 'session', id: 'session-parent' },
        },
        {
          id: 'kn_2',
          title: 'B',
          path: 'session-map-knowledge/b.md',
          createdAt: 20,
          updatedAt: 20,
          source: { kind: 'knowledge', id: 'kn_1' },
        },
        {
          id: 'kn_3',
          title: 'C',
          path: 'session-map-knowledge/c.md',
          createdAt: 30,
          updatedAt: 30,
          source: { kind: 'session', id: 'session-not-visible' },
        },
      ],
    }),
  )
  assert.ok(edgeByKind(graph, 'knowledge', 'session:session-parent', 'knowledge:kn_1'))
  assert.ok(edgeByKind(graph, 'knowledge', 'knowledge:kn_1', 'knowledge:kn_2'))
  assert.ok(edgeByKind(graph, 'root', 'root', 'knowledge:kn_3'))
  assert.equal(graph.nodes.filter((node) => node.kind === 'knowledge').length, 3)
})

test('buildGraph: knowledge with null source stays a node and hangs off the root', () => {
  const graph = model.buildGraph(
    baseGraphInput({
      knowledge: [
        { id: 'kn_external', title: '外部放入的 md', path: 'session-map-knowledge/external.md', tags: [], source: null, createdAt: 1, updatedAt: 1 },
        { id: 'kn_missing_source', title: '没有 source 字段', path: 'session-map-knowledge/no-source.md', createdAt: 2, updatedAt: 2 },
      ],
    }),
  )
  assert.equal(graph.byKey.has('knowledge:kn_external'), true)
  assert.equal(graph.byKey.has('knowledge:kn_missing_source'), true)
  assert.ok(edgeByKind(graph, 'root', 'root', 'knowledge:kn_external'))
  assert.ok(edgeByKind(graph, 'root', 'root', 'knowledge:kn_missing_source'))
  assert.equal(graph.edges.filter((edge) => edge.kind === 'knowledge').length, 0)
})

test('buildGraph: reference edges are deduped, skip self and invisible targets', () => {
  const graph = model.buildGraph(
    baseGraphInput({
      knowledge: [{ id: 'kn_1', title: 'A', path: 'session-map-knowledge/a.md', createdAt: 1, updatedAt: 1, source: { kind: 'session', id: 'session-parent' } }],
      references: [
        { fromSessionId: 'session-parent', toKind: 'knowledge', toId: 'kn_1', firstSeenAt: 5 },
        { fromSessionId: 'session-parent', toKind: 'knowledge', toId: 'kn_1', firstSeenAt: 9 },
        { fromSessionId: 'session-parent', toKind: 'session', toId: 'session-parent', firstSeenAt: 1 },
        { fromSessionId: 'session-parent', toKind: 'session', toId: 'session-missing', firstSeenAt: 2 },
        { fromSessionId: 'session-child-a', toKind: 'session', toId: 'session-top', firstSeenAt: 3 },
      ],
    }),
  )
  const refs = graph.edges.filter((edge) => edge.kind === 'reference')
  assert.equal(refs.length, 2)
  assert.ok(edgeByKind(graph, 'reference', 'session:session-parent', 'knowledge:kn_1'))
  assert.ok(edgeByKind(graph, 'reference', 'session:session-child-a', 'session:session-top'))
})

// ---------------------------------------------------------------- layout
test('tidyLayout: deterministic, root left, parents centered, leaves stacked', () => {
  const graph = model.buildGraph(baseGraphInput())
  const first = model.tidyLayout(graph, {})
  const second = model.tidyLayout(model.buildGraph(baseGraphInput()), {})
  assert.equal(JSON.stringify(first), JSON.stringify(second), 'layout must be deterministic')

  const root = first.root
  const parent = first['session:session-parent']
  const childA = first['session:session-child-a']
  const childB = first['session:session-child-b']
  const top = first['session:session-top']
  const gap = model.constants.GAP_X
  assert.equal(root.x, 0, 'workspace root is the leftmost column')
  assert.equal(parent.x, gap)
  assert.equal(childA.x, gap * 2)
  assert.equal(childB.x, gap * 2)
  assert.equal(top.x, gap, 'second top-level node stays in the first column')
  assert.equal(parent.y, (childA.y + childB.y) / 2, 'parent y is the midpoint of its children')
  assert.deepEqual([childA.y, childB.y], [0, model.constants.GAP_Y], 'leaf order follows the child order')
  assert.equal(root.y, (parent.y + top.y) / 2, 'root is centered on its top-level children')
})
test('tidyLayout/computeLayout: collapsed nodes keep their slot but hide the subtree', () => {
  const graph = model.buildGraph(baseGraphInput())
  const collapsed = new Set(['session:session-parent'])
  const layout = model.computeLayout(graph, { collapsed })
  assert.ok(layout.positions['session:session-parent'])
  assert.equal(layout.positions['session:session-child-a'], undefined)
  assert.equal(layout.positions['session:session-child-b'], undefined)
  assert.ok(layout.hidden.has('session:session-child-a'))
  // the other root still gets a slot
  assert.ok(layout.positions['session:session-top'])
})

test('computeLayout: manual positions win and new children are placed incrementally', () => {
  const graph = model.buildGraph(baseGraphInput())
  const saved = { 'session:session-parent': { x: 100, y: 300 } }
  const layout = model.computeLayout(graph, { saved })
  assert.deepEqual({ x: layout.positions['session:session-parent'].x, y: layout.positions['session:session-parent'].y }, { x: 100, y: 300 })
  const childA = layout.positions['session:session-child-a']
  assert.equal(childA.x, 100 + model.constants.GAP_X, 'new child sits right of the manual parent')
  assert.equal(childA.y, 300, 'first child aligns with the parent y')
  const childB = layout.positions['session:session-child-b']
  assert.equal(childB.y, 300 + model.constants.GAP_Y, 'second child stacks below')
  assert.ok(layout.manualKeys.has('session:session-parent'))
  // deterministic
  const again = model.computeLayout(model.buildGraph(baseGraphInput()), { saved })
  assert.equal(JSON.stringify(again.positions), JSON.stringify(layout.positions))
})

test('computeLayout: incremental placement pushes down on collision', () => {
  const graph = model.buildGraph(baseGraphInput())
  // a manual node occupies the spot the first child would take
  const saved = {
    'session:session-parent': { x: 0, y: 0 },
    'session:session-child-b': { x: 300, y: 0 },
  }
  const layout = model.computeLayout(graph, { saved })
  const childA = layout.positions['session:session-child-a']
  assert.equal(childA.x, 300)
  assert.ok(childA.y !== 0, 'colliding incremental child is pushed down')
  assert.equal(layout.positions['session:session-child-b'].y, 0)
})

test('fitViewport: fits bounds into the viewport with padding', () => {
  const bounds = { x: 0, y: 0, width: 1000, height: 500, empty: false }
  const view = model.fitViewport(bounds, 800, 600, 50)
  assert.ok(view.zoom > 0)
  // world (0,0) maps into the viewport and the whole bounds fit
  const left = bounds.x * view.zoom + view.x
  const right = (bounds.x + bounds.width) * view.zoom + view.x
  const top = bounds.y * view.zoom + view.y
  const bottom = (bounds.y + bounds.height) * view.zoom + view.y
  assert.ok(left >= 49 && right <= 751)
  assert.ok(top >= 49 && bottom <= 551)
})

// ---------------------------------------------------------------- mentions
test('mention codec: knowledge @path quoting and canonical native session wire format', () => {
  assert.equal(model.knowledgeMention('session-map-knowledge/a.md'), '@session-map-knowledge/a.md')
  assert.equal(model.knowledgeMention('session-map-knowledge/a b.md'), '@"session-map-knowledge/a b.md"')
  assert.equal(model.knowledgeMention('session-map-knowledge/quote".md'), '@"session-map-knowledge/quote.md"')

  const sessionId = 'session-1a2b3c-中文'
  const mention = model.sessionMention('海狸 浮生记', sessionId)
  assert.match(mention, /^@\[海狸 浮生记\]\(dsh-session:[A-Za-z0-9_-]+\)$/)
  const uri = mention.slice(mention.indexOf('dsh-session:') + 'dsh-session:'.length, mention.length - 1)

  // Native wire format: base64url(JSON.stringify(sessionId))  -- the JSON quotes are
  // part of the encoding (review P1-1 / dsh-session-reference uri.js).
  assert.equal(uri, Buffer.from(JSON.stringify(sessionId), 'utf8').toString('base64url'))
  assert.equal(JSON.parse(Buffer.from(uri, 'base64url').toString('utf8')), sessionId)
  assert.equal(model.encodeSessionReferenceUri(sessionId), uri)
  assert.equal(model.decodeSessionReferenceUri(uri), sessionId)
  // encode(decode(uri)) is stable (native round-trip requirement)
  assert.equal(model.encodeSessionReferenceUri(model.decodeSessionReferenceUri(uri)), uri)
  // the previous (incorrect) "raw id" encoding must NOT decode as canonical
  assert.equal(model.decodeSessionReferenceUri(Buffer.from(sessionId, 'utf8').toString('base64url')), undefined)

  const parsed = model.parseMentions(mention)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].kind, 'session')
  assert.equal(parsed[0].id, sessionId)
  assert.equal(parsed[0].label, '海狸 浮生记')

  // brackets/newlines are stripped from labels so the wire format stays parseable
  const sanitized = model.sessionMention('a]b\\nc', 'session-x')
  assert.equal(model.parseMentions(sanitized)[0].id, 'session-x')
  assert.equal(model.toBase64Url('abc'), 'YWJj')
  assert.equal(model.toBase64Url(JSON.stringify('abc')), 'ImFiYyI')
  assert.equal(model.fromBase64Url(model.toBase64Url(sessionId)), sessionId)
})

test('parseMentions: mixed knowledge and session mentions keep source order', () => {
  const canonicalParent = model.encodeSessionReferenceUri('session-1')
  const text = `参见 @"session-map-knowledge/a b.md" 与 @[Parent](dsh-session:${canonicalParent}) 以及 @session-map-knowledge/c.md`
  const parsed = model.parseMentions(text)
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0].kind, 'knowledge')
  assert.equal(parsed[0].path, 'session-map-knowledge/a b.md')
  assert.equal(parsed[1].kind, 'session')
  assert.equal(parsed[1].id, 'session-1')
  assert.equal(parsed[2].kind, 'knowledge')
  assert.equal(parsed[2].path, 'session-map-knowledge/c.md')
  // legacy mentions copied before the encoder fix still parse (best-effort)
  const legacyToken = Buffer.from('session-1', 'utf8').toString('base64url')
  assert.equal(model.parseMentions(`@[Old](dsh-session:${legacyToken})`)[0].id, 'session-1')
})

test('relativeKnowledgePath strips the workspace root and normalizes separators', () => {
  assert.equal(model.relativeKnowledgePath('D:\\ws\\demo', { path: 'D:\\ws\\demo\\session-map-knowledge\\a.md' }), 'session-map-knowledge/a.md')
  assert.equal(model.relativeKnowledgePath('D:/ws/demo', { path: 'session-map-knowledge/a.md' }), 'session-map-knowledge/a.md')
})

// ---------------------------------------------------------------- filtering
test('filterGraph: title/tag/path query, status filters, edges stay consistent', () => {
  const graph = model.buildGraph(
    baseGraphInput({
      sessions: [
        sessionRow('session-parent', { displayTitle: '海狸食物调查', running: true, updatedAt: 1 }),
        sessionRow('session-child', { displayTitle: '干旱规划', parentId: 'session-parent', updatedAt: 2 }),
        sessionRow('session-old', { displayTitle: '旧会话', parentId: 'session-parent', updatedAt: 3 }),
      ],
      workspace: { workspaceId: 'w1', path: ROOT, sessionIds: ['session-parent', 'session-child', 'session-old'] },
      archivedSessionIds: ['session-old'],
      knowledge: [
        {
          id: 'kn_1',
          title: '水资源清查',
          path: 'session-map-knowledge/water.md',
          tags: ['生存'],
          createdAt: 4,
          updatedAt: 4,
          source: { kind: 'session', id: 'session-parent' },
        },
      ],
    }),
  )

  const all = model.filterGraph(graph, { query: '', filter: 'all', knowledgeHits: new Set() })
  assert.equal(all.nodes.length, 5, 'root + 3 sessions + 1 knowledge')

  const byTitle = model.filterGraph(graph, { query: '干旱', filter: 'all', knowledgeHits: new Set() })
  assert.deepEqual(byTitle.nodes.map((node) => node.id), ['root', 'session-child'])

  const byTag = model.filterGraph(graph, { query: '生存', filter: 'all', knowledgeHits: new Set() })
  assert.deepEqual(byTag.nodes.map((node) => node.id), ['root', 'kn_1'])

  const byBody = model.filterGraph(graph, { query: '某某正文', filter: 'all', knowledgeHits: new Set(['kn_1']) })
  assert.deepEqual(byBody.nodes.map((node) => node.id), ['root', 'kn_1'])

  const running = model.filterGraph(graph, { query: '', filter: 'running', knowledgeHits: new Set() })
  assert.deepEqual(running.nodes.map((node) => node.id), ['root', 'session-parent'])
  assert.equal(running.edges.length, 1)
  assert.equal(running.edges[0].kind, 'root')

  const archived = model.filterGraph(graph, { query: '', filter: 'archived', knowledgeHits: new Set() })
  assert.deepEqual(archived.nodes.map((node) => node.id), ['root', 'session-old'])

  const knowledge = model.filterGraph(graph, { query: '', filter: 'knowledge', knowledgeHits: new Set() })
  assert.deepEqual(knowledge.nodes.map((node) => node.id), ['root', 'kn_1'])
  assert.equal(knowledge.edges.length, 0, 'the knowledge edge from a filtered-out session is dropped')

  const sessionsOnly = model.filterGraph(graph, { query: '', filter: 'session', knowledgeHits: new Set() })
  assert.equal(sessionsOnly.nodes.length, 4)
  assert.equal(sessionsOnly.edges.filter((edge) => edge.kind === 'knowledge').length, 0)
})
test('buildGraph + filterGraph: sessions from another cwd are excluded', () => {
  const graph = model.buildGraph(
    baseGraphInput({
      sessions: [
        sessionRow('session-here', { displayTitle: 'Here', cwd: 'D:\\ws\\demo', updatedAt: 1 }),
        sessionRow('session-there', { displayTitle: 'There', cwd: 'D:\\ws\\other', updatedAt: 2 }),
      ],
      workspace: { workspaceId: 'w1', path: ROOT, sessionIds: [] },
    }),
  )
  assert.deepEqual(graph.nodes.map((node) => node.id), ['root', 'session-here'])
})

// ---- v0.7 workspace switcher: display workspace resolution -------------------
function displayWorkspaceFixture() {
  const sessions = {
    ids: ['session-a', 'session-b'],
    byId: {
      'session-a': { id: 'session-a', retainedBy: { mainView: 1 }, cwd: 'D:\\ws\\a' },
      'session-b': { id: 'session-b', cwd: 'D:\\ws\\b' },
    },
  }
  const workspaces = {
    items: [
      { workspaceId: 'w-a', path: 'D:\\ws\\a', title: 'A', sessionIds: ['session-a'] },
      { workspaceId: 'w-b', path: 'D:\\ws\\b', title: 'B', sessionIds: ['session-b'] },
    ],
  }
  return { sessions, workspaces }
}

test('resolveDisplayWorkspace: follows the current session workspace by default', () => {
  const { sessions, workspaces } = displayWorkspaceFixture()
  const display = model.resolveDisplayWorkspace(sessions, workspaces, {}, null)
  assert.equal(display.item.workspaceId, 'w-a', 'no pin -> the active workspace')
  assert.equal(display.currentId, 'session-a')
  assert.equal(display.activeItem.workspaceId, 'w-a')
  assert.equal(display.pinned, false)
  assert.equal(display.displayRoot, 'D:\\ws\\a')
})

test('resolveDisplayWorkspace: a pinned root wins and marks pinned even when it is not active', () => {
  const { sessions, workspaces } = displayWorkspaceFixture()
  const display = model.resolveDisplayWorkspace(sessions, workspaces, {}, 'D:\\ws\\b')
  assert.equal(display.item.workspaceId, 'w-b', 'pinned workspace is displayed')
  assert.equal(display.activeItem.workspaceId, 'w-a', 'active workspace stays A')
  assert.equal(display.currentId, 'session-a', 'the active session id is still exposed')
  assert.equal(display.pinned, true)
  assert.equal(display.displayRoot, 'D:\\ws\\b')
})

test('resolveDisplayWorkspace: a stale pin falls back to the active workspace', () => {
  const { sessions, workspaces } = displayWorkspaceFixture()
  const display = model.resolveDisplayWorkspace(sessions, workspaces, {}, 'D:\\ws\\deleted')
  assert.equal(display.item.workspaceId, 'w-a', 'missing pinned workspace -> active')
  assert.equal(display.pinned, false)
})

test('resolveDisplayWorkspace: pins match case-insensitively and across separators', () => {
  const { sessions, workspaces } = displayWorkspaceFixture()
  const display = model.resolveDisplayWorkspace(sessions, workspaces, {}, 'd:/WS/b/')
  assert.equal(display.item.workspaceId, 'w-b', 'normalized path comparison')
  assert.equal(display.pinned, true)
  const activeAgain = model.resolveDisplayWorkspace(sessions, workspaces, {}, 'D:\\ws\\a')
  assert.equal(activeAgain.item.workspaceId, 'w-a')
  assert.equal(activeAgain.pinned, false, 'a root equal to the active one means following')
})
function createTestStore(initial) {
  let state = initial
  const listeners = new Set()
  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      state = typeof next === 'function' ? next(state) : next
      for (const listener of [...listeners]) listener()
    },
  }
}

/**
 * Minimal Cordis-like ctx for exercising `apply()` in Node: effects are collected
 * so disposal can be simulated, slots registration is recorded, services are
 * stubbed. Only the surface the client half touches is implemented.
 *
 * `options` lets a test steer the recording stubs:
 *   - `forkChildId`   returned by `sessions.fork` (default `'session-child'`)
 *   - `rpcCall`       `(endpoint, payload) => envelope` for `connection.rpc.call`
 *   - `rename`        `(sessionId, title) => remote result` for `sessions.rename`
 *   - `openSession`   extra callback; calls are recorded either way
 * Every stub also appends to `events` so cross-service ordering is assertable.
 */
function createFakeCtx(options = {}) {
  const cleanups = []
  const registered = []
  /** Slot entry components by `${name}#${id ?? key ?? ''}` (for render-shape assertions). */
  const components = new Map()
  const events = []
  const calls = { fork: [], rename: [], openSession: [], rpc: [], shortcuts: [], shortcutDisposed: 0, knowledgeSources: [], knowledgeSourceDisposed: 0 }
  const sessionsList = createTestStore({
    ids: ['session-current'],
    byId: { 'session-current': { id: 'session-current', displayTitle: 'Current', retainedBy: { mainView: 1 }, updatedAt: 1 } },
    phase: 'ready',
  })
  const workspacesList = createTestStore({
    items: [{ workspaceId: 'w-current', path: 'D:\\ws\\demo', title: 'demo', sessionIds: ['session-current'] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  const panelInfo = createTestStore({ activePanelId: null })
  const services = {
    sessions: {
      list: sessionsList,
      fork: async (opts) => {
        calls.fork.push(opts)
        events.push({ type: 'fork', opts })
        return options.forkChildId ?? 'session-child'
      },
      rename: async (sessionId, title) => {
        calls.rename.push({ sessionId, title })
        events.push({ type: 'rename', sessionId, title })
        if (typeof options.rename === 'function') return options.rename(sessionId, title)
        return { ok: true, value: { title, seq: calls.rename.length } }
      },
    },
    workspaces: {
      list: workspacesList,
      create: async (input) => ({ workspaceId: 'w-created', path: input.path, title: 'created', sessionIds: [] }),
    },
    uiWorkspace: {
      openSession(id) {
        calls.openSession.push(id)
        events.push({ type: 'open', id })
        options.openSession?.(id)
      },
      startSession() {},
      openWorkspace: async () => ({ ok: true }),
    },
    uiSession: { current: { getSnapshot: () => ({}) }, sessionStatus: createTestStore(new Map()) },
    connection: {
      rpc: {
        call: async (channel, endpoint, payload) => {
          calls.rpc.push({ channel, endpoint, payload })
          events.push({ type: 'rpc', channel, endpoint, payload })
          if (typeof options.rpcCall === 'function') return options.rpcCall(endpoint, payload)
          return { ok: true, value: {} }
        },
      },
    },
    // UX v2 native knowledge preview service (absent on builds without the sidebar API)
    ...(options.sidebarRight ? { sidebarRight: options.sidebarRight } : {}),
    // Host shortcut service (DSH 0.2.x): records Alt+M registration for assertions.
    shortcuts: {
      register(command) {
        calls.shortcuts.push(command)
        return () => {
          calls.shortcutDisposed += 1
        }
      },
      catalog: createTestStore({ catalog: [] }),
    },
    // `@` trigger service (docs/mention-knowledge-source.md §3): records the registered
    // knowledge source so the acceptance hooks and the registration lifecycle are testable.
    inputTriggers: {
      registerSource(source) {
        calls.knowledgeSources.push(source)
        return () => {
          calls.knowledgeSourceDisposed += 1
        }
      },
    },
  }
  const ctx = {
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') cleanups.push(disposer)
      return () => {}
    },
    /** Cordis inject scope: resolve once every requested service exists. */
    inject(deps, callback) {
      if (!Array.isArray(deps) || !deps.every((name) => services[name] !== undefined)) return () => {}
      const scope = {
        effect: ctx.effect,
        get: ctx.get,
        shortcuts: services.shortcuts,
        inputTriggers: services.inputTriggers,
      }
      const result = callback(scope)
      return typeof result === 'function' ? result : () => {}
    },
    slots: {
      inject(key, callback) {
        const disposer = callback()
        return typeof disposer === 'function' ? disposer : () => {}
      },
      register(options, component) {
        registered.push(options)
        if (typeof component === 'function') {
          components.set(`${options.name}#${options.id ?? options.key ?? ''}`, component)
        }
        return () => {
          const index = registered.indexOf(options)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    locale: {
      register: () => () => {},
      bind: () => (key) => key,
      getSnapshot: () => ({ active: 'zh', revision: 1 }),
    },
    layout: {
      selectPanel(panelId) {
        panelInfo.set({ activePanelId: panelId })
      },
      panelInfo,
    },
    get(name) {
      return services[name]
    },
  }
  return {
    ctx,
    registered,
    components,
    events,
    calls,
    panelInfo,
    services,
    sessionsList,
    workspacesList,
    dispose() {
      while (cleanups.length > 0) {
        const disposer = cleanups.pop()
        try {
          disposer()
        } catch (error) {
          // keep going: the test asserts the observable globals afterwards
          void error
        }
      }
    },
  }
}

test('apply(): frozen functional hooks, no ctx/rpc object leak, workspace hooks, dispose cleanup', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  const originalConsoleError = console.error
  fresh.plugin.apply(fake.ctx)
  const testApi = fresh.window.__dsm_test
  assert.ok(testApi, 'apply must expose window.__dsm_test')
  assert.ok(fresh.window.__dsm_model, 'factory must keep window.__dsm_model')

  // P1-5: no root ctx and no raw rpc object on the global harness
  assert.equal('ctx' in testApi, false, '__dsm_test must not expose ctx')
  assert.equal(Object.prototype.hasOwnProperty.call(testApi, 'rpc'), true)
  assert.equal(typeof testApi.rpc, 'function', 'rpc facade stays callable for compatibility')
  assert.equal(typeof testApi.rpc.call, 'function', 'rpc.call must stay available for the acceptance script')
  assert.equal(typeof testApi.rpcCall, 'function')
  for (const key of [
    'version',
    'ping',
    'openMap',
    'openSession',
    'currentSessionId',
    'sessions',
    'workspaces',
    'treeMode',
    'setSidebarMode',
    'fork',
    'renameSession',
    'generateKnowledge',
    'saveKnowledge',
    'map',
    'sidebar',
    'ui',
    'consoleErrors',
    'sync',
    // new explicit hooks (P1-5 / acceptance compatibility)
    'createWorkspace',
    'openWorkspace',
    'startSession',
  ]) {
    assert.ok(key in testApi, `__dsm_test.${key} must exist`)
  }
  for (const key of ['ready', 'nodeCount', 'edgeCount', 'openKnowledge', 'view', 'summary', 'benchmark', 'manualParents', 'setManualParent']) {
    assert.equal(typeof testApi.map[key], 'function', `__dsm_test.map.${key}`)
  }
  for (const key of ['setWorkspace', 'displayedWorkspace', 'followActiveWorkspace']) {
    assert.equal(typeof testApi.map[key], 'function', `__dsm_test.map.${key} (v0.7 workspace switcher)`)
  }
  assert.equal(typeof testApi.sidebar.treeText, 'function')
  assert.equal(typeof testApi.sidebar.toggle, 'function')
  assert.equal(typeof testApi.sidebar.mode, 'function', '__dsm_test.sidebar.mode')
  assert.equal(typeof testApi.sidebar.toggleMode, 'function', '__dsm_test.sidebar.toggleMode')
  assert.equal(typeof testApi.ui.toasts, 'function', '__dsm_test.ui.toasts')

  // explicit workspace hooks
  const created = await testApi.createWorkspace('D:\\ws\\created')
  assert.equal(created.workspaceId, 'w-created')
  assert.equal(created.path, 'D:\\ws\\created')
  const opened = await testApi.openWorkspace('w-created')
  assert.equal(opened.ok, true)
  const started = await testApi.startSession('w-created')
  assert.equal(started.ok, true)
  assert.equal(started.sessionId, 'session-current')

  // v0.7 toolbar workspace switcher: the map view follows the active workspace by
  // default; pinning another workspace only changes the map, never the active session.
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
  fake.workspacesList.set((state) => ({
    ...state,
    items: [
      ...state.items,
      { workspaceId: 'w-second', path: 'D:\\ws\\second', title: 'Second', sessionIds: ['session-second'] },
    ],
  }))
  fake.sessionsList.set((state) => ({
    ...state,
    ids: [...state.ids, 'session-second'],
    byId: {
      ...state.byId,
      'session-second': {
        id: 'session-second',
        displayTitle: 'Second session',
        retainedBy: {},
        cwd: 'D:\\ws\\second',
        updatedAt: 2,
      },
    },
  }))
  await tick()
  const following = testApi.map.displayedWorkspace()
  assert.equal(following.root, 'D:\\ws\\demo', 'default display follows the active workspace')
  assert.equal(following.pinned, false)
  assert.equal(following.options.length, 2)
  const switched = testApi.map.setWorkspace('D:\\ws\\second')
  assert.equal(switched.ok, true)
  await tick()
  const pinned = testApi.map.displayedWorkspace()
  assert.equal(pinned.root, 'D:\\ws\\second', 'pinned workspace is displayed')
  assert.equal(pinned.root === following.root, false)
  assert.equal(pinned.pinned, true)
  assert.equal(pinned.activeRoot, 'D:\\ws\\demo', 'the active workspace is untouched')
  assert.equal(testApi.currentSessionId(), 'session-current', 'the active session never changes')
  assert.ok(
    fake.calls.rpc.some((call) => call.endpoint === 'map.load' && call.payload?.workspaceRoot === 'D:\\ws\\second'),
    'the switcher loads the pinned workspace snapshot',
  )
  const pinnedReady = await testApi.map.ready()
  assert.ok(
    pinnedReady.nodes.some((node) => node.id === 'session-second'),
    'the map graph is built for the pinned workspace',
  )
  const unknown = testApi.map.setWorkspace('D:\\ws\\nope')
  assert.equal(unknown.ok, false, 'unknown workspaces are rejected')
  testApi.map.followActiveWorkspace()
  await tick()
  assert.equal(testApi.map.displayedWorkspace().root, 'D:\\ws\\demo', 'follow restores the active workspace')

  // tree registration is single-path and reversible (P1-6)
  assert.equal(testApi.treeMode(), true)
  assert.equal(fake.registered.filter((options) => options.name === 'sidebar.workspaces').length, 1)
  testApi.setSidebarMode('native')
  assert.equal(testApi.treeMode(), false)
  assert.equal(fake.registered.filter((options) => options.name === 'sidebar.workspaces').length, 0)
  testApi.setSidebarMode('tree')
  assert.equal(testApi.treeMode(), true)
  assert.equal(fake.registered.filter((options) => options.name === 'sidebar.workspaces').length, 1)
  // the frozen slot registrations + overlay are present; the footer mode toggle is
  // a separate, mode-independent registration (it must stay mounted in native mode)
  const names = fake.registered.map((options) => options.name).sort()
  assert.deepEqual(names, [
    'main',
    'shell.overlay',
    'sidebar.footer.action',
    'sidebar.panellist',
    'sidebar.right.tab.document.actions',
    'sidebar.workspaces',
  ])

  // disposal removes the global debug surface and restores console.error
  fake.dispose()
  assert.equal(fresh.window.__dsm_test, undefined, 'dispose must delete window.__dsm_test')
  assert.equal(fresh.window.__dsm_model, undefined, 'dispose must delete window.__dsm_model')
  assert.equal(console.error, originalConsoleError)
})

test('Alt+M shortcut: plain Alt+M on Desktop and map ⇄ chat toggle resolve', () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  try {
    assert.equal(fake.calls.shortcuts.length, 1, 'exactly one shortcut command is registered')
    const command = fake.calls.shortcuts[0]
    assert.equal(command.id, 'session-map.toggle-map')
    // The user asked for plain Alt+M; Desktop can claim it, browsers cannot.
    assert.deepEqual(command.defaults['desktop:windows'], { code: 'KeyM', modifiers: ['alt'] })
    assert.deepEqual(command.defaults['desktop:macos'], { code: 'KeyM', modifiers: ['alt'] })
    assert.deepEqual(command.defaults['web:windows'], { code: 'KeyM', modifiers: ['primary', 'alt'] })
    assert.deepEqual(command.regions, ['page', 'editable'])
    assert.deepEqual(command.modals, [])
    assert.equal(command.label(), '打开 / 关闭会话地图')

    // chat → open the full-screen map
    fake.panelInfo.set({ activePanelId: null })
    const open = command.resolve({ modal: null, region: 'page' })
    assert.equal(open.status, 'handled')
    open.run()
    assert.equal(fake.panelInfo.getSnapshot().activePanelId, 'session-map')

    // map → return to the current session (same chord)
    const back = command.resolve({ modal: null, region: 'page' })
    assert.equal(back.status, 'handled')
    back.run()
    assert.equal(fake.panelInfo.getSnapshot().activePanelId, null)

    // a host modal keeps the chord out of the way
    assert.equal(command.resolve({ modal: 'settings', region: 'page' }).status, 'blocked')

    // effective keycaps are exposed for the acceptance harness
    const api = fresh.window.__dsm_test
    assert.equal(typeof api.ui.shortcut, 'function')
    assert.equal(api.ui.shortcut().registered, true)
    assert.equal(api.ui.shortcut().error, null)
    assert.equal(api.ui.shortcut().keys, null)
    fake.services.shortcuts.catalog.set({ catalog: [{ id: 'session-map.toggle-map', keys: ['Alt', 'M'] }] })
    assert.deepEqual(api.ui.shortcut().keys, ['Alt', 'M'])
  } finally {
    fake.dispose()
  }
  assert.equal(fake.calls.shortcutDisposed, 1, 'the shortcut disposer must run on dispose')
})

test('sidebar mode: persistent footer toggle survives native switch; undo toast restores the tree', () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  const count = (name) => fake.registered.filter((options) => options.name === name).length

  // 1) footer action is registered once by apply(), independent from the tree entry
  assert.equal(count('sidebar.footer.action'), 1, 'footer toggle must be registered in tree mode')
  const footerEntry = fake.registered.find((options) => options.name === 'sidebar.footer.action')
  assert.equal(footerEntry.id, 'session-map.sidebar-mode')
  const footerComponent = fake.components.get('sidebar.footer.action#session-map.sidebar-mode')
  assert.equal(typeof footerComponent, 'function', 'footer action must have a component')

  // render shape in tree mode: target action = "native list", DOM markers + wide/narrow
  const wide = footerComponent({ wide: true })
  assert.equal(wide.type, 'button')
  assert.equal(wide.props['data-dsm-action'], 'sidebar-mode-toggle')
  assert.equal(wide.props['data-dsm-mode'], 'tree')
  assert.equal(wide.props['aria-pressed'], 'true')
  assert.equal(wide.props.title, '当前为会话树。点击切回原生清单。')
  assert.equal(wide.props['aria-label'], '原生清单 · 当前为会话树。点击切回原生清单。')
  assert.equal(wide.children.length, 2, 'wide toggle renders glyph + label')
  assert.equal(wide.children[1].children[0], '原生清单')
  const narrow = footerComponent({ wide: false })
  assert.equal(narrow.children.length, 1, 'narrow toggle renders the glyph only')
  assert.equal(narrow.props.className, 'dsm-footer-toggle is-icon-only')

  // 2) tree → native: tree entry disposed, footer toggle stays, undo toast emitted
  assert.equal(api.sidebar.mode(), 'tree')
  assert.equal(count('sidebar.workspaces'), 1)
  assert.equal(api.setSidebarMode('native'), 'native')
  assert.equal(api.sidebar.mode(), 'native')
  assert.equal(count('sidebar.workspaces'), 0, 'tree entry must be disposed in native mode')
  assert.equal(count('sidebar.footer.action'), 1, 'footer toggle must stay registered in native mode')
  const nativeShape = footerComponent({ wide: true })
  assert.equal(nativeShape.props['data-dsm-mode'], 'native')
  assert.equal(nativeShape.props['aria-pressed'], 'false')
  assert.equal(nativeShape.props.title, '当前为原生清单。点击显示会话树。')
  assert.equal(nativeShape.children[1].children[0], '显示会话树', 'native mode offers "show session tree"')
  const undoToast = api.ui.toasts().at(-1)
  assert.equal(undoToast.message, '已切回原生清单')
  assert.equal(undoToast.action.label, '恢复会话树')
  assert.equal(typeof undoToast.action.onClick, 'function')

  // 3) undo toast action → tree re-registered exactly once (no duplicate entry)
  undoToast.action.onClick()
  assert.equal(api.sidebar.mode(), 'tree')
  assert.equal(count('sidebar.workspaces'), 1)
  assert.equal(count('sidebar.footer.action'), 1)
  assert.equal(api.ui.toasts().at(-1).message, '已恢复会话树')
  assert.equal(api.ui.toasts().at(-1).action, null, 'restoring tree uses a light toast')

  // 4) toggleMode() flips through the same action and reports the effective mode
  assert.equal(api.sidebar.toggleMode(), 'native')
  assert.equal(api.sidebar.mode(), 'native')
  assert.equal(count('sidebar.workspaces'), 0)
  assert.equal(api.sidebar.toggleMode(), 'tree')
  assert.equal(api.sidebar.mode(), 'tree')
  assert.equal(count('sidebar.workspaces'), 1)
  assert.equal(count('sidebar.footer.action'), 1, 'repeated switches never duplicate the footer toggle')

  // 5) no-op switches do not spam toasts
  const before = api.ui.toasts().length
  api.setSidebarMode('tree')
  assert.equal(api.ui.toasts().length, before)

  fake.dispose()
  assert.equal(fresh.window.__dsm_test, undefined)
})


// ---------------------------------------------------------------- sidebar tree layers
test('computeSidebarTreeLayers: parented layer keeps same-parent siblings only, sorted, archived kept', () => {
  const layersApi = model.computeSidebarTreeLayers
  assert.equal(typeof layersApi, 'function', '__dsm_model.computeSidebarTreeLayers')
  const byId = {
    parent: { id: 'parent', displayTitle: 'Parent', updatedAt: 100, cwd: ROOT },
    current: { id: 'current', displayTitle: 'Current', parentId: 'parent', updatedAt: 300, cwd: ROOT },
    sibOld: { id: 'sibOld', displayTitle: 'Sib old', parentId: 'parent', updatedAt: 200, cwd: ROOT },
    sibNew: { id: 'sibNew', displayTitle: 'Sib new', parentId: 'parent', updatedAt: 400, cwd: ROOT },
    sibSub: { id: 'sibSub', displayTitle: 'Sib sub', parentId: 'parent', updatedAt: 500, cwd: ROOT, origin: 'subagent' },
    childOld: { id: 'childOld', displayTitle: 'Child old', parentId: 'current', updatedAt: 50, cwd: ROOT },
    childNew: { id: 'childNew', displayTitle: 'Child new', parentId: 'current', updatedAt: 60, cwd: ROOT },
    childSub: { id: 'childSub', displayTitle: 'Child sub', parentId: 'current', updatedAt: 70, cwd: ROOT, origin: 'subagent' },
    // top-level session of the same workspace: must NOT join a parented current layer
    otherRoot: { id: 'otherRoot', displayTitle: 'Other root', updatedAt: 900, cwd: ROOT },
  }
  const base = { byId, currentId: 'current', workspaceRoot: ROOT, workspaceSessionIds: Object.keys(byId), archived: ['sibNew'] }
  const layers = layersApi(base)
  assert.equal(layers.current.id, 'current')
  assert.equal(layers.parent.id, 'parent')
  assert.deepEqual(layers.siblings.map((row) => row.id), ['sibNew', 'sibOld'], 'updatedAt desc, archived kept, subagent/other roots excluded')
  assert.equal(layers.siblingsTotal, 2)
  assert.equal(layers.hiddenSiblings, 0)
  assert.deepEqual(layers.children.map((row) => row.id), ['childNew', 'childOld'])
  assert.equal(layers.childrenTotal, 2)
  assert.equal(layers.limit, model.constants.SIDEBAR_LAYER_LIMIT)

  const withSubagents = layersApi({ ...base, showSubagents: true })
  assert.deepEqual(withSubagents.siblings.map((row) => row.id), ['sibSub', 'sibNew', 'sibOld'])
  assert.deepEqual(withSubagents.children.map((row) => row.id), ['childSub', 'childNew', 'childOld'])

  // cap + expansion contract (siblings and children behave the same way)
  const many = { parent: { id: 'parent', updatedAt: 1 }, current: { id: 'current', parentId: 'parent', updatedAt: 2 } }
  for (let index = 0; index < 25; index += 1) {
    many[`sib${index}`] = { id: `sib${index}`, parentId: 'parent', updatedAt: 1000 - index }
    many[`kid${index}`] = { id: `kid${index}`, parentId: 'current', updatedAt: 1000 - index }
  }
  const capped = layersApi({ byId: many, currentId: 'current' })
  assert.equal(capped.siblings.length, 20, 'default cap is 20')
  assert.equal(capped.siblingsTotal, 25)
  assert.equal(capped.hiddenSiblings, 5)
  assert.equal(capped.siblings[0].id, 'sib0')
  assert.equal(capped.hiddenChildren, 5)
  const expanded = layersApi({ byId: many, currentId: 'current', expandSiblings: true, expandChildren: true })
  assert.equal(expanded.siblings.length, 25)
  assert.equal(expanded.hiddenSiblings, 0)
  assert.equal(expanded.children.length, 25)
  assert.equal(expanded.hiddenChildren, 0)
  const customLimit = layersApi({ byId: many, currentId: 'current', limit: 3 })
  assert.equal(customLimit.siblings.length, 3)
  assert.equal(customLimit.hiddenSiblings, 22)
})

test('computeSidebarTreeLayers: top-level current layer is workspace-filtered (no cross-workspace leak)', () => {
  const layersApi = model.computeSidebarTreeLayers
  const byId = {
    current: { id: 'current', updatedAt: 100, cwd: 'D:\\ws\\demo' },
    sameCwd: { id: 'sameCwd', updatedAt: 200, cwd: 'D:\\ws\\demo\\sub' },
    bySessionIds: { id: 'bySessionIds', updatedAt: 250, cwd: 'D:\\elsewhere' },
    archivedSib: { id: 'archivedSib', updatedAt: 300, cwd: 'D:\\ws\\demo' },
    otherWorkspace: { id: 'otherWorkspace', updatedAt: 900, cwd: 'D:\\ws\\other' },
    noCwdUnknown: { id: 'noCwdUnknown', updatedAt: 950 },
    childOfOther: { id: 'childOfOther', updatedAt: 990, cwd: 'D:\\ws\\demo', parentId: 'otherWorkspace' },
    subRoot: { id: 'subRoot', updatedAt: 500, cwd: 'D:\\ws\\demo', origin: 'subagent' },
  }
  const layers = layersApi({
    byId,
    currentId: 'current',
    workspaceRoot: 'D:\\ws\\demo',
    workspaceSessionIds: ['current', 'sameCwd', 'bySessionIds', 'archivedSib', 'childOfOther'],
    archived: ['archivedSib'],
  })
  assert.equal(layers.parent, undefined)
  assert.deepEqual(
    layers.siblings.map((row) => row.id),
    ['archivedSib', 'bySessionIds', 'sameCwd'],
    'same-workspace top-level only: other workspace, no-cwd unknown, parented and subagent rows are excluded',
  )
  assert.equal(layers.children.length, 0)

  // The caller's full render model uses this function; give it a fresh client below.
  assert.equal(typeof layersApi({ byId, currentId: 'missing' }).siblings.length, 'number')
})

test('computeSidebarTreeLayers: showArchived:false filters archived siblings/children; default true keeps them', () => {
  const layersApi = model.computeSidebarTreeLayers
  const byId = {
    parent: { id: 'parent', updatedAt: 100, cwd: ROOT },
    current: { id: 'current', parentId: 'parent', updatedAt: 300, cwd: ROOT },
    sibLive: { id: 'sibLive', parentId: 'parent', updatedAt: 200, cwd: ROOT },
    sibGone: { id: 'sibGone', parentId: 'parent', updatedAt: 400, cwd: ROOT },
    childLive: { id: 'childLive', parentId: 'current', updatedAt: 50, cwd: ROOT },
    childGone: { id: 'childGone', parentId: 'current', updatedAt: 60, cwd: ROOT },
  }
  const base = { byId, currentId: 'current', workspaceRoot: ROOT, workspaceSessionIds: Object.keys(byId), archived: ['sibGone', 'childGone'] }

  // default (showArchived omitted/true): archived rows stay listed (the UI dims them)
  const shown = layersApi(base)
  assert.equal(shown.parent.id, 'parent')
  assert.deepEqual(shown.siblings.map((row) => row.id), ['sibGone', 'sibLive'], 'archived sibling kept by default (dimmed by the UI)')
  assert.deepEqual(shown.children.map((row) => row.id), ['childGone', 'childLive'], 'archived child kept by default')
  assert.equal(shown.siblingsTotal, 2)
  assert.equal(shown.childrenTotal, 2)
  assert.deepEqual(layersApi({ ...base, showArchived: true }).siblings.map((row) => row.id), ['sibGone', 'sibLive'])

  // explicit false: archived rows disappear from both layers, totals only count visible rows
  const hidden = layersApi({ ...base, showArchived: false })
  assert.equal(hidden.current.id, 'current')
  assert.equal(hidden.parent.id, 'parent', 'a live parent row is still rendered')
  assert.deepEqual(hidden.siblings.map((row) => row.id), ['sibLive'])
  assert.deepEqual(hidden.children.map((row) => row.id), ['childLive'])
  assert.equal(hidden.siblingsTotal, 1)
  assert.equal(hidden.childrenTotal, 1)
  assert.equal(hidden.hiddenSiblings, 0)
  assert.equal(hidden.hiddenChildren, 0)

  // the archived ids accept a Set as well as an array
  assert.deepEqual(layersApi({ ...base, showArchived: false, archived: new Set(['sibGone']) }).siblings.map((row) => row.id), ['sibLive'])
})

test('computeSidebarTreeLayers: archived parent hidden, siblings still built from the real parentId', () => {
  const layersApi = model.computeSidebarTreeLayers
  const byId = {
    parent: { id: 'parent', updatedAt: 100, cwd: ROOT },
    current: { id: 'current', parentId: 'parent', updatedAt: 300, cwd: ROOT },
    sib: { id: 'sib', parentId: 'parent', updatedAt: 200, cwd: ROOT },
    child: { id: 'child', parentId: 'current', updatedAt: 50, cwd: ROOT },
    // same-workspace top-level row: must never join a parented current layer
    unrelatedRoot: { id: 'unrelatedRoot', updatedAt: 900, cwd: ROOT },
  }
  const base = { byId, currentId: 'current', workspaceRoot: ROOT, workspaceSessionIds: Object.keys(byId), archived: ['parent'] }

  const shown = layersApi(base)
  assert.equal(shown.parent.id, 'parent', 'default true keeps the archived parent row (dimmed by the UI)')
  assert.deepEqual(shown.siblings.map((row) => row.id), ['sib'])

  const hidden = layersApi({ ...base, showArchived: false })
  assert.equal(hidden.parent, undefined, 'archived parent row is not rendered; the caller falls back to the workspace-root anchor')
  assert.deepEqual(hidden.siblings.map((row) => row.id), ['sib'], 'siblings still come from the real parentId (not the workspace top level)')
  assert.equal(hidden.siblings.some((row) => row.id === 'unrelatedRoot'), false, 'hiding the parent row must not leak unrelated top-level rows')
  assert.deepEqual(hidden.children.map((row) => row.id), ['child'])

  // ...and the same contract when the parented current layer is computed for a hidden parent chain
  const deep = layersApi({ ...base, archived: ['parent', 'sib'], showArchived: false })
  assert.deepEqual(deep.siblings.map((row) => row.id), [])
  assert.equal(deep.siblingsTotal, 0)

  // the parent row may even be absent from the snapshot: the layer stays parented by the
  // real parentId instead of falling back to the workspace top level
  const orphanById = { ...byId }
  delete orphanById.parent
  const orphan = layersApi({
    byId: orphanById,
    currentId: 'current',
    workspaceRoot: ROOT,
    workspaceSessionIds: Object.keys(orphanById),
    archived: ['parent'],
    showArchived: false,
  })
  assert.equal(orphan.parent, undefined)
  assert.deepEqual(orphan.siblings.map((row) => row.id), ['sib'], 'missing parent row keeps the parented sibling layer')
  assert.equal(orphan.siblings.some((row) => row.id === 'unrelatedRoot'), false)
})

test('computeSidebarTreeLayers: an archived current session always stays as the tree anchor', () => {
  const layersApi = model.computeSidebarTreeLayers
  const byId = {
    parent: { id: 'parent', updatedAt: 100, cwd: ROOT },
    current: { id: 'current', parentId: 'parent', updatedAt: 300, cwd: ROOT },
    sib: { id: 'sib', parentId: 'parent', updatedAt: 200, cwd: ROOT },
    child: { id: 'child', parentId: 'current', updatedAt: 50, cwd: ROOT },
  }
  const hidden = layersApi({ byId, currentId: 'current', workspaceRoot: ROOT, workspaceSessionIds: Object.keys(byId), archived: ['current', 'sib', 'child'], showArchived: false })
  assert.equal(hidden.current?.id, 'current', 'the current row is the anchor and must survive filtering')
  assert.equal(hidden.parent.id, 'parent')
  assert.deepEqual(hidden.siblings.map((row) => row.id), [], 'archived siblings are still filtered out')
  assert.deepEqual(hidden.children.map((row) => row.id), [], 'archived children are still filtered out')

  // top-level archived current: still returned, siblings still workspace-filtered
  const top = layersApi({
    byId: {
      current: { id: 'current', updatedAt: 100, cwd: ROOT, archived: true },
      sib: { id: 'sib', updatedAt: 200, cwd: ROOT },
      other: { id: 'other', updatedAt: 300, cwd: 'D:\\ws\\other' },
    },
    currentId: 'current',
    workspaceRoot: ROOT,
    archived: ['current'],
    showArchived: false,
  })
  assert.equal(top.current.id, 'current')
  assert.deepEqual(top.siblings.map((row) => row.id), ['sib'])
})

// ---------------------------------------------------------------- sidebar tree: last human prompt ordering
/** row carrying an official `projectionValues.sessionListMetadata.lastPromptAt`. */
function promptRow(id, lastPromptAt, overrides = {}) {
  const row = { id, displayTitle: id, running: false, blank: false, retainedBy: {}, cwd: ROOT, ...overrides }
  row.projectionValues = {
    ...(row.projectionValues ?? {}),
    sessionListMetadata: { ...(row.projectionValues?.sessionListMetadata ?? {}), lastPromptAt },
  }
  return row
}

test('sessionActivityTime: lastPromptAt wins over updatedAt; missing/null → updatedAt → 0', () => {
  const activityAt = model.sessionActivityTime
  assert.equal(typeof activityAt, 'function', '__dsm_model.sessionActivityTime')
  // lastPromptAt always wins, even when it is OLDER than updatedAt (assistant/tool bumped it)
  assert.equal(activityAt({ id: 'a', updatedAt: 300, projectionValues: { sessionListMetadata: { lastPromptAt: 100 } } }), 100)
  assert.equal(activityAt({ id: 'b', updatedAt: 200, projectionValues: { sessionListMetadata: { lastPromptAt: 500 } } }), 500)
  // missing projection data → updatedAt fallback
  assert.equal(activityAt({ id: 'c', updatedAt: 400 }), 400, 'no projectionValues')
  assert.equal(activityAt({ id: 'c2', updatedAt: 400, projectionValues: {} }), 400, 'no sessionListMetadata')
  assert.equal(activityAt({ id: 'c3', updatedAt: 400, projectionValues: { sessionListMetadata: {} } }), 400, 'no lastPromptAt')
  // null / non-finite lastPromptAt → updatedAt fallback (null is NOT 0)
  assert.equal(activityAt({ id: 'd', updatedAt: 50, projectionValues: { sessionListMetadata: { lastPromptAt: null } } }), 50)
  assert.equal(activityAt({ id: 'd2', updatedAt: 50, projectionValues: { sessionListMetadata: { lastPromptAt: Number.NaN } } }), 50)
  assert.equal(activityAt({ id: 'd3', updatedAt: 50, projectionValues: { sessionListMetadata: { lastPromptAt: 'not-a-time' } } }), 50)
  // nothing usable → 0, never NaN
  assert.equal(activityAt({ id: 'e' }), 0)
  assert.equal(activityAt({ id: 'e2', updatedAt: Number.POSITIVE_INFINITY }), 0)
  assert.equal(activityAt({ id: 'e3', updatedAt: null }), 0)
  assert.equal(activityAt(null), 0)
  assert.equal(activityAt(undefined), 0)
  // numeric strings are tolerated (defensive: old snapshots serialized numbers as strings)
  assert.equal(activityAt({ id: 'f', updatedAt: '70' }), 70)
})

test('computeSidebarTreeLayers: siblings + children order by last prompt time, not updatedAt', () => {
  const layersApi = model.computeSidebarTreeLayers
  const byId = {
    parent: promptRow('parent', 1, { updatedAt: 1 }),
    current: promptRow('current', 100, { parentId: 'parent', updatedAt: 300 }),
    // A: heavily bumped updatedAt (assistant/tool activity) but an OLD human prompt
    sibA: promptRow('sibA', 100, { parentId: 'parent', updatedAt: 900 }),
    // B: newest human prompt although its updatedAt is LOWER than A's
    sibB: promptRow('sibB', 500, { parentId: 'parent', updatedAt: 200 }),
    // C: no projectionValues at all → updatedAt fallback (400)
    sibC: { id: 'sibC', parentId: 'parent', updatedAt: 400 },
    // D: lastPromptAt explicitly null → updatedAt fallback (50)
    sibD: promptRow('sibD', null, { parentId: 'parent', updatedAt: 50 }),
    childA: promptRow('childA', 100, { parentId: 'current', updatedAt: 900 }),
    childB: promptRow('childB', 500, { parentId: 'current', updatedAt: 200 }),
    childC: { id: 'childC', parentId: 'current', updatedAt: 400 },
  }
  const layers = layersApi({ byId, currentId: 'current', workspaceRoot: ROOT, workspaceSessionIds: Object.keys(byId) })
  assert.deepEqual(layers.siblings.map((row) => row.id), ['sibB', 'sibC', 'sibA', 'sibD'], 'B(500) > C(400) > A(100) > D(50); updatedAt is NOT the primary key')
  assert.deepEqual(layers.children.map((row) => row.id), ['childB', 'childC', 'childA'])
  assert.equal(layers.siblingsTotal, 4)
  assert.equal(layers.childrenTotal, 3)
})

test('computeSidebarTreeLayers: activity ties break by updatedAt desc, then id', () => {
  const layersApi = model.computeSidebarTreeLayers
  const byId = {
    parent: { id: 'parent', updatedAt: 1 },
    current: promptRow('current', 10, { parentId: 'parent', updatedAt: 10 }),
    // same prompt time → updatedAt desc decides
    sibHigh: promptRow('sibHigh', 500, { parentId: 'parent', updatedAt: 300 }),
    sibLow: promptRow('sibLow', 500, { parentId: 'parent', updatedAt: 100 }),
    // same prompt time AND same updatedAt → id (stable)
    sibTieB: promptRow('sibTieB', 500, { parentId: 'parent', updatedAt: 200 }),
    sibTieA: promptRow('sibTieA', 500, { parentId: 'parent', updatedAt: 200 }),
    childTieA: promptRow('childTieA', 700, { parentId: 'current', updatedAt: 5 }),
    childTieB: promptRow('childTieB', 700, { parentId: 'current', updatedAt: 5 }),
  }
  const layers = layersApi({ byId, currentId: 'current' })
  assert.deepEqual(layers.siblings.map((row) => row.id), ['sibHigh', 'sibTieA', 'sibTieB', 'sibLow'])
  assert.deepEqual(layers.children.map((row) => row.id), ['childTieA', 'childTieB'])
})

test('sidebar tree component: parent → current layer (siblings) → children roles/depths', () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  api.ui.setPrefs({ hintShown: true })
  assert.ok(fake.components.has('sidebar.workspaces#'), 'tree component registered in apply()')
  const treeComponent = fake.components.get('sidebar.workspaces#')

  const collectRows = (node, out = []) => {
    if (Array.isArray(node)) {
      for (const child of node) collectRows(child, out)
      return out
    }
    if (!node || typeof node !== 'object') return out
    if (node.props && Object.prototype.hasOwnProperty.call(node.props, 'data-dsm-tree-row')) out.push(node)
    for (const child of node.children ?? []) collectRows(child, out)
    return out
  }
  const findElement = (node, predicate) => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findElement(child, predicate)
        if (found) return found
      }
      return undefined
    }
    if (!node || typeof node !== 'object') return undefined
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const found = findElement(child, predicate)
      if (found) return found
    }
    return undefined
  }

  const seed = (rows, archivedIds = []) => {
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]))
    fake.sessionsList.set({ ids: rows.map((row) => row.id), byId, phase: 'ready' })
    fake.workspacesList.set({
      items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.filter((row) => row.cwd === ROOT || String(row.cwd ?? '').startsWith(ROOT)).map((row) => row.id) }],
      archivedSessionIds: archivedIds,
      pinnedSessionIds: [],
      phase: 'ready',
    })
  }

  // ---- scenario 1: parent → (sibling, current, sibling-after) → children under current
  const row = (id, overrides = {}) => ({ id, displayTitle: id, running: false, blank: false, retainedBy: {}, updatedAt: 1000, cwd: ROOT, ...overrides })
  seed(
    [
      row('parent', { updatedAt: 100 }),
      row('sibling', { parentId: 'parent', updatedAt: 400 }),
      row('current', { parentId: 'parent', updatedAt: 300, retainedBy: { mainView: 1 } }),
      row('sibling-after', { parentId: 'parent', updatedAt: 250 }),
      row('child-late', { parentId: 'current', updatedAt: 200 }),
      row('child-early', { parentId: 'current', updatedAt: 150 }),
      row('child-sub', { parentId: 'current', updatedAt: 500, origin: 'subagent' }),
      row('other-workspace', { updatedAt: 900, cwd: 'D:\\ws\\other' }),
    ],
    ['sibling'],
  )
  const elements = collectRows(treeComponent())
  assert.deepEqual(elements.map((el) => el.props['data-dsm-tree-role']), ['parent', 'sibling', 'current', 'child', 'child', 'sibling'])
  assert.deepEqual(elements.map((el) => el.props['data-dsm-tree-depth']), ['0', '1', '1', '2', '2', '1'])
  assert.deepEqual(elements.map((el) => el.props['data-dsm-session-id']), ['parent', 'sibling', 'current', 'child-late', 'child-early', 'sibling-after'])
  assert.match(elements[2].props.className, /is-current/, 'current row stays highlighted')
  assert.match(elements[1].props.className, /is-muted/, 'archived sibling stays listed but dimmed')
  // children hang directly under the current row: the current item renders row → children
  // block → (nothing else), and the sibling AFTER current comes after the children block.
  const currentItem = findElement(treeComponent(), (el) => el.props?.['data-dsm-tree-item'] === 'current')
  assert.ok(currentItem, 'current row is wrapped by a dsm-tree-item')
  assert.deepEqual(
    currentItem.children.filter(Boolean).map((child) => child?.props?.['data-dsm-tree-role'] ?? child?.props?.['data-dsm-tree-level']),
    ['current', 'children'],
  )
  const childrenBlock = findElement(currentItem, (el) => el.props?.['data-dsm-tree-level'] === 'children')
  assert.ok(childrenBlock, 'children block lives inside the current item (directly under the current row)')
  assert.equal(childrenBlock.props.className, 'dsm-tree-block is-children')
  assert.deepEqual(collectRows(childrenBlock).map((el) => el.props['data-dsm-tree-role']), ['child', 'child'])
  assert.equal(findElement(treeComponent(), (el) => String(el.props?.className ?? '').includes('dsm-section-children')), undefined, 'no separate "子会话 N" heading remains')
  // flat DOM order: current → its children → the sibling that sorts after current
  const currentIndex = elements.findIndex((el) => el.props['data-dsm-tree-role'] === 'current')
  assert.equal(elements[currentIndex + 1].props['data-dsm-tree-role'], 'child', 'children start immediately after the current row')
  assert.equal(elements[currentIndex + 2].props['data-dsm-tree-role'], 'child')
  assert.equal(elements[currentIndex + 3].props['data-dsm-session-id'], 'sibling-after', 'a later sibling follows the children block')
  // the current-layer block still contains all three layer rows (children are nested inside the current item)
  const currentBlock = findElement(treeComponent(), (el) => el.props?.['data-dsm-tree-level'] === 'current')
  assert.ok(currentBlock, 'current layer block rendered')
  assert.deepEqual(
    collectRows(currentBlock).filter((el) => el.props['data-dsm-tree-depth'] === '1').map((el) => el.props['data-dsm-session-id']),
    ['sibling', 'current', 'sibling-after'],
  )

  // ---- scenario 2: top-level current → same-workspace siblings only
  seed([
    row('root-current', { updatedAt: 100, retainedBy: { mainView: 1 } }),
    row('root-same', { updatedAt: 300 }),
    row('root-other', { updatedAt: 900, cwd: 'D:\\ws\\other' }),
    row('child-of-same', { updatedAt: 800, parentId: 'root-same' }),
  ])
  const topElements = collectRows(treeComponent())
  const topRoot = findElement(treeComponent(), (el) => el.props?.['data-dsm-root-row'] !== undefined)
  assert.ok(topRoot, 'top-level current renders the workspace-root anchor (role parent)')
  assert.deepEqual(topElements.map((el) => el.props['data-dsm-tree-role']), ['parent', 'sibling', 'current'])
  assert.deepEqual(topElements.map((el) => el.props['data-dsm-session-id']), [undefined, 'root-same', 'root-current'])
  assert.ok(!topElements.some((el) => el.props['data-dsm-session-id'] === 'root-other'), 'other workspace sessions never leak in')
  assert.ok(!topElements.some((el) => el.props['data-dsm-session-id'] === 'child-of-same'), 'parented sessions are not top-level siblings')

  // ---- scenario 3: layer overflow renders the expand affordance
  const manyRows = [row('root-current', { retainedBy: { mainView: 1 }, updatedAt: 100 })]
  for (let index = 0; index < 22; index += 1) manyRows.push(row(`sib${index}`, { updatedAt: 500 - index }))
  seed(manyRows)
  const moreSiblings = findElement(treeComponent(), (el) => el.props?.['data-dsm-tree-more'] === 'siblings')
  assert.ok(moreSiblings, 'sibling overflow renders the "还有 N 个" control')
  assert.equal(moreSiblings.children[0], '还有 2 个同层会话')
  assert.equal(collectRows(treeComponent()).filter((el) => el.props['data-dsm-tree-depth'] === '1').length, 21, '20 capped siblings + the always-visible current row')

  fake.dispose()
})

test('sidebar tree component: rows carry data-dsm-activity-at and merge by last prompt time', () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  api.ui.setPrefs({ hintShown: true })
  const treeComponent = fake.components.get('sidebar.workspaces#')
  const collectRows = (node, out = []) => {
    if (Array.isArray(node)) {
      for (const child of node) collectRows(child, out)
      return out
    }
    if (!node || typeof node !== 'object') return out
    if (node.props && Object.prototype.hasOwnProperty.call(node.props, 'data-dsm-tree-row')) out.push(node)
    for (const child of node.children ?? []) collectRows(child, out)
    return out
  }
  const row = (id, overrides = {}) => ({ id, displayTitle: id, running: false, blank: false, retainedBy: {}, updatedAt: 1000, cwd: ROOT, ...overrides })
  const rows = [
    promptRow('parent', 1, { updatedAt: 10 }),
    // current has the newest updatedAt (900) but an older prompt than sibling-new
    promptRow('current', 100, { parentId: 'parent', updatedAt: 900, retainedBy: { mainView: 1 } }),
    promptRow('sibling-new', 500, { parentId: 'parent', updatedAt: 200 }),
    promptRow('sibling-old', 100, { parentId: 'parent', updatedAt: 800 }),
    promptRow('child-new', 600, { parentId: 'current', updatedAt: 100 }),
    promptRow('child-old', 50, { parentId: 'current', updatedAt: 950 }),
  ]
  fake.sessionsList.set({ ids: rows.map((item) => item.id), byId: Object.fromEntries(rows.map((item) => [item.id, item])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((item) => item.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })

  const elements = collectRows(treeComponent())
  // parent row, then current layer merged by activity: sibling-new(500) → current(100,
  // updatedAt 900) → sibling-old(100, updatedAt 800); children stay nested after current.
  assert.deepEqual(elements.map((el) => el.props['data-dsm-tree-role']), ['parent', 'sibling', 'current', 'child', 'child', 'sibling'])
  assert.deepEqual(elements.map((el) => el.props['data-dsm-session-id']), ['parent', 'sibling-new', 'current', 'child-new', 'child-old', 'sibling-old'])
  assert.deepEqual(
    elements.map((el) => el.props['data-dsm-activity-at']),
    ['1', '500', '100', '600', '50', '100'],
    'every session row exposes its computed activity time',
  )
  // ordering keys within each layer are strictly non-increasing
  const currentLayer = elements.filter((el) => el.props['data-dsm-tree-depth'] === '1').map((el) => Number(el.props['data-dsm-activity-at']))
  assert.deepEqual(currentLayer, [500, 100, 100])
  const childLayer = elements.filter((el) => el.props['data-dsm-tree-depth'] === '2').map((el) => Number(el.props['data-dsm-activity-at']))
  assert.deepEqual(childLayer, [600, 50])
  // fallback: without lastPromptAt the attribute equals updatedAt
  fake.sessionsList.set({
    ids: ['current', 'sib'],
    byId: { current: row('current', { updatedAt: 300, retainedBy: { mainView: 1 } }), sib: row('sib', { updatedAt: 200 }) },
    phase: 'ready',
  })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: ['current', 'sib'] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  const fallback = collectRows(treeComponent())
  assert.deepEqual(
    fallback.filter((el) => el.props['data-dsm-session-id']).map((el) => `${el.props['data-dsm-session-id']}=${el.props['data-dsm-activity-at']}`),
    ['current=300', 'sib=200'],
    'no lastPromptAt → the activity attribute equals updatedAt (and orders the layer)',
  )
  fake.dispose()
})

test('sidebar tree component: prefs.showArchived=false drops archived sibling/child rows, true restores them', () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  api.ui.setPrefs({ hintShown: true })
  const treeComponent = fake.components.get('sidebar.workspaces#')

  const collectRows = (node, out = []) => {
    if (Array.isArray(node)) {
      for (const child of node) collectRows(child, out)
      return out
    }
    if (!node || typeof node !== 'object') return out
    if (node.props && Object.prototype.hasOwnProperty.call(node.props, 'data-dsm-tree-row')) out.push(node)
    for (const child of node.children ?? []) collectRows(child, out)
    return out
  }
  const row = (id, overrides = {}) => ({ id, displayTitle: id, running: false, blank: false, retainedBy: {}, updatedAt: 1000, cwd: ROOT, ...overrides })
  const rows = [
    row('parent', { updatedAt: 100 }),
    row('current', { parentId: 'parent', updatedAt: 300, retainedBy: { mainView: 1 } }),
    row('sib-live', { parentId: 'parent', updatedAt: 200 }),
    row('sib-archived', { parentId: 'parent', updatedAt: 400 }),
    row('child-live', { parentId: 'current', updatedAt: 50 }),
    row('child-archived', { parentId: 'current', updatedAt: 60 }),
  ]
  fake.sessionsList.set({ ids: rows.map((item) => item.id), byId: Object.fromEntries(rows.map((item) => [item.id, item])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((item) => item.id) }],
    archivedSessionIds: ['sib-archived', 'child-archived'],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  const ids = () => collectRows(treeComponent()).map((el) => el.props['data-dsm-session-id']).filter(Boolean)

  // default true (the checkbox is checked unless explicitly false): archived rows kept, dimmed
  const shown = ids()
  assert.ok(shown.includes('sib-archived') && shown.includes('child-archived'), 'archived rows listed while showArchived is on')
  const archivedRow = collectRows(treeComponent()).find((el) => el.props['data-dsm-session-id'] === 'sib-archived')
  assert.match(archivedRow.props.className, /is-muted/, 'archived row is dimmed while shown')

  // unchecking the setting must reach the pure model through the component memo
  const prefs = api.ui.setPrefs({ showArchived: false })
  assert.equal(prefs.showArchived, false)
  const hidden = ids()
  assert.equal(hidden.includes('sib-archived'), false, 'archived sibling row disappears from the tree')
  assert.equal(hidden.includes('child-archived'), false, 'archived child row disappears from the tree')
  assert.ok(hidden.includes('sib-live') && hidden.includes('child-live'), 'live rows stay')
  assert.ok(hidden.includes('current'), 'the current row remains the anchor')
  assert.ok(hidden.includes('parent'), 'the live parent row remains')

  // re-checking restores them
  api.ui.setPrefs({ showArchived: true })
  const restored = ids()
  assert.ok(restored.includes('sib-archived') && restored.includes('child-archived'))

  fake.dispose()
})


// ---------------------------------------------------------------- fork default title (child-title-design)
const CHILD_TITLE_RE = /的子会话 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/

test('buildChildDefaultTitle: template, empty parent, local time and UTF-8 truncation', () => {
  const fresh = loadClient()
  const childTitle = fresh.window.__dsm_model
  const now = new Date(2026, 9, 26, 8, 5)
  assert.equal(childTitle.formatChildTitleTime(now), '2026-10-26 08:05:00')
  assert.equal(childTitle.buildChildDefaultTitle('海狸浮生记', { now }), '海狸浮生记的子会话 2026-10-26 08:05:00')
  // empty parent: `{parent}` and a directly following `的` are dropped (Host parity)
  const noParent = childTitle.buildChildDefaultTitle('', { now })
  assert.equal(noParent, '子会话 2026-10-26 08:05:00')
  // invalid template falls back to the default one
  assert.equal(
    childTitle.buildChildDefaultTitle('P', { now, template: 'no placeholders here' }),
    'P的子会话 2026-10-26 08:05:00',
  )
  // custom template is honoured too
  assert.equal(childTitle.buildChildDefaultTitle('P', { now, template: '{parent} / {time}' }), 'P / 2026-10-26 08:05:00')
  // long multi-byte parent: truncated at a code-point boundary, total <= 78 bytes, suffix intact
  const long = '汉'.repeat(200)
  const truncated = childTitle.buildChildDefaultTitle(long, { now })
  assert.ok(childTitle.utf8ByteLength(truncated) <= childTitle.constants.CHILD_TITLE_BYTE_LIMIT)
  assert.match(truncated, CHILD_TITLE_RE)
  assert.ok(truncated.length < long.length)
  assert.equal(truncated.includes('\uFFFD'), false, 'no replacement character from a split code point')
})

test('fork flow (UI entry): fork → open child immediately, then fork.childCreated → rename in the background', async () => {
  const fresh = loadClient()
  const hostTitle = 'Current的子会话 2026-10-26 22:31:07'
  const fake = createFakeCtx({
    forkChildId: 'session-child',
    rpcCall: (endpoint) =>
      endpoint === 'fork.childCreated'
        ? { ok: true, value: { defaultTitle: hostTitle, template: '{parent}的子会话 {time}' } }
        : { ok: true, value: {} },
  })
  fresh.plugin.apply(fake.ctx)

  await fresh.window.__dsm_test.ui.fork('session-current')

  assert.deepEqual(fake.calls.fork, [{ sessionId: 'session-current', increaseTitle: false }])
  // The jump never waits for the Host title scan: the child is opened first.
  assert.deepEqual(fake.calls.openSession, ['session-child'])
  assert.deepEqual(
    fake.events.map((event) => event.type),
    ['fork', 'rpc', 'open', 'rpc'],
    'openSession must not wait for the default-title RPC (docs/child-title-design.md §4)',
  )

  // The background title work still asks the Host and renames through the native path.
  await fresh.window.__dsm_test.settleTitles()
  const created = fake.events.find((event) => event.type === 'rpc' && event.endpoint === 'fork.childCreated')
  assert.ok(created, 'the client must ask the Host for the default child title')
  assert.equal(created.payload.workspaceRoot, 'D:\\ws\\demo')
  assert.equal(created.payload.childId, 'session-child')
  assert.equal(created.payload.parentId, 'session-current')
  assert.equal(created.payload.parentTitle, 'Current')
  assert.equal(typeof created.payload.forkedAt, 'number')
  // the title returned by the Host wins and is applied through native rename
  assert.deepEqual(fake.calls.rename, [{ sessionId: 'session-child', title: hostTitle }])
  // the Client hands the Host its own visible titles (the Host must not replay logs)
  assert.deepEqual(created.payload.knownTitles, ['Current'])
  assert.deepEqual(
    fake.events.map((event) => event.type),
    ['fork', 'rpc', 'open', 'rpc', 'rename'],
  )
  assert.deepEqual(
    fake.events.filter((event) => event.type === 'rpc').map((event) => event.endpoint),
    ['map.recordForkParent', 'fork.childCreated'],
  )
  fake.dispose()
})

test('fork flow: the child opens before the Host title RPC resolves (no perceived lag)', async () => {
  const fresh = loadClient()
  let releaseTitle
  const titleGate = new Promise((resolve) => {
    releaseTitle = resolve
  })
  const fake = createFakeCtx({
    forkChildId: 'session-child',
    rpcCall: (endpoint) => {
      if (endpoint !== 'fork.childCreated') return { ok: true, value: {} }
      // A slow Host scan: the open must already have happened when this settles.
      return titleGate.then(() => ({ ok: true, value: { defaultTitle: '慢标题' } }))
    },
  })
  fresh.plugin.apply(fake.ctx)

  await fresh.window.__dsm_test.ui.fork('session-current')
  assert.deepEqual(fake.calls.openSession, ['session-child'], 'the child opens while the title RPC is still pending')
  assert.deepEqual(fake.calls.rename, [], 'the rename has not run yet')

  releaseTitle()
  await fresh.window.__dsm_test.settleTitles()
  assert.deepEqual(fake.calls.rename, [{ sessionId: 'session-child', title: '慢标题' }])
  fake.dispose()
})

test('fork flow: knownTitles carries only same-workspace titles, de-duplicated (docs/child-title-design.md §2 修订 B)', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx({
    forkChildId: 'session-child',
    rpcCall: (endpoint) => (endpoint === 'fork.childCreated' ? { ok: true, value: { defaultTitle: '默认标题' } } : { ok: true, value: {} }),
  })
  fake.sessionsList.set({
    ids: ['session-current', 'session-sibling', 'session-other-ws'],
    byId: {
      'session-current': { id: 'session-current', displayTitle: 'Current', cwd: 'D:\\ws\\demo', retainedBy: { mainView: 1 }, updatedAt: 1 },
      'session-sibling': { id: 'session-sibling', displayTitle: 'Current', cwd: 'D:\\ws\\demo', updatedAt: 2 },
      'session-other-ws': { id: 'session-other-ws', displayTitle: '别的工作区', cwd: 'D:\\ws\\other', updatedAt: 3 },
    },
    phase: 'ready',
  })
  fresh.plugin.apply(fake.ctx)

  await fresh.window.__dsm_test.ui.fork('session-current')
  await fresh.window.__dsm_test.settleTitles()
  const created = fake.events.find((event) => event.type === 'rpc' && event.endpoint === 'fork.childCreated')
  assert.ok(created, 'the Host title RPC must have been sent')
  assert.deepEqual(created.payload.knownTitles, ['Current'], 'other workspaces are excluded and duplicates collapse')
  fake.dispose()
})

test('fork flow: __dsm_test.fork returns {childId, defaultTitle} and does not open the child', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx({
    forkChildId: 'session-child',
    rpcCall: () => ({ ok: true, value: { defaultTitle: 'Current的子会话 2026-10-26 22:32:11' } }),
  })
  fresh.plugin.apply(fake.ctx)

  const result = await fresh.window.__dsm_test.fork('session-current')
  assert.deepEqual(result, { childId: 'session-child', defaultTitle: 'Current的子会话 2026-10-26 22:32:11' })
  assert.deepEqual(fake.calls.fork, [{ sessionId: 'session-current', increaseTitle: false }])
  assert.deepEqual(fake.calls.rename, [{ sessionId: 'session-child', title: 'Current的子会话 2026-10-26 22:32:11' }])
  assert.deepEqual(fake.calls.openSession, [], 'contract §3: the harness helper does not open the child')
  fake.dispose()
})

test('fork flow: Host RPC failure falls back to the local template (format + byte limit, no "(1)")', async () => {
  const fresh = loadClient()
  const longParent = '海狸浮生记的食物与水消耗调查'.repeat(4)
  const fake = createFakeCtx({
    forkChildId: 'session-child',
    rpcCall: (endpoint) => {
      if (endpoint === 'fork.childCreated') {
        const error = new Error('unknown endpoint')
        error.code = 'E_NOT_FOUND'
        throw error
      }
      return { ok: true, value: {} }
    },
  })
  fake.sessionsList.set({
    ids: ['session-current'],
    byId: {
      'session-current': {
        id: 'session-current',
        title: longParent,
        retainedBy: { mainView: 1 },
        updatedAt: 1,
      },
    },
    phase: 'ready',
  })
  fresh.plugin.apply(fake.ctx)

  const result = await fresh.window.__dsm_test.fork('session-current')
  assert.equal(result.childId, 'session-child')
  assert.match(result.defaultTitle, CHILD_TITLE_RE)
  assert.equal(result.defaultTitle.includes('(1)'), false)
  assert.ok(fresh.window.__dsm_model.utf8ByteLength(result.defaultTitle) <= 78)
  assert.ok(result.defaultTitle.startsWith('海狸浮生记'), 'parent title is kept before the timestamp suffix')
  assert.deepEqual(fake.calls.rename, [{ sessionId: 'session-child', title: result.defaultTitle }])
  fake.dispose()
})

test('fork flow: Host template is reused when fork.childCreated omits the default title', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx({
    forkChildId: 'session-child',
    rpcCall: () => ({ ok: true, value: { defaultTitle: '', template: '{parent} · {time}' } }),
  })
  fresh.plugin.apply(fake.ctx)

  const result = await fresh.window.__dsm_test.fork('session-current')
  assert.match(result.defaultTitle, /^Current · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  fake.dispose()
})

test('fork flow: falls back to sessions.manager.rename when ClientSessions has no rename()', async () => {
  const fresh = loadClient()
  const managerCalls = []
  const fake = createFakeCtx({
    forkChildId: 'session-child',
    rpcCall: () => ({ ok: true, value: { defaultTitle: 'Manager标题' } }),
  })
  // the shipped 0.2.1-rc.3 ClientSessions exposes manager.rename, not rename()
  delete fake.services.sessions.rename
  fake.services.sessions.manager = {
    rename: async (sessionId, title) => {
      managerCalls.push({ sessionId, title })
      return { ok: true, value: { title, seq: 1 } }
    },
  }
  fresh.plugin.apply(fake.ctx)

  const result = await fresh.window.__dsm_test.fork('session-current')
  assert.deepEqual(result, { childId: 'session-child', defaultTitle: 'Manager标题' })
  assert.deepEqual(managerCalls, [{ sessionId: 'session-child', title: 'Manager标题' }])
  fake.dispose()
})

test('__dsm_test.renameSession: native rename hook for manual-title acceptance', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const result = await fresh.window.__dsm_test.renameSession('session-child', '  手动标题XYZ  ')
  assert.deepEqual(result, { ok: true, sessionId: 'session-child', title: '手动标题XYZ' })
  assert.deepEqual(fake.calls.rename, [{ sessionId: 'session-child', title: '手动标题XYZ' }])
  await assert.rejects(fresh.window.__dsm_test.renameSession('', 'x'))
  fake.dispose()
})

test('fork flow: a failed rename never blocks the child open', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx({
    forkChildId: 'session-child',
    rename: () => ({ ok: false, error: { code: 'E_FORBIDDEN', message: 'nope', details: {} } }),
  })
  fresh.plugin.apply(fake.ctx)

  await fresh.window.__dsm_test.ui.fork('session-current')
  // The child is opened before the (failing) rename even runs.
  assert.deepEqual(fake.calls.openSession, ['session-child'])
  await fresh.window.__dsm_test.settleTitles()
  assert.equal(fake.calls.rename.length, 1)
  assert.deepEqual(fake.calls.openSession, ['session-child'])
  fake.dispose()
})

test('map.delta titleUpdates: applied through native rename (Host fallback path)', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx({
    rpcCall: (endpoint) => {
      if (endpoint === 'map.load') {
        return {
          ok: true,
          value: {
            revision: 1,
            workspaceKey: 'wk',
            workspace: { key: 'wk', root: 'D:\\ws\\demo', title: 'demo' },
            layout: { nodes: {}, parents: {}, viewport: null },
            knowledge: [],
            references: [],
            indexStatus: { running: false, scanned: 0, total: 0 },
            settings: null,
          },
        }
      }
      if (endpoint === 'map.delta') {
        return { ok: true, value: { revision: 2, titleUpdates: [{ sessionId: 'session-child', title: '自动生成的标题' }] } }
      }
      return { ok: true, value: {} }
    },
  })
  fresh.plugin.apply(fake.ctx)

  const ready = await fresh.window.__dsm_test.map.ready()
  assert.equal(ready.ok, true)
  await fresh.window.__dsm_test.map.pollDelta()
  assert.deepEqual(
    fake.calls.rename.filter((call) => call.sessionId === 'session-child'),
    [{ sessionId: 'session-child', title: '自动生成的标题' }],
  )
  fake.dispose()
})

// ---------------------------------------------------------------- continuation layout (B)
function continuationInput(references, sessions) {
  const rows = sessions ?? [
    sessionRow('session-old', { displayTitle: 'Old', updatedAt: 100 }),
    sessionRow('session-mid', { displayTitle: 'Mid', updatedAt: 200 }),
    sessionRow('session-new', { displayTitle: 'New', updatedAt: 300 }),
    sessionRow('session-solo', { displayTitle: 'Solo', updatedAt: 400 }),
  ]
  return {
    sessions: rows,
    workspace: { workspaceId: 'w1', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) },
    archivedSessionIds: [],
    knowledge: [],
    references,
    options: { showSubagents: false, showArchived: true },
  }
}

test('B layout: reference chains extend right while edges stay reference (no fork)', () => {
  const graph = model.buildGraph(
    continuationInput([
      { fromSessionId: 'session-mid', toKind: 'session', toId: 'session-old', firstSeenAt: 10 },
      { fromSessionId: 'session-new', toKind: 'session', toId: 'session-mid', firstSeenAt: 20 },
    ]),
  )
  assert.ok(edgeByKind(graph, 'reference', 'session:session-mid', 'session:session-old'))
  assert.ok(edgeByKind(graph, 'reference', 'session:session-new', 'session:session-mid'))
  assert.equal(edgeByKind(graph, 'fork', 'session:session-old', 'session:session-mid'), undefined)
  assert.equal(graph.parentOf.get('session:session-mid'), 'root')
  assert.equal(graph.parentOf.get('session:session-new'), 'root')
  assert.deepEqual(graph.layoutRoots, ['root'])
  assert.equal(graph.continuationParent.get('session:session-mid'), 'session:session-old')
  assert.equal(graph.continuationParent.get('session:session-new'), 'session:session-mid')
  const { positions } = model.computeLayout(graph, {})
  const gap = model.constants.GAP_X
  assert.equal(positions.root.x, 0)
  assert.equal(positions['session:session-old'].x, gap)
  assert.equal(positions['session:session-mid'].x, gap * 2)
  assert.equal(positions['session:session-new'].x, gap * 3)
  assert.equal(positions['session:session-solo'].x, gap)
  assert.equal(positions['session:session-mid'].y, positions['session:session-old'].y)
  assert.equal(positions['session:session-new'].y, positions['session:session-old'].y)
})
test('B layout: fork hierarchy wins over a reference chain', () => {
  const rows = [
    sessionRow('session-parent', { displayTitle: 'Parent', updatedAt: 100 }),
    sessionRow('session-child', { displayTitle: 'Child', parentId: 'session-parent', updatedAt: 200 }),
    sessionRow('session-other', { displayTitle: 'Other', updatedAt: 300 }),
  ]
  const graph = model.buildGraph(
    continuationInput(
      [{ fromSessionId: 'session-child', toKind: 'session', toId: 'session-other', firstSeenAt: 10 }],
      rows,
    ),
  )
  assert.equal(graph.continuationParent.has('session:session-child'), false)
  assert.deepEqual(graph.layoutRoots, ['root'])
  const { positions } = model.computeLayout(graph, {})
  const gap = model.constants.GAP_X
  assert.equal(positions['session:session-parent'].x, gap)
  assert.equal(positions['session:session-child'].x, gap * 2)
  assert.equal(positions['session:session-other'].x, gap)
})
test('B layout: only the earliest citation becomes the continuation parent', () => {
  const graph = model.buildGraph(
    continuationInput([
      { fromSessionId: 'session-new', toKind: 'session', toId: 'session-mid', firstSeenAt: 50 },
      { fromSessionId: 'session-new', toKind: 'session', toId: 'session-old', firstSeenAt: 10 },
    ]),
  )
  assert.equal(graph.continuationParent.get('session:session-new'), 'session:session-old')
})

test('B layout: citation cycles are skipped and layout terminates', () => {
  const graph = model.buildGraph(
    continuationInput([
      { fromSessionId: 'session-old', toKind: 'session', toId: 'session-mid', firstSeenAt: 10 },
      { fromSessionId: 'session-mid', toKind: 'session', toId: 'session-old', firstSeenAt: 20 },
    ]),
  )
  assert.equal(graph.continuationParent.size, 1)
  assert.deepEqual(graph.layoutRoots, ['root'])
  const { positions } = model.computeLayout(graph, {})
  assert.ok(Number.isFinite(positions['session:session-old'].x))
  assert.ok(Number.isFinite(positions['session:session-mid'].x))
  assert.notEqual(positions['session:session-old'].x, positions['session:session-mid'].x)
})
test('B layout: knowledge references never chain sessions', () => {
  const rows = [
    sessionRow('session-a', { displayTitle: 'A', updatedAt: 100 }),
    sessionRow('session-b', { displayTitle: 'B', updatedAt: 200 }),
  ]
  const graph = model.buildGraph({
    ...continuationInput([], rows),
    knowledge: [{ id: 'kn_1', title: 'Doc', path: 'session-map-knowledge/doc.md', source: { kind: 'session', id: 'session-a' } }],
    references: [{ fromSessionId: 'session-b', toKind: 'knowledge', toId: 'kn_1', firstSeenAt: 10 }],
  })
  assert.equal(graph.continuationParent.size, 0)
  assert.deepEqual(graph.layoutRoots, ['root'])
  const { positions } = model.computeLayout(graph, {})
  assert.equal(positions['session:session-b'].x, model.constants.GAP_X)
})


// ---------------------------------------------------------------- C: visible root + manual attach
function cGraphInput({ sessions, parents, knowledge = [], references = [] }) {
  return {
    sessions,
    workspace: { workspaceId: 'w1', path: ROOT, title: 'demo', sessionIds: sessions.map((row) => row.id) },
    archivedSessionIds: [],
    knowledge,
    references,
    layout: { parents: parents ?? {} },
    options: { showSubagents: false, showArchived: true },
  }
}

test('session status: pending questions are "waiting", approvals are not', () => {
  const snapshot = new Map([
    ['s-question', { running: true, pendingInteraction: { kind: 'question' } }],
    ['s-plan-review', { running: false, pendingInteraction: { kind: 'plan-review' } }],
    ['s-approval', { running: true, pendingInteraction: { kind: 'approval' } }],
    ['s-running', { running: true }],
    ['s-idle', { running: false }],
  ])
  const waiting = model.waitingSessionIdSet(snapshot)
  assert.deepEqual([...waiting].sort(), ['s-plan-review', 's-question'])
  assert.equal(model.sessionStateOf(waiting, 's-question', false), 'waiting')
  assert.equal(model.sessionStateOf(waiting, 's-plan-review', true), 'waiting')
  assert.equal(model.sessionStateOf(waiting, 's-approval', true), 'running')
  assert.equal(model.sessionStateOf(waiting, 's-running', true), 'running')
  assert.equal(model.sessionStateOf(waiting, 's-idle', false), 'idle')
  assert.deepEqual([...model.waitingSessionIdSet(undefined)], [])
})

// ------------------------------------------------- map card status badges (2026-11-29)
test('map badges: 待回答 > 运行中 > 待阅读, at most one per card', () => {
  // waiting (question / plan review) wins over everything
  assert.equal(model.mapCardStateBadge({ running: true, pendingInteraction: { kind: 'question' } }, true), 'waiting')
  assert.equal(model.mapCardStateBadge({ running: false, pendingInteraction: { kind: 'plan-review' } }, true), 'waiting')
  // a tool approval keeps its native 等待审批 dot: no 「待回答」 pill
  assert.equal(model.mapCardStateBadge({ running: true, pendingInteraction: { kind: 'approval' } }, false), 'running')
  // running beats unread (defensive: unread is only written at turn end)
  assert.equal(model.mapCardStateBadge({ running: true }, true), 'running')
  // finished + unread
  assert.equal(model.mapCardStateBadge({ running: false }, true), 'unread')
  // finished + read, and the empty/no-store shapes
  assert.equal(model.mapCardStateBadge({ running: false }, false), null)
  assert.equal(model.mapCardStateBadge(undefined, false), null)
  assert.equal(model.mapCardStateBadge({}, undefined), null)
  // every badge has a label + tooltip i18n key in both dictionaries
  for (const key of ['waiting', 'running', 'unread']) {
    const meta = model.mapBadgeMeta[key]
    assert.ok(meta, `missing badge meta: ${key}`)
    assert.equal(typeof meta.label, 'string')
    assert.equal(typeof meta.title, 'string')
  }
})

test('map badges: rendered as a pill next to 当前, wired to live status', () => {
  // card head renders 当前 then the state pill (same shape as the current tag)
  assert.ok(CLIENT_CODE.includes("className: 'dsm-card-current-tag'"))
  assert.ok(CLIENT_CODE.includes('className: `dsm-card-badge is-${stateBadge}`'))
  assert.ok(CLIENT_CODE.includes("'data-dsm-badge': stateBadge"))
  assert.ok(CLIENT_CODE.includes("'data-dsm-state-badge': stateBadge"))
  // the badge is derived from the live sessionStatus snapshot + our unread model,
  // so it re-renders together with the status dot (no separate polling)
  assert.ok(CLIENT_CODE.includes('const stateBadge = node.kind === \'session\' ? mapCardStateBadge(statusEntry, Boolean(unreadEntry)) : null'))
  assert.ok(CLIENT_CODE.includes('.dsm-card-badge.is-waiting{background:var(--dsw-static-amber-500,#f59e0b)'))
  assert.ok(CLIENT_CODE.includes('.dsm-card-badge.is-running{background:var(--dsw-alias-state-success-primary,#2f9e63)'))
  assert.ok(CLIENT_CODE.includes('.dsm-card-badge.is-unread{'))
})

// ---------------------------------------------------------------- native status indicator
test('status visual: native priority warning > ongoing > unread(done) > idle', () => {
  const warnings = [
    ['question', 'statusWaitingAnswer', '等待回答', 'Waiting for answer'],
    ['plan-review', 'statusPlanReview', '计划待审', 'Plan awaiting review'],
    ['approval', 'statusWaitingApproval', '等待审批', 'Waiting for approval'],
  ]
  for (const [kind, labelKey, labelZh, labelEn] of warnings) {
    // a pending interaction beats running + unread
    assert.deepEqual(
      model.sessionStatusVisual({ running: true, completionUnread: true, pendingInteraction: { kind } }, { unread: true }),
      { state: 'warning', labelKey, labelZh, labelEn },
    )
    // warning wins even when the agent is not running
    assert.equal(model.sessionStatusVisual({ running: false, pendingInteraction: { kind } }).state, 'warning')
  }
  // unknown pending kinds still block the agent → generic waiting warning
  assert.deepEqual(model.sessionStatusVisual({ pendingInteraction: { kind: 'permission' } }), {
    state: 'warning',
    labelKey: 'statusWaitingAnswer',
    labelZh: '等待回答',
    labelEn: 'Waiting for answer',
  })
  // running beats unread(done)
  assert.deepEqual(model.sessionStatusVisual({ running: true }, { unread: true }), {
    state: 'ongoing',
    labelKey: 'statusOngoing',
    labelZh: '进行中',
    labelEn: 'Running',
  })
})

test('status visual: done comes from OUR unread only — never from native completionUnread', () => {
  // sidecar unread (unreadEntry) → done/已完成 (待读)
  assert.deepEqual(model.sessionStatusVisual({ running: false }, { unread: true }), {
    state: 'done',
    labelKey: 'statusDone',
    labelZh: '已完成',
    labelEn: 'Completed',
  })
  // completionUnread alone must NOT paint the green dot (design decision: 「全部已读」
  // clears only our sidecar, native completionUnread would leave a stale dot)
  assert.equal(model.sessionStatusVisual({ running: false, completionUnread: true }).state, 'idle')
  assert.equal(model.sessionStatusVisual({ running: false, completionUnread: true }).labelZh, '空闲')
  assert.equal(model.statusIndicatorOf({ running: false, completionUnread: true }), null)
  // both true → still done (unread drives it)
  assert.equal(model.sessionStatusVisual({ running: false, completionUnread: true }, { unread: true }).state, 'done')
  // explicit unread=false is idle too
  assert.equal(model.sessionStatusVisual({ running: false, completionUnread: true }, { unread: false }).state, 'idle')
})

test('status indicator: idle hidden by default; ongoing → spinner; warning/done → native dot', () => {
  assert.equal(model.statusIndicatorOf(undefined), null)
  assert.equal(model.statusIndicatorOf({}), null)
  assert.equal(model.statusIndicatorOf({ running: false }), null)
  assert.equal(model.statusIndicatorOf({ running: false }, { unread: false }), null)
  assert.deepEqual(model.statusIndicatorOf({ running: true }), {
    state: 'ongoing',
    labelKey: 'statusOngoing',
    labelZh: '进行中',
    labelEn: 'Running',
    marker: 'spinner',
  })
  assert.deepEqual(model.statusIndicatorOf({ pendingInteraction: { kind: 'approval' } }), {
    state: 'warning',
    labelKey: 'statusWaitingApproval',
    labelZh: '等待审批',
    labelEn: 'Waiting for approval',
    marker: 'dot',
  })
  const done = model.statusIndicatorOf({ running: false }, { unread: true })
  assert.equal(done.state, 'done')
  assert.equal(done.marker, 'dot', 'done uses the 10px dot, not the spinner')
  // every non-idle state in the native table has both native labels
  const states = new Set(Object.values(model.statusVisuals).map((visual) => visual.state))
  assert.deepEqual([...states].sort(), ['done', 'idle', 'ongoing', 'warning'])
  for (const [key, visual] of Object.entries(model.statusVisuals)) {
    assert.equal(typeof visual.zh, 'string', `${key}.zh`)
    assert.equal(typeof visual.en, 'string', `${key}.en`)
  }
})

test('status indicator: tree opts into the legacy grey idle dot, map cards keep idle hidden', () => {
  // Default render decision (map card call): idle → nothing at all.
  assert.equal(model.statusIndicatorOf({ running: false }), null)
  assert.equal(model.statusIndicatorOf({ running: false, completionUnread: true }), null)
  assert.equal(model.statusIndicatorOf({ running: false }, { unread: false }), null)
  // Sidebar tree call opts in: idle → the legacy neutral dot (still `state: 'idle'`,
  // so the semantic `data-dsm-status` domain stays ongoing/warning/done).
  assert.deepEqual(model.statusIndicatorOf({ running: false }, { idleDot: true }), {
    state: 'idle',
    labelKey: 'statusIdle',
    labelZh: '空闲',
    labelEn: 'Idle',
    marker: 'dot',
    idle: true,
  })
  assert.equal(model.statusIndicatorOf({ running: false, completionUnread: true }, { idleDot: true }).idle, true)
  // idle never outranks the three visual states, even with the tree opt-in
  assert.equal(model.statusIndicatorOf({ running: true }, { idleDot: true }).state, 'ongoing')
  assert.equal(model.statusIndicatorOf({ pendingInteraction: { kind: 'question' } }, { idleDot: true }).state, 'warning')
  assert.equal(model.statusIndicatorOf({ running: false }, { unread: true, idleDot: true }).state, 'done')

  // Wiring: exactly the tree row passes idleDot: true; the map card head does not.
  assert.ok(
    CLIENT_CODE.includes('renderStatusIndicator(t, statusEntry, { unread: Boolean(unreadEntry), idleDot: true })'),
    'sidebar tree row opts into the idle grey dot',
  )
  assert.ok(
    CLIENT_CODE.includes('renderStatusIndicator(t, statusEntry, { unread: Boolean(unreadEntry) })'),
    'map card keeps the native idle-hidden behaviour',
  )
  // CSS: old solid 6px grey dot in the existing 14px slot, ::after suppressed.
  assert.ok(
    CLIENT_CODE.includes('.dsm-status-dot.is-idle{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#a5acb8)'),
    'idle dot is the legacy 6px tertiary-grey dot',
  )
  assert.ok(CLIENT_CODE.includes('.dsm-status-dot.is-idle::after{display:none}'), 'idle dot does not reuse the 10px ::after dot')
  assert.ok(CLIENT_CODE.includes("'data-dsm-idle-dot'"), 'idle dot carries the test/tuning hook attribute')
  // Status domain unchanged + the native idle token still feeds the empty slot fallback.
  assert.equal(CLIENT_CODE.includes("'data-dsm-status': 'idle'"), false)
  assert.ok(CLIENT_CODE.includes('--dsw-alias-state-idle-primary'))
})

test('unread map card: the whole card gets a translucent green wash (v0.7)', () => {
  // Cards only render above OVERVIEW_ZOOM, so the card-level unread visual is a whole-card
  // translucent green tint (the 10px 「已完成/待读」 dot stays as the state marker).
  const rules = [...CLIENT_CODE.matchAll(/\.dsm-card\[data-dsm-unread="1"\][^{]*\{[^}]*\}/g)].map((hit) => hit[0])
  assert.equal(rules.length, 3, 'base + hover + kind-chip rules')
  const base = rules[0]
  assert.ok(/^\.dsm-card\[data-dsm-unread="1"\]\{/.test(base), 'base rule targets unread session cards')
  assert.ok(base.includes('background:color-mix('), 'the wash is a color-mix over the card surface')
  assert.ok(base.includes('--dsw-alias-state-success-primary'), 'uses the native success token (same green as the dot)')
  assert.ok(base.includes('14%'), 'translucent (14% tint), not a solid green card')
  assert.ok(base.includes('--dsw-alias-bg-layer-1'), 'tints the normal card background instead of replacing it')
  assert.ok(base.includes('border-color:color-mix('), 'the border follows the same green')
  const hover = rules.find((rule) => rule.includes(':hover'))
  assert.ok(hover && hover.includes('--dsw-alias-state-success-primary'), 'hover keeps the green border/tint')
  const kindChip = rules.find((rule) => rule.includes('.dsm-card-kind'))
  assert.ok(kindChip && kindChip.includes('--dsw-alias-state-success-primary'), 'the kind chip is tinted with it')
  // Only session cards can be unread: root / knowledge cards never get the wash.
  assert.ok(CLIENT_CODE.includes("node.kind === 'session' && unreadIds.has(node.id)"), 'data-dsm-unread is session-only')
  // The zoomed-out dot LOD is untouched: unread still renders the plain green dot.
  assert.deepEqual(model.overviewSessionVisual({ running: false }, { unread: true }), {
    state: 'done',
    marker: 'dot',
    colorKey: 'success',
    radius: model.constants.OVERVIEW_SESSION_STATE_RADIUS,
  })
})


test('status visual: red unread dots are gone, data-dsm-unread semantics stay', () => {
  // No red dot markers are rendered anymore (merged into the green 已完成 dot)…
  assert.equal(CLIENT_CODE.includes('data-dsm-unread-dot'), false, 'no [data-dsm-unread-dot] marker')
  assert.equal(CLIENT_CODE.includes("'dsm-unread-dot'"), false, 'no row .dsm-unread-dot')
  assert.equal(CLIENT_CODE.includes("'dsm-card-unread-dot'"), false, 'no card .dsm-card-unread-dot')
  assert.equal(CLIENT_CODE.includes('.dsm-unread-dot{'), false)
  assert.equal(CLIENT_CODE.includes('.dsm-card-unread-dot{'), false)
  // …while the unread semantics (acceptance contract §8.3) are preserved.
  assert.ok(CLIENT_CODE.includes("'data-dsm-unread': '1'"), 'rows/cards keep data-dsm-unread="1"')
  assert.ok(CLIENT_CODE.includes("'data-dsm-unread-at'"), 'rows/cards keep data-dsm-unread-at')
  assert.ok(CLIENT_CODE.includes('dsm-entry-badge'), 'entry badge untouched')
  assert.ok(CLIENT_CODE.includes("'data-dsm-action': 'filter-unread'"), 'unread filter untouched')
  assert.ok(CLIENT_CODE.includes("'data-dsm-action': 'mark-all-read'"), 'mark-all-read untouched')
  // …and the native status indicator + its data attributes are the new visuals.
  assert.ok(CLIENT_CODE.includes('dsm-status-spinner'))
  assert.ok(CLIENT_CODE.includes('dsm-status-dot'))
  assert.ok(CLIENT_CODE.includes("'data-dsm-status': info.state"))
  assert.ok(CLIENT_CODE.includes('@keyframes dsm-status-spin'))
  assert.ok(CLIENT_CODE.includes('@keyframes dsm-status-dash'))
  assert.ok(CLIENT_CODE.includes('--dsw-alias-state-warn-primary'))
  assert.ok(CLIENT_CODE.includes('--dsw-alias-state-success-primary'))
  assert.ok(CLIENT_CODE.includes('--dsw-alias-state-idle-primary'))
})

test('session status: buildGraph marks waiting sessions for the map card dot', () => {
  const graph = model.buildGraph({
    ...cGraphInput({
      sessions: [
        sessionRow('session-a', { displayTitle: 'A', updatedAt: 1 }),
        sessionRow('session-b', { displayTitle: 'B', updatedAt: 2 }),
      ],
    }),
    waitingSessionIds: new Set(['session-b']),
  })
  assert.equal(graph.byKey.get('session:session-a').waiting, false)
  assert.equal(graph.byKey.get('session:session-b').waiting, true)
})

test('C layout: visible workspace root card, blank sessions hidden, gray parent edges', () => {
  const graph = model.buildGraph(
    cGraphInput({
      sessions: [
        sessionRow('session-a', { displayTitle: 'A', updatedAt: 1 }),
        sessionRow('session-blank', { displayTitle: 'default-workspace', blank: true, updatedAt: 2 }),
      ],
    }),
  )
  assert.equal(graph.nodes[0].key, 'root')
  assert.equal(graph.nodes[0].kind, 'root')
  assert.equal(graph.nodes[0].title, 'demo')
  assert.equal(graph.byKey.has('session:session-blank'), false, 'blank sessions are not map content')
  assert.deepEqual(graph.roots, ['root'])
  assert.ok(edgeByKind(graph, 'root', 'root', 'session:session-a'))
  const { positions } = model.computeLayout(graph, {})
  assert.equal(positions.root.x, 0)
  assert.equal(positions['session:session-a'].x, model.constants.GAP_X)

  // the current blank session is the exception: it is present so the map can open
  // centred on it, and it gets a readable label instead of the raw display title
  const input = cGraphInput({
    sessions: [
      sessionRow('session-a', { displayTitle: 'A', updatedAt: 1 }),
      sessionRow('session-blank', { displayTitle: 'default-workspace', blank: true, updatedAt: 2 }),
    ],
  })
  const withCurrent = model.buildGraph({ ...input, currentSessionId: 'session-blank', blankSessionLabel: '新会话' })
  assert.ok(withCurrent.byKey.has('session:session-blank'))
  assert.equal(withCurrent.byKey.get('session:session-blank').title, '新会话')
  assert.ok(edgeByKind(withCurrent, 'root', 'root', 'session:session-blank'))
})

test('C layout: manual attach makes a top-level node a child (sibling of native children)', () => {
  const graph = model.buildGraph(
    cGraphInput({
      sessions: [
        sessionRow('session-a', { displayTitle: 'A', updatedAt: 1 }),
        sessionRow('session-b', { displayTitle: 'B', updatedAt: 2 }),
        sessionRow('session-c', { displayTitle: 'C', parentId: 'session-b', updatedAt: 3 }),
      ],
      parents: { 'session:session-a': 'session:session-b' },
    }),
  )
  assert.equal(graph.manualParent.get('session:session-a'), 'session:session-b')
  assert.ok(edgeByKind(graph, 'manual', 'session:session-b', 'session:session-a'))
  assert.equal(graph.parentOf.get('session:session-a'), 'session:session-b')
  const { positions } = model.computeLayout(graph, {})
  const gap = model.constants.GAP_X
  assert.equal(positions['session:session-b'].x, gap)
  assert.equal(positions['session:session-a'].x, gap * 2)
  assert.equal(positions['session:session-c'].x, gap * 2)
  assert.notEqual(positions['session:session-a'].y, positions['session:session-c'].y)
  assert.equal(positions.root.x, 0)
})

test('C layout: native fork parent wins over a manual attach', () => {
  const graph = model.buildGraph(
    cGraphInput({
      sessions: [
        sessionRow('session-a', { displayTitle: 'A', updatedAt: 1 }),
        sessionRow('session-b', { displayTitle: 'B', parentId: 'session-a', updatedAt: 2 }),
        sessionRow('session-c', { displayTitle: 'C', updatedAt: 3 }),
      ],
      parents: { 'session:session-b': 'session:session-c' },
    }),
  )
  assert.equal(graph.manualParent.size, 0)
  assert.equal(edgeByKind(graph, 'fork', 'session:session-a', 'session:session-b') !== undefined, true)
  assert.equal(graph.parentOf.get('session:session-b'), 'session:session-a')
})

test('C layout: a manual parent can be re-pointed to another node', () => {
  const make = (parents) =>
    model.buildGraph(
      cGraphInput({
        sessions: [
          sessionRow('session-a', { displayTitle: 'A', updatedAt: 1 }),
          sessionRow('session-b', { displayTitle: 'B', updatedAt: 2 }),
          sessionRow('session-c', { displayTitle: 'C', updatedAt: 3 }),
        ],
        parents,
      }),
    )
  const underB = make({ 'session:session-a': 'session:session-b' })
  assert.equal(underB.parentOf.get('session:session-a'), 'session:session-b')
  const posB = model.computeLayout(underB, {}).positions
  assert.equal(posB['session:session-a'].x, model.constants.GAP_X * 2)

  const underC = make({ 'session:session-a': 'session:session-c' })
  assert.equal(underC.parentOf.get('session:session-a'), 'session:session-c')
  assert.equal(underC.manualParent.get('session:session-a'), 'session:session-c')
  const posC = model.computeLayout(underC, {}).positions
  assert.equal(posC['session:session-a'].x, model.constants.GAP_X * 2)
  assert.equal(posC['session:session-b'].x, model.constants.GAP_X)

  // detach: back under the workspace root
  const detached = make({})
  assert.deepEqual(detached.manualParent.size, 0)
  assert.equal(detached.parentOf.get('session:session-a'), 'root')
  assert.equal(model.computeLayout(detached, {}).positions['session:session-a'].x, model.constants.GAP_X)
})

test('C layout: manual attach cycles are skipped and layout terminates', () => {
  const graph = model.buildGraph(
    cGraphInput({
      sessions: [
        sessionRow('session-a', { displayTitle: 'A', updatedAt: 1 }),
        sessionRow('session-b', { displayTitle: 'B', updatedAt: 2 }),
      ],
      parents: { 'session:session-a': 'session:session-b', 'session:session-b': 'session:session-a' },
    }),
  )
  assert.equal(graph.manualParent.size, 1)
  const { positions } = model.computeLayout(graph, {})
  assert.ok(Number.isFinite(positions['session:session-a'].x))
  assert.ok(Number.isFinite(positions['session:session-b'].x))
})


// ---------------------------------------------------------------- overview LOD (dots + titles)
function overviewNodesInput(specs) {
  return specs.map(([key, kind, title]) => ({ key, kind, title }))
}

function labelRect(label, width, height = 13) {
  if (label.align === 'left') {
    return { x: label.x, y: label.y - height / 2, w: width, h: height }
  }
  return { x: label.x - width / 2, y: label.baseline === 'bottom' ? label.y - height : label.y, w: width, h: height }
}

function rectsOverlapTest(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

test('overview LOD: label anchors are right -> above -> below', () => {
  const [right, above, below] = model.overviewLabelCandidates(100, 100, 5, 80)
  assert.equal(right.placement, 'right')
  assert.equal(right.x, 100 + 5 + model.constants.OVERVIEW_LABEL_GAP)
  assert.equal(right.y, 100)
  assert.equal(right.align, 'left')
  assert.equal(right.baseline, 'middle')

  assert.equal(above.placement, 'above')
  assert.equal(above.y, 100 - 5 - model.constants.OVERVIEW_LABEL_GAP)
  assert.equal(above.align, 'center')
  assert.equal(above.baseline, 'bottom')

  assert.equal(below.placement, 'below')
  assert.equal(below.y, 100 + 5 + model.constants.OVERVIEW_LABEL_GAP)
  assert.equal(below.align, 'center')
  assert.equal(below.baseline, 'top')
})

test('overview LOD: children claim the right anchor first, parents fall back', () => {
  const nodes = overviewNodesInput([
    ['root', 'root', 'WS'],
    ['parent', 'session', 'P'],
    ['child', 'session', 'C'],
  ])
  const positions = { root: { x: 0, y: 0 }, parent: { x: 0, y: 0 }, child: { x: 0, y: 0 } }
  const depths = new Map([
    ['root', 0],
    ['parent', 1],
    ['child', 2],
  ])
  const frame = model.computeOverviewFrame({
    nodes,
    positions,
    depths,
    view: { x: 0, y: 0, zoom: 1 },
    size: { w: 800, h: 600 },
    measure: (text) => text.length * 7,
  })
  assert.equal(frame.labels.length, 3)
  const byKey = new Map(frame.labels.map((label) => [label.key, label]))
  assert.equal(byKey.get('child').placement, 'right')
  assert.notEqual(byKey.get('parent').placement, 'right')
  assert.notEqual(byKey.get('root').placement, 'right')
  // no two labels overlap
  const rects = frame.labels.map((label) => labelRect(label, label.text.length * 7))
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      assert.equal(rectsOverlapTest(rects[i], rects[j]), false, `label ${frame.labels[i].key} overlaps ${frame.labels[j].key}`)
    }
  }
})

test('overview LOD: titles stay visible for deep nodes and never leave the canvas', () => {
  const nodes = overviewNodesInput([
    ['deep', 'session', 'A very deep node title'],
    ['right-edge', 'session', 'Edge node'],
  ])
  const positions = { deep: { x: 0, y: 0 }, 'right-edge': { x: 690, y: 0 } }
  const depths = new Map([
    ['deep', 9],
    ['right-edge', 3],
  ])
  const frame = model.computeOverviewFrame({
    nodes,
    positions,
    depths,
    view: { x: 0, y: 0, zoom: 1 },
    size: { w: 800, h: 600 },
    measure: (text) => text.length * 7,
  })
  assert.equal(frame.labels.length, 2, 'deep nodes get labels too (no depth gate)')
  const edgeLabel = frame.labels.find((label) => label.key === 'right-edge')
  assert.notEqual(edgeLabel.placement, 'right', 'right anchor is rejected near the right canvas edge')
  for (const label of frame.labels) {
    const rect = labelRect(label, label.text.length * 7)
    assert.ok(rect.x >= 2 && rect.y >= 2)
    assert.ok(rect.x + rect.w <= 798 && rect.y + rect.h <= 598)
  }
})

test('overview LOD: edges connect dot centres, inset by the dot radii', () => {
  const segment = model.overviewEdgeSegment({ x: 0, y: 0 }, { x: 100, y: 0 }, 5, 6)
  assert.ok(segment.start.x > 0 && segment.start.x <= 8, 'start leaves the source dot')
  assert.ok(segment.end.x < 100 && segment.end.x >= 92, 'end stops at the target dot')
  assert.equal(segment.start.y, 0)
  assert.equal(segment.end.y, 0)

  const touching = model.overviewEdgeSegment({ x: 0, y: 0 }, { x: 5, y: 0 }, 5, 6)
  assert.deepEqual(touching.start, { x: 0, y: 0 })
  assert.deepEqual(touching.end, { x: 5, y: 0 })

  assert.ok(model.overviewRadiusOf({ kind: 'root' }) > model.overviewRadiusOf({ kind: 'session' }))
  assert.ok(model.overviewRadiusOf({ kind: 'knowledge' }) < model.overviewRadiusOf({ kind: 'session' }))
})

// ---------------------------------------------------------------- overview session status dots
test('overview status: session dot uses the tree state language (idle/ongoing/done/warning)', () => {
  const visual = model.overviewSessionVisual
  assert.equal(typeof visual, 'function', '__dsm_model.overviewSessionVisual')

  // idle → the pre-existing grey dot (4.5px radius, tertiary label token)
  assert.deepEqual(visual({ running: false }), {
    state: 'idle',
    marker: 'dot',
    colorKey: 'idle',
    radius: model.constants.OVERVIEW_DOT_RADIUS,
  })
  assert.equal(visual(undefined).state, 'idle')

  // ongoing → the native 14px spinner (DOM overlay); the canvas draws no dot
  assert.deepEqual(visual({ running: true }), { state: 'ongoing', marker: 'spinner', colorKey: null, radius: 0 })

  // done (待读) is driven by OUR sidecar unread — never by native completionUnread
  assert.deepEqual(visual({ running: false }, { unread: true }), {
    state: 'done',
    marker: 'dot',
    colorKey: 'success',
    radius: 5,
  })
  assert.equal(visual({ running: false, completionUnread: true }).state, 'idle')

  // warning for every pendingInteraction kind (known ones + unknown still blocks)
  for (const kind of ['approval', 'plan-review', 'question', 'permission']) {
    assert.deepEqual(visual({ pendingInteraction: { kind } }), {
      state: 'warning',
      marker: 'dot',
      colorKey: 'warn',
      radius: 5,
    })
  }
  // 10px tree dots → 5px overview radius (idle keeps 4.5px)
  assert.equal(model.constants.OVERVIEW_SESSION_STATE_RADIUS, 5)
})

test('overview status: warning > ongoing > done > idle priority (same as the tree)', () => {
  const visual = model.overviewSessionVisual
  for (const kind of ['approval', 'plan-review', 'question']) {
    // a pending interaction beats running + 待读, running or not
    assert.equal(visual({ running: true, pendingInteraction: { kind } }, { unread: true }).state, 'warning')
    assert.equal(visual({ running: false, pendingInteraction: { kind } }, { unread: true }).state, 'warning')
  }
  // running beats 待读
  assert.equal(visual({ running: true }, { unread: true }).state, 'ongoing')
  assert.equal(visual({ running: true, completionUnread: true }, { unread: true }).state, 'ongoing')
  // exactly the four native states, each with the right marker
  const states = [
    visual({}),
    visual({ running: true }),
    visual({}, { unread: true }),
    visual({ pendingInteraction: { kind: 'approval' } }),
  ]
  assert.deepEqual(states.map((state) => state.state), ['idle', 'ongoing', 'done', 'warning'])
  assert.ok(states.every((state) => (state.marker === 'dot') === (state.state !== 'ongoing')))
  assert.ok(states.every((state) => (state.marker === 'spinner' ? state.colorKey === null : state.colorKey !== null)))
})

test('overview status: canvas colours + spinner overlay wiring', () => {
  // canvas colour tokens with tree-matching fallbacks (#22c55e / #f59e0b / #81858c)
  assert.ok(CLIENT_CODE.includes("success: read('--dsw-alias-state-success-primary', '#22c55e')"))
  assert.ok(CLIENT_CODE.includes("warn: read('--dsw-alias-state-warn-primary', '#f59e0b')"))
  assert.ok(CLIENT_CODE.includes("idle: read('--dsw-alias-label-tertiary', '#81858c')"))
  // overlay layer + running spinner DOM hooks used by the E2E acceptance
  assert.ok(CLIENT_CODE.includes("'data-dsm-overview-spinners': ''"), 'overlay layer attribute')
  assert.ok(CLIENT_CODE.includes("element.setAttribute('data-dsm-overview-spinner', '')"), 'per-session spinner attribute')
  assert.ok(CLIENT_CODE.includes("element.setAttribute('data-dsm-session-id', item.sessionId)"), 'session id on the overlay spinner')
  assert.ok(CLIENT_CODE.includes('.dsm-overview-spinners{position:absolute;inset:0;pointer-events:none;z-index:2}'))
  assert.ok(CLIENT_CODE.includes('.dsm-overview-spinner.is-archived{opacity:.55}'))
  // the overlay reuses the native 14px SVG spinner + its existing CSS animation
  assert.ok(CLIENT_CODE.includes('OVERVIEW_SPINNER_HTML'))
  assert.ok(CLIENT_CODE.includes('class="dsm-status-spinner" data-dsm-status="ongoing" data-state="ongoing" width="14" height="14"'))
  assert.ok(CLIENT_CODE.includes('dsm-status-motion'), 'spinner animation group reused')
  assert.ok(CLIENT_CODE.includes('@keyframes dsm-status-spin'), 'native spin keyframes reused')
  // drawNow feeds the overlay and clears it outside overview (card mode untouched)
  assert.ok(CLIENT_CODE.includes('syncOverviewSpinners(spinnerItems)'))
  assert.ok(CLIENT_CODE.includes('syncOverviewSpinners([])'))
  assert.ok(CLIENT_CODE.includes('overviewSessionVisual(statusEntry, { unread: unreadIds.has(dot.node.id) })'))
  assert.ok(CLIENT_CODE.includes('colors[visual.colorKey]'), 'canvas dot fill comes from the status colour key')
  // archived / root / knowledge keep their existing styling (statuses are session-only)
  assert.ok(CLIENT_CODE.includes('g.fillStyle = colors.brand'))
  assert.ok(CLIENT_CODE.includes('g.fillStyle = colors.muted'))
  assert.ok(CLIENT_CODE.includes('g.globalAlpha = 0.55'))
})

test('overview status: map page renders the spinner overlay layer between canvas and world', () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  fresh.window.__dsm_test.ui.setPrefs({ hintShown: true })
  const mapPage = fake.components.get('main#session-map')
  assert.equal(typeof mapPage, 'function', 'map page registered')

  const page = mapPage()
  const canvas = findElement(page, (el) => el.props?.['data-dsm-map-canvas'] !== undefined)
  assert.ok(canvas, 'map canvas container rendered')
  const classNames = (canvas.children ?? []).filter(Boolean).map((child) => child.props?.className)
  assert.equal(classNames[0], 'dsm-map-edges', 'canvas edge layer first')
  assert.equal(classNames[1], 'dsm-overview-spinners', 'spinner overlay layer right after the canvas')
  assert.equal(classNames[2], 'dsm-world', 'card world follows the overlay')

  const layer = canvas.children.filter(Boolean)[1]
  assert.equal(layer.type, 'div')
  assert.equal(layer.props['data-dsm-overview-spinners'], '')
  assert.equal(layer.props['aria-hidden'], 'true')
  assert.ok(layer.props.ref, 'overlay ref wired for drawNow')
  // card mode: the overlay is empty and never replaces the card path
  assert.deepEqual(layer.children ?? [], [], 'no spinner children before the first overview draw')
  fake.dispose()
})

// ---------------------------------------------------------------- unread (v0.2)
function unreadRow(id, overrides = {}) {
  return { id, displayTitle: id, running: false, blank: false, retainedBy: {}, updatedAt: 1000, cwd: ROOT, ...overrides }
}

function unreadActivity(entries) {
  const out = {}
  for (const [id, at, reason = 'completed'] of entries) {
    out[id] = { lastTurnEndAt: at, lastTurnEndSeq: at, lastTurnEndReason: reason }
  }
  return out
}

test('computeUnreadSessions: completed turns after the read/baseline are unread; current/blank/subagent excluded', () => {
  const compute = model.computeUnreadSessions
  assert.equal(typeof compute, 'function', '__dsm_model.computeUnreadSessions')
  const sessions = [
    unreadRow('current'),
    unreadRow('a-done'),
    unreadRow('b-blank', { blank: true }),
    unreadRow('c-subagent', { origin: 'subagent' }),
    unreadRow('d-cancelled'),
    unreadRow('e-error'),
    unreadRow('f-ally-read'),
    unreadRow('g-no-activity'),
  ]
  const activity = unreadActivity([
    ['current', 5000],
    ['a-done', 2000],
    ['b-blank', 2000],
    ['c-subagent', 2000],
    ['d-cancelled', 2000, 'cancelled'],
    ['e-error', 2000, 'error'],
    ['f-ally-read', 2000],
  ])
  const base = {
    sessions,
    activity,
    reads: { 'f-ally-read': 2500 },
    baselineAt: 1000,
    currentSessionId: 'current',
  }
  const unread = compute(base)
  assert.deepEqual(unread.ids, ['a-done'], 'only a completed turn newer than reads/baseline counts')
  assert.equal(unread.count, 1)
  assert.deepEqual(unread.byId['a-done'], { lastTurnEndAt: 2000, lastTurnEndReason: 'completed', readAt: 1000 })
  assert.equal('current' in unread.byId, false, 'current session is never unread')

  // strict boundary: lastTurnEndAt === read/baseline is already read
  assert.deepEqual(compute({ ...base, reads: { 'a-done': 2000, 'f-ally-read': 2500 } }).ids, [])
  assert.deepEqual(compute({ ...base, baselineAt: 2000 }).ids, [])
  assert.deepEqual(compute({ ...base, baselineAt: 1999 }).ids, ['a-done'], 'a baseline below the turn end does not hide it')
  assert.deepEqual(compute({ ...base, reads: { 'a-done': 2001, 'f-ally-read': 2500 }, baselineAt: 0 }).ids, [])

  // showSubagents is opt-in; parent sessions still count
  assert.deepEqual(compute({ ...base, showSubagents: true }).ids, ['a-done', 'c-subagent'])
  assert.deepEqual(compute({ ...base, showSubagents: false }).ids, ['a-done'])

  // byId input + malformed input tolerance
  const byId = Object.fromEntries(sessions.map((row) => [row.id, row]))
  assert.deepEqual(compute({ ...base, sessions: byId }).ids, ['a-done'])
  assert.deepEqual(compute({}).ids, [])
  assert.deepEqual(compute({ sessions: null, activity: null, reads: null }).count, 0)
})

test('mergeReads: max(host, optimistic) never regresses; badge label caps at 99+', () => {
  assert.deepEqual(model.mergeReads({ a: 10, b: 30 }, { a: 20, c: 5 }), { a: 20, b: 30, c: 5 })
  assert.deepEqual(model.mergeReads(null, { a: 20 }), { a: 20 })
  assert.deepEqual(model.mergeReads({ a: 20 }, null), { a: 20 })
  assert.deepEqual(model.mergeReads({ a: '30', b: 0 }, { a: 10, c: -1 }), { a: 30 })
  assert.deepEqual(model.pruneOptimisticReads({ a: 20 }, { a: 20, b: 21 }), { b: 21 })
  assert.equal(model.unreadBadgeLabel(0), '0')
  assert.equal(model.unreadBadgeLabel(3), '3')
  assert.equal(model.unreadBadgeLabel(99), '99')
  assert.equal(model.unreadBadgeLabel(100), '99+')
  assert.equal(model.unreadBadgeLabel(Number.NaN), '0')
})

test('filterGraph: filter "unread" keeps only unread sessions (plus the root anchor)', () => {
  const graph = model.buildGraph(
    baseGraphInput({
      sessions: [
        unreadRow('session-unread'),
        unreadRow('session-read'),
        unreadRow('session-current'),
      ],
      workspace: { workspaceId: 'w1', path: ROOT, sessionIds: ['session-unread', 'session-read', 'session-current'] },
    }),
  )
  const filtered = model.filterGraph(graph, { filter: 'unread', unreadIds: new Set(['session-unread']) })
  assert.deepEqual(filtered.nodes.map((node) => node.id).sort(), ['root', 'session-unread'])
  assert.ok(filtered.edges.every((edge) => edge.to === 'root' || filtered.keys.has(edge.to)))
})

function findElement(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate)
      if (found) return found
    }
    return undefined
  }
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const found = findElement(child, predicate)
    if (found) return found
  }
  return undefined
}

function collectElements(node, predicate, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) collectElements(child, predicate, out)
  return out
}

function seedUnreadHost(scenario, { activity, reads, baselineAt, manualUnread } = {}) {
  scenario.api.map.hostOverride({
    revision: 3,
    workspaceKey: 'wk-unread',
    workspace: { key: 'wk-unread', root: ROOT, title: 'demo' },
    layout: { nodes: {}, parents: {}, viewport: null },
    knowledge: [],
    references: [],
    indexStatus: { running: false, scanned: 0, total: 0 },
    settings: null,
    activity: unreadActivity(activity ?? scenario.activity),
    reads: reads ?? scenario.reads ?? {},
    manualUnread: manualUnread ?? scenario.manualUnread ?? {},
    unreadBaselineAt: baselineAt ?? scenario.baselineAt ?? 0,
  })
}

function seedUnread(scenario) {
  const { fake } = scenario
  const rows = scenario.rows
  fake.sessionsList.set({
    ids: rows.map((row) => row.id),
    byId: Object.fromEntries(rows.map((row) => [row.id, row])),
    phase: 'ready',
  })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  seedUnreadHost(scenario)
}

/**
 * Poll a predicate until it turns true (bounded). Timing-sensitive hydration tests
 * use this instead of one fixed sleep that could be too short on a slow CI.
 */
async function waitForCondition(predicate, { timeoutMs = 5000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/** Host `map.load` value used by the page-refresh hydration regression tests. */
function hostMapValue(overrides = {}) {
  return {
    revision: 1,
    workspaceKey: 'wk-unread',
    workspace: { key: 'wk-unread', root: ROOT, title: 'demo' },
    layout: { nodes: {}, parents: {} },
    knowledge: [],
    references: [],
    indexStatus: { running: false, scanned: 0, total: 0 },
    settings: null,
    activity: {},
    reads: {},
    manualUnread: {},
    unreadBaselineAt: 0,
    ...overrides,
  }
}

test('unread UI: store/badge/tree dots/toolbar/filter; mark-all clears optimistically', () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  api.ui.setPrefs({ hintShown: true })

  const scenario = {
    fake,
    api,
    rows: [
      unreadRow('session-current', { retainedBy: { mainView: 1 }, updatedAt: 100 }),
      unreadRow('session-a', { updatedAt: 200 }),
      unreadRow('session-b', { updatedAt: 300 }),
    ],
    activity: [
      ['session-current', 4000],
      ['session-a', 3000],
      ['session-b', 2000, 'cancelled'],
    ],
    baselineAt: 1000,
  }
  seedUnread(scenario)

  // 1) unread() shape: {ids, count, byId, manualIds} rooted in Host activity/reads
  const unread = api.unread()
  assert.deepEqual(Object.keys(unread).sort(), ['byId', 'count', 'ids', 'manualIds'])
  assert.deepEqual(unread.manualIds, [])
  assert.deepEqual(unread.ids, ['session-a'])
  assert.equal(unread.count, 1)
  assert.deepEqual(unread.byId['session-a'], { lastTurnEndAt: 3000, lastTurnEndReason: 'completed', readAt: 1000 })
  assert.equal(unread.ids.includes('session-current'), false)
  assert.equal(unread.ids.includes('session-b'), false)
  assert.equal(api.activity()['session-a'].lastTurnEndAt, 3000, '__dsm_test.activity() exposes the Host map')

  // 2) sidebar entry badge: container always present; body only when count > 0
  const entryIcon = fake.components.get('sidebar.panellist#session-map')
  assert.equal(typeof entryIcon, 'function', 'panellist entry component registered')
  const icon = entryIcon({ size: 18 })
  assert.equal(icon.type, 'span')
  assert.equal(icon.props['data-dsm-unread-count'], '1')
  const badge = findElement(icon, (el) => el.props?.['data-dsm-unread-badge'] !== undefined)
  assert.ok(badge, 'badge element carries [data-dsm-unread-badge]')
  assert.equal(badge.children[0], '1')
  assert.ok(findElement(icon, (el) => el.type === 'svg'), 'the map icon stays inside the container')

  // 3) sidebar tree rows: only the unread session row gets data-dsm-unread="1"; the red
  //    dot is gone — unread now merges into the native green 已完成 (done) dot.
  const treeComponent = fake.components.get('sidebar.workspaces#')
  const tree = treeComponent()
  const unreadRows = collectElements(tree, (el) => el.props?.['data-dsm-unread'] === '1')
  assert.deepEqual(unreadRows.map((el) => el.props['data-dsm-session-id']), ['session-a'])
  assert.equal(findElement(unreadRows[0], (el) => el.props?.['data-dsm-unread-dot'] !== undefined), undefined, 'row red dot is no longer rendered')
  const doneMarker = findElement(unreadRows[0], (el) => el.props?.['data-dsm-status'] === 'done')
  assert.ok(doneMarker, 'sidecar unread renders the native green 已完成 dot')
  assert.equal(doneMarker.props['data-state'], 'done')
  assert.ok(
    findElement(unreadRows[0], (el) => el.props?.role === 'img' && el.props?.['aria-label'] === '已完成'),
    'done label/tooltip is the native 已完成',
  )
  assert.equal(unreadRows[0].props['data-dsm-unread-at'], '3000')
  const currentRow = collectElements(tree, (el) => el.props?.['data-dsm-tree-role'] === 'current')[0]
  assert.equal(currentRow.props['data-dsm-unread'], undefined, 'current row is never unread')
  assert.equal(
    findElement(currentRow, (el) => el.props?.['data-dsm-status'] !== undefined),
    undefined,
    'idle current row renders no status indicator',
  )
  const treeSummary = findElement(tree, (el) => el.props?.['data-dsm-unread-summary'] !== undefined)
  assert.ok(treeSummary, 'tree header shows the unread summary')
  assert.equal(treeSummary.props['data-dsm-unread-summary'], '1')
  assert.ok(String(treeSummary.children?.[0] ?? '').includes('1'), 'summary text contains the count')

  // 4) map toolbar: «未读» filter + «全部已读» (disabled only when nothing is unread)
  const mapPage = fake.components.get('main#session-map')
  const page = mapPage()
  const filterButton = findElement(page, (el) => el.props?.['data-dsm-action'] === 'filter-unread')
  assert.ok(filterButton, '[data-dsm-action="filter-unread"] rendered')
  assert.equal(filterButton.props['aria-pressed'], 'false')
  assert.ok(findElement(page, (el) => el.props?.value === 'unread'), 'the filter <select> also offers «未读»')
  const markAll = findElement(page, (el) => el.props?.['data-dsm-action'] === 'mark-all-read')
  assert.ok(markAll, '[data-dsm-action="mark-all-read"] rendered')
  assert.equal(markAll.props.disabled, false, 'mark-all is enabled while unread > 0')
  assert.ok(findElement(page, (el) => el.props?.['data-dsm-unread-summary'] === '1'), 'map status bar shows the unread summary')

  // 4b) the map card path is covered by E2E (cards need a laid-out canvas, unavailable in
  //     the Node stub); the unit layer asserts the shared indicator model + card source
  //     markers in the "red unread dots are gone" test above.

  // 5) «全部已读»: optimistic clear synchronously, Host RPC eventually, toolbar disabled after
  markAll.props.onClick()
  assert.equal(api.unread().count, 0, 'optimistic clear is synchronous (no Host round trip needed)')
  assert.equal(api.ui.toasts().at(-1).message, '已全部标为已读')
  const pageAfter = mapPage()
  assert.equal(findElement(pageAfter, (el) => el.props?.['data-dsm-action'] === 'mark-all-read').props.disabled, true)
  assert.equal(findElement(pageAfter, (el) => el.props?.['data-dsm-unread-summary'] !== undefined), undefined, 'summary disappears at 0')
  assert.equal(findElement(pageAfter, (el) => el.props?.['data-dsm-status'] === 'done'), undefined, 'mark-all clears the map done dot too')
  const treeAfter = treeComponent()
  assert.equal(findElement(treeAfter, (el) => el.props?.['data-dsm-status'] === 'done'), undefined, 'mark-all clears the tree done dot too')
  const iconAfter = entryIcon({ size: 18 })
  assert.equal(iconAfter.props['data-dsm-unread-count'], '0')
  assert.equal(findElement(iconAfter, (el) => el.props?.['data-dsm-unread-badge'] !== undefined), undefined, 'badge hidden at 0')

  return new Promise((resolve) => setTimeout(resolve, 260)).then(() => {
    const endpoints = fake.calls.rpc.map((call) => call.endpoint)
    assert.ok(endpoints.includes('map.markAllRead'), 'mark-all reaches the Host')
    fake.dispose()
  })
})

test('status indicator DOM (sidebar tree): ongoing spinner, warning/done dots, idle grey dot', () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  api.ui.setPrefs({ hintShown: true })

  const rows = [
    unreadRow('session-current', { retainedBy: { mainView: 1 }, updatedAt: 100 }),
    unreadRow('session-warn', { updatedAt: 200 }),
    unreadRow('session-done', { updatedAt: 300 }),
    unreadRow('session-idle', { updatedAt: 400 }),
  ]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  // Only session-done has an unread completed turn (sidecar unread → done/待读).
  seedUnreadHost({ fake, api, rows, activity: [['session-done', 5000]], baselineAt: 1000 })
  // Native uiSession status map: running / approval / idle. completionUnread=true on the
  // idle row intentionally does NOT paint a dot (design decision: done = sidecar unread).
  fake.services.uiSession.sessionStatus.set(
    new Map([
      ['session-current', { running: true }],
      ['session-warn', { running: false, pendingInteraction: { kind: 'approval' } }],
      ['session-done', { running: false }],
      ['session-idle', { running: false, completionUnread: true }],
    ]),
  )
  assert.deepEqual(api.unread().ids, ['session-done'])

  const rowOf = (tree, id) => collectElements(tree, (el) => el.props?.['data-dsm-session-id'] === id)[0]
  const markerOf = (row) => findElement(row, (el) => el.props && el.props['data-dsm-status'] !== undefined)
  const labelOf = (row) => findElement(row, (el) => el.props?.role === 'img')?.props?.['aria-label']

  // ---- sidebar tree -----------------------------------------------------------
  const treeComponent = fake.components.get('sidebar.workspaces#')
  const tree = treeComponent()
  const currentMarker = markerOf(rowOf(tree, 'session-current'))
  assert.equal(currentMarker.type, 'svg', 'ongoing renders the native 14px SVG spinner')
  assert.equal(currentMarker.props['data-dsm-status'], 'ongoing')
  assert.equal(currentMarker.props['data-state'], 'ongoing')
  assert.equal(currentMarker.props.width, 14)
  assert.equal(currentMarker.props.height, 14)
  assert.equal(currentMarker.props.viewBox, '0 0 24 24')
  const motion = currentMarker.children[0]
  assert.equal(motion.props.className, 'dsm-status-motion')
  assert.deepEqual(motion.children.map((circle) => circle.props.className), ['dsm-status-track', 'dsm-status-arc'])
  assert.equal(labelOf(rowOf(tree, 'session-current')), '进行中')

  const warnMarker = markerOf(rowOf(tree, 'session-warn'))
  assert.equal(warnMarker.type, 'span')
  assert.equal(warnMarker.props.className, 'dsm-status-dot is-warning')
  assert.equal(warnMarker.props['data-dsm-status'], 'warning')
  assert.equal(labelOf(rowOf(tree, 'session-warn')), '等待审批')

  const doneMarker = markerOf(rowOf(tree, 'session-done'))
  assert.equal(doneMarker.props.className, 'dsm-status-dot is-done')
  assert.equal(doneMarker.props['data-dsm-status'], 'done')
  assert.equal(labelOf(rowOf(tree, 'session-done')), '已完成')

  // completionUnread alone (idle row) → the legacy 6px grey idle dot in the same 14px
  // slot; it must NOT carry data-dsm-status (semantic domain stays ongoing/warning/done).
  const idleRow = rowOf(tree, 'session-idle')
  assert.equal(markerOf(idleRow), undefined, 'idle renders no [data-dsm-status] element')
  const idleDot = findElement(idleRow, (el) => el.props?.['data-dsm-idle-dot'] !== undefined)
  assert.ok(idleDot, 'idle tree row renders the legacy grey dot')
  assert.equal(idleDot.props.className, 'dsm-status-dot is-idle')
  assert.equal(idleDot.props['data-dsm-status'], undefined, 'grey idle dot has no data-dsm-status')
  assert.equal(idleDot.props['aria-hidden'], 'true')
  const idleSlot = findElement(idleRow, (el) => el.props?.className === 'dsm-status-slot')
  assert.ok(idleSlot, 'idle dot lives inside the same 14px status slot')
  assert.equal(idleSlot.props['aria-hidden'], 'true')
  assert.equal(idleSlot.props['role'], undefined)
  assert.equal(idleRow.props['data-dsm-unread'], undefined)
  assert.equal(labelOf(idleRow), undefined)

  // ---- full map cards: the layout canvas is unavailable in the Node stub (size = 0 ⇒
  //      visibleCards = []), so card DOM is asserted by the E2E acceptance instead; the
  //      shared `renderStatusIndicator` + card `data-dsm-status` source markers are
  //      covered by the model tests above.

  // ---- harness hook mirrors the pure model ------------------------------------
  assert.deepEqual(api.statusVisual('session-current'), { state: 'ongoing', marker: 'spinner', labelKey: 'statusOngoing' })
  assert.deepEqual(api.statusVisual('session-warn'), { state: 'warning', marker: 'dot', labelKey: 'statusWaitingApproval' })
  assert.deepEqual(api.statusVisual('session-done'), { state: 'done', marker: 'dot', labelKey: 'statusDone' })
  assert.equal(api.statusVisual('session-idle'), null)
  const statuses = api.sessionStatus()
  assert.equal(statuses.find((entry) => entry.sessionId === 'session-idle').completionUnread, true, 'completionUnread stays visible for diagnostics')
})

test('status indicator DOM: archived idle rows keep the grey dot under muted styling', () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  api.ui.setPrefs({ hintShown: true })
  const rows = [
    unreadRow('session-current', { retainedBy: { mainView: 1 }, updatedAt: 100 }),
    unreadRow('session-archived', { updatedAt: 200 }),
  ]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: ['session-archived'],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  const tree = fake.components.get('sidebar.workspaces#')()
  const archivedRow = collectElements(tree, (el) => el.props?.['data-dsm-session-id'] === 'session-archived')[0]
  assert.ok(archivedRow, 'archived session row renders with the default showArchived pref')
  assert.ok(String(archivedRow.props.className).includes('is-muted'), 'archived row keeps the existing muted styling')
  const idleDot = findElement(archivedRow, (el) => el.props?.['data-dsm-idle-dot'] !== undefined)
  assert.ok(idleDot, 'archived idle row keeps the legacy grey dot')
  assert.equal(idleDot.props.className, 'dsm-status-dot is-idle')
  assert.equal(idleDot.props['data-dsm-status'], undefined, 'grep for data-dsm-status stays empty on idle rows')
  assert.equal(findElement(archivedRow, (el) => el.props?.['data-dsm-status'] !== undefined), undefined)
})

test('unread reads: current-session switch writes one debounced read; turn/end for the current session stays read', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test

  const rows = [unreadRow('session-a', { retainedBy: { mainView: 1 } }), unreadRow('session-b')]
  const scenario = {
    fake,
    api,
    rows,
    activity: [
      ['session-a', 3000],
      ['session-b', 3000],
    ],
    baselineAt: 1000,
  }
  seedUnread(scenario)
  // current = A → A is never unread; B is
  assert.deepEqual(api.unread().ids, ['session-b'])
  const readsFor = (id) => fake.calls.rpc.filter((call) => call.endpoint === 'map.markRead' && call.payload?.sessionId === id)

  // switch the current session to B (retainedBy.mainView flips): B becomes read
  fake.sessionsList.set({
    ids: rows.map((row) => row.id),
    byId: {
      'session-a': { ...rows[0], retainedBy: {} },
      'session-b': { ...rows[1], retainedBy: { mainView: 1 } },
    },
    phase: 'ready',
  })
  await new Promise((resolve) => setTimeout(resolve, 260))
  assert.equal(readsFor('session-b').length, 1, 'the new current session is marked read through map.markRead')
  assert.equal(readsFor('session-b')[0].payload.workspaceRoot, ROOT)

  // an unrelated sessions update must not re-write the same read (no polling spam)
  fake.sessionsList.set({
    ids: rows.map((row) => row.id),
    byId: {
      'session-a': { ...rows[0], retainedBy: {} },
      'session-b': { ...rows[1], retainedBy: { mainView: 1 }, updatedAt: 2000 },
    },
    phase: 'ready',
  })
  await new Promise((resolve) => setTimeout(resolve, 260))
  assert.equal(readsFor('session-b').length, 1, 'deduplicated: an unchanged current session does not re-send')

  // a new completed turn for the CURRENT session also gets a read write
  const switchedRows = [
    { ...rows[0], retainedBy: {} },
    { ...rows[1], retainedBy: { mainView: 1 } },
  ]
  // prime the tracker with today's activity for the (now current) B
  seedUnread({ ...scenario, rows: switchedRows, activity: [['session-a', 3000], ['session-b', 3000]] })
  seedUnread({ ...scenario, rows: switchedRows, activity: [['session-a', 3000], ['session-b', 9000]] })
  await new Promise((resolve) => setTimeout(resolve, 260))
  assert.equal(readsFor('session-b').length, 2, 'turn/end for the current session is written as a read')
  assert.ok(api.reads()['session-b'] >= 9000, 'optimistic read covers the new turn end')
  assert.equal(api.unread().count, 0, 'the current session stays read and A was read while it was current')
  fake.dispose()
})

test('unread reads: leaving a session marks it read at the leave moment (activity delta may arrive after the switch)', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test

  const rows = [unreadRow('session-a', { retainedBy: { mainView: 1 } }), unreadRow('session-b')]
  const scenario = {
    fake,
    api,
    rows,
    activity: [
      ['session-a', 1000],
      ['session-b', 1000],
    ],
    baselineAt: 0,
  }
  seedUnread(scenario)
  // A is the current session; give the page-load read a moment to land before A1's
  // turn/end timestamp (the race: reply completes while A is current).
  await new Promise((resolve) => setTimeout(resolve, 30))
  const turnEnd = Date.now()
  // the harness forks B and switches to it immediately after A1 completed…
  fake.sessionsList.set({
    ids: rows.map((row) => row.id),
    byId: {
      'session-a': { ...rows[0], retainedBy: {} },
      'session-b': { ...rows[1], retainedBy: { mainView: 1 } },
    },
    phase: 'ready',
  })
  // …and only THEN does A's activity delta (turn/end recorded before the switch) arrive
  seedUnreadHost(scenario, { activity: [['session-a', turnEnd], ['session-b', 1000]] })
  await new Promise((resolve) => setTimeout(resolve, 260))

  assert.equal(api.unread().ids.includes('session-a'), false, 'a turn completed before leaving is not unread')
  assert.ok(api.reads()['session-a'] >= turnEnd, 'leaving the session wrote a read >= its turn/end')
  const markA = fake.calls.rpc.filter((call) => call.endpoint === 'map.markRead' && call.payload?.sessionId === 'session-a')
  assert.ok(markA.length > 0, 'the leave triggers a Host map.markRead for the old current session')
  assert.ok(markA.some((call) => call.payload.at >= turnEnd), 'the Host read timestamp is the leave moment')

  // sanity: the reverse ordering (turn/end AFTER leaving) still makes A unread
  fake.sessionsList.set({
    ids: rows.map((row) => row.id),
    byId: {
      'session-a': { ...rows[0], retainedBy: { mainView: 1 } },
      'session-b': { ...rows[1], retainedBy: {} },
    },
    phase: 'ready',
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  fake.sessionsList.set({
    ids: rows.map((row) => row.id),
    byId: {
      'session-a': { ...rows[0], retainedBy: {} },
      'session-b': { ...rows[1], retainedBy: { mainView: 1 } },
    },
    phase: 'ready',
  })
  // the agent finishes only after the user already left A
  await new Promise((resolve) => setTimeout(resolve, 10))
  const lateTurnEnd = Date.now()
  seedUnreadHost(scenario, { activity: [['session-a', lateTurnEnd], ['session-b', 1000]] })
  await new Promise((resolve) => setTimeout(resolve, 260))
  assert.deepEqual(api.unread().ids, ['session-a'], 'a turn that ends after the user left is unread')

  fake.dispose()
})

test('unread reads: markRead is optimistic, deduplicated and never regresses on a stale Host read', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test

  const scenario = {
    fake,
    api,
    rows: [unreadRow('session-current', { retainedBy: { mainView: 1 } }), unreadRow('session-a')],
    activity: [
      ['session-current', 4000],
      ['session-a', 3000],
    ],
    baselineAt: 1000,
  }
  seedUnread(scenario)
  assert.deepEqual(api.unread().ids, ['session-a'])
  assert.equal(api.markRead('session-a').ok, true)
  // optimistic: the dot clears before the debounced RPC fires
  assert.equal(api.unread().count, 0)
  // a second call inside the debounce window must not schedule a second RPC
  api.markRead('session-a')
  await new Promise((resolve) => setTimeout(resolve, 260))
  const markReadCalls = fake.calls.rpc.filter((call) => call.endpoint === 'map.markRead' && call.payload?.sessionId === 'session-a')
  assert.equal(markReadCalls.length, 1, 'debounce/dedupe collapses repeated markRead calls into one Host write')
  assert.equal(markReadCalls[0].payload.workspaceRoot, ROOT)
  assert.ok(Number.isFinite(markReadCalls[0].payload.at))
  assert.ok(api.reads()['session-a'] > 0)

  // stale Host delta/load must never resurrect a locally read session
  seedUnread({ ...scenario, reads: { 'session-a': 5 } })
  assert.equal(api.unread().count, 0, 'max(host, optimistic) keeps the session read')
  assert.ok(api.reads()['session-a'] > 5)

  fake.dispose()
})



// ---------------------------------------------------------------- manual unread (v0.9, )
test('manual unread model: unread = automatic ∪ manual; manual only counts displayable rows', () => {
  const compute = model.computeUnreadSessions
  const sessions = [
    unreadRow('current'),
    unreadRow('a-auto'),
    unreadRow('b-blank', { blank: true }),
    unreadRow('c-subagent', { origin: 'subagent' }),
    unreadRow('d-manual'),
    unreadRow('e-both'),
    unreadRow('f-archived'),
  ]
  const activity = unreadActivity([
    ['a-auto', 2000],
    ['e-both', 2000],
    ['f-archived', 2000],
  ])
  // Manual flags are sticky, but they only count when the session row is actually
  // displayable: blank rows never render, subagents need showSubagents, archived
  // sessions need showArchived, and stale flags for unknown ids never count.
  const manualUnread = {
    current: 500,
    'b-blank': 500,
    'c-subagent': 500,
    'd-manual': 700,
    'e-both': 900,
    'f-archived': 800,
    'z-missing': 850,
  }
  const unread = compute({
    sessions,
    activity,
    reads: {},
    baselineAt: 1000,
    currentSessionId: 'current',
    manualUnread,
    archivedSessionIds: ['f-archived'],
  })
  assert.deepEqual(unread.manualIds, ['current', 'd-manual', 'e-both', 'f-archived'])
  assert.deepEqual(unread.ids, ['a-auto', 'current', 'd-manual', 'e-both', 'f-archived'])
  assert.equal(unread.count, 5)
  assert.deepEqual(unread.byId['d-manual'], { manual: true, markedAt: 700 })
  // automatic entries keep their exact old payload when they are not manually flagged
  assert.deepEqual(unread.byId['a-auto'], { lastTurnEndAt: 2000, lastTurnEndReason: 'completed', readAt: 1000 })
  // overlap: automatic payload + manual marker
  assert.deepEqual(unread.byId['e-both'], {
    lastTurnEndAt: 2000,
    lastTurnEndReason: 'completed',
    readAt: 1000,
    manual: true,
    markedAt: 900,
  })
  assert.equal('e-both' in unread.byId, true)
  // Hiding archived sessions removes them from BOTH automatic and manual parts.
  const hiddenArchived = compute({
    sessions,
    activity,
    reads: {},
    baselineAt: 1000,
    currentSessionId: 'current',
    manualUnread,
    archivedSessionIds: ['f-archived'],
    showArchived: false,
  })
  assert.deepEqual(hiddenArchived.ids, ['a-auto', 'current', 'd-manual', 'e-both'])
  assert.deepEqual(hiddenArchived.manualIds, ['current', 'd-manual', 'e-both'])
  assert.equal(hiddenArchived.count, 4)
  // Enabling subagents makes the manual subagent flag countable.
  const withSubagents = compute({ sessions, activity, baselineAt: 1000, manualUnread, archivedSessionIds: ['f-archived'], showSubagents: true })
  assert.deepEqual(withSubagents.ids, ['a-auto', 'c-subagent', 'current', 'd-manual', 'e-both', 'f-archived'])
  // no manual input → exactly the old automatic result shape
  const automaticOnly = compute({ sessions, activity, baselineAt: 1000, archivedSessionIds: ['f-archived'] })
  assert.deepEqual(automaticOnly.manualIds, [])
  assert.deepEqual(automaticOnly.ids, ['a-auto', 'e-both', 'f-archived'])
})

test('unread badge matches visible unread dots: hidden archived/manual sessions do not count (5-vs-4 regression)', () => {
  const compute = model.computeUnreadSessions
  const sessions = [
    unreadRow('a-auto'),
    unreadRow('b-archived-manual'),
    unreadRow('c-visible-manual'),
  ]
  const activity = unreadActivity([['a-auto', 2000]])
  const manualUnread = { 'b-archived-manual': 500, 'c-visible-manual': 600, 'stale-deleted': 700 }
  const archivedSessionIds = ['b-archived-manual']
  const shown = compute({ sessions, activity, baselineAt: 1000, manualUnread, archivedSessionIds, showArchived: true })
  assert.equal(shown.count, 3) // automatic + 2 visible manuals; stale id ignored
  assert.deepEqual(shown.ids, ['a-auto', 'b-archived-manual', 'c-visible-manual'])
  const hiddenArchived = compute({ sessions, activity, baselineAt: 1000, manualUnread, archivedSessionIds, showArchived: false })
  assert.equal(hiddenArchived.count, 2, 'the archived manual flag must not inflate the badge when archived rows are hidden')
  assert.deepEqual(hiddenArchived.ids, ['a-auto', 'c-visible-manual'])
})

test('manual unread model: optimistic marks + clears merge over the Host mirror; pruning keeps intents alive', () => {
  const merge = model.mergeManualUnread
  assert.deepEqual(merge({ a: 10 }, {}, {}), { a: 10 })
  // a newer optimistic mark wins
  assert.deepEqual(merge({ a: 10 }, { a: 20 }, {}), { a: 20 })
  // a clear at/after the mark removes it; an older clear loses
  assert.deepEqual(merge({ a: 10 }, {}, { a: 15 }), {})
  assert.deepEqual(merge({ a: 10 }, {}, { a: 10 }), {})
  assert.deepEqual(merge({ a: 10 }, {}, { a: 5 }), { a: 10 })
  assert.deepEqual(merge({ a: 10 }, { a: 20 }, { a: 20 }), {})
  // malformed input tolerance
  assert.deepEqual(merge(null, null, null), {})
  assert.deepEqual(merge({ a: 0, b: 'x' }, { c: -1 }, { a: -1 }), {})
  // prune local marks the Host already reflects
  assert.deepEqual(model.pruneOptimisticManualUnread({ a: 20 }, { a: 20, b: 5 }), { b: 5 })
  assert.deepEqual(model.pruneOptimisticManualUnread({}, { a: 5 }), { a: 5 })
  // prune local clears: dropped once confirmed (host absent) or superseded (newer host mark)
  assert.deepEqual(model.pruneOptimisticManualClears({ a: 10 }, { a: 20, b: 3 }), { a: 20 })
  assert.deepEqual(model.pruneOptimisticManualClears({ a: 30 }, { a: 20 }), {})
  assert.deepEqual(model.pruneOptimisticManualClears({}, { a: 20 }), {})
  // data-dsm-unread-at source for auto / manual entries
  assert.equal(model.unreadEntryAt({ lastTurnEndAt: 3000 }), 3000)
  assert.equal(model.unreadEntryAt({ manual: true, markedAt: 700 }), 700)
  assert.equal(model.unreadEntryAt(undefined), 0)
})

test('manual unread model: a NEWER Host snapshot is authoritative for removals; older ones keep the mark', () => {
  const prune = model.pruneOptimisticManualUnread
  // 1) snapshot OLDER than the local mark (no id) → the optimistic mark survives
  assert.deepEqual(prune({}, { a: 1000 }, { snapshotAt: 900 }), { a: 1000 })
  assert.deepEqual(prune({}, { a: 1000 }, { snapshotAt: 1000 }), { a: 1000 })
  // 2) snapshot requested BEFORE our map.markUnread was acknowledged cannot prove the
  // flag is absent Host-side (prevents a green-dot flicker while the RPC is in flight)
  assert.deepEqual(prune({}, { a: 1000 }, { snapshotAt: 1100 }), { a: 1000 })
  assert.deepEqual(prune({}, { a: 1000 }, { snapshotAt: 1100, acknowledged: { a: 1150 } }), { a: 1000 })
  // 3) NEWER snapshot without the id AFTER the ack → dropped (external 标为已读 / markAllRead)
  assert.deepEqual(prune({}, { a: 1000 }, { snapshotAt: 1200, acknowledged: { a: 1100 } }), {})
  // unacknowledged marks (pending / failed RPC) are never dropped by absence alone
  assert.deepEqual(prune({}, { a: 1000 }, { snapshotAt: 5000 }), { a: 1000 })
  // 4) Host still lists the id → its timestamp wins once not older than the local mark
  assert.deepEqual(prune({ a: 2000 }, { a: 1000 }, { snapshotAt: 3000 }), {})
  assert.deepEqual(prune({ a: 500 }, { a: 1000 }, { snapshotAt: 3000 }), { a: 1000 })
  // the legacy no-options call stays conservative (keeps absent marks)
  assert.deepEqual(prune({}, { a: 5 }), { a: 5 })
})

test('manual unread: Host manualUnread feeds unreadIds/manualIds/badge and the tree row DOM', () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  api.ui.setPrefs({ hintShown: true })

  const rows = [
    unreadRow('session-current', { retainedBy: { mainView: 1 }, updatedAt: 100 }),
    unreadRow('session-auto', { updatedAt: 200 }),
    unreadRow('session-manual', { updatedAt: 300 }),
    unreadRow('session-idle', { updatedAt: 400 }),
  ]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  seedUnreadHost({
    fake,
    api,
    rows,
    activity: [['session-auto', 5000]],
    baselineAt: 1000,
    manualUnread: { 'session-manual': 7000 },
  })

  const unread = api.unread()
  assert.deepEqual(unread.ids, ['session-auto', 'session-manual'])
  assert.deepEqual(unread.manualIds, ['session-manual'])
  assert.deepEqual(unread.byId['session-manual'], { manual: true, markedAt: 7000 })
  assert.deepEqual(api.manualUnread(), { 'session-manual': 7000 })
  // entry badge counts automatic + manual
  const icon = fake.components.get('sidebar.panellist#session-map')({ size: 18 })
  assert.equal(icon.props['data-dsm-unread-count'], '2')

  const tree = fake.components.get('sidebar.workspaces#')()
  const rowOf = (id) => collectElements(tree, (el) => el.props?.['data-dsm-session-id'] === id)[0]
  const autoRow = rowOf('session-auto')
  const manualRow = rowOf('session-manual')
  // automatic row: unread but NOT manual
  assert.equal(autoRow.props['data-dsm-unread'], '1')
  assert.equal(autoRow.props['data-dsm-unread-manual'], undefined)
  // manual row: both markers + the green 已完成 dot (visual fully reused)
  assert.equal(manualRow.props['data-dsm-unread'], '1')
  assert.equal(manualRow.props['data-dsm-unread-manual'], '1')
  assert.equal(manualRow.props['data-dsm-unread-at'], '7000')
  assert.ok(findElement(manualRow, (el) => el.props?.['data-dsm-status'] === 'done'), 'manual unread renders the native green done dot')
  assert.ok(String(manualRow.props.className).includes('is-unread'))
  // idle row untouched
  assert.equal(rowOf('session-idle').props['data-dsm-unread'], undefined)
  fake.dispose()
})

test('manual unread: marking the CURRENT session shows the dot immediately (auto rule still excludes it)', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  api.ui.setPrefs({ hintShown: true })

  const rows = [
    unreadRow('session-current', { retainedBy: { mainView: 1 }, updatedAt: 100 }),
    unreadRow('session-a', { updatedAt: 200 }),
  ]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  seedUnreadHost({ fake, api, rows, activity: [], baselineAt: 1000 })
  assert.equal(api.unread().ids.includes('session-current'), false, 'the automatic rule never marks the current session')

  const result = api.markUnread('session-current')
  assert.equal(result.ok, true)
  // optimistic: the current session becomes unread synchronously
  const unread = api.unread()
  assert.deepEqual(unread.ids, ['session-current'])
  assert.deepEqual(unread.manualIds, ['session-current'])
  assert.equal(typeof api.manualUnread()['session-current'], 'number')
  const tree = fake.components.get('sidebar.workspaces#')()
  const currentRow = collectElements(tree, (el) => el.props?.['data-dsm-tree-role'] === 'current')[0]
  assert.equal(currentRow.props['data-dsm-unread'], '1')
  assert.equal(currentRow.props['data-dsm-unread-manual'], '1')
  assert.ok(findElement(currentRow, (el) => el.props?.['data-dsm-status'] === 'done'), 'current row shows the green done dot')

  await new Promise((resolve) => setTimeout(resolve, 260))
  const unreadCalls = fake.calls.rpc.filter((call) => call.endpoint === 'map.markUnread')
  assert.equal(unreadCalls.length, 1, 'one debounced map.markUnread')
  assert.deepEqual(unreadCalls[0].payload, { workspaceRoot: ROOT, sessionId: 'session-current' })
  // the page-load read for the current session was superseded by the manual flag
  const currentReads = fake.calls.rpc.filter(
    (call) => call.endpoint === 'map.markRead' && call.payload?.sessionId === 'session-current',
  )
  assert.equal(currentReads.length, 0)
  fake.dispose()
})

test('manual unread menu: 标为未读/标为已读 by state; click is optimistic and RPC params are exact', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  api.ui.setPrefs({ hintShown: true })

  const rows = [
    unreadRow('session-current', { retainedBy: { mainView: 1 }, updatedAt: 100 }),
    unreadRow('session-a', { updatedAt: 200 }),
  ]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  seedUnreadHost({ fake, api, rows, activity: [], baselineAt: 1000 })

  const treeComponent = fake.components.get('sidebar.workspaces#')
  const overlays = fake.components.get('shell.overlay#session-map.overlays')
  const openRowMenu = (sessionId) => {
    const tree = treeComponent()
    const row = collectElements(tree, (el) => el.props?.['data-dsm-session-id'] === sessionId)[0]
    assert.ok(row, `tree row ${sessionId} rendered`)
    row.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 20 })
    const item = findDeep(overlays(), (el) => el.props?.['data-dsm-menu-action'] !== undefined)
    assert.ok(item, 'menu item carries [data-dsm-menu-action]')
    return item
  }
  const itemLabel = (item) => String(findElement(item, (el) => el.type === 'span')?.children?.[0] ?? '')

  // read session → 「标为未读」
  const unreadItem = openRowMenu('session-a')
  assert.equal(unreadItem.props['data-dsm-menu-action'], 'mark-unread')
  assert.equal(itemLabel(unreadItem), '标为未读')
  unreadItem.props.onClick()
  assert.ok(api.unread().ids.includes('session-a'), 'click marks unread optimistically')
  assert.equal(typeof api.manualUnread()['session-a'], 'number')
  await new Promise((resolve) => setTimeout(resolve, 260))
  const unreadCalls = fake.calls.rpc.filter((call) => call.endpoint === 'map.markUnread')
  assert.equal(unreadCalls.length, 1)
  assert.deepEqual(unreadCalls[0].payload, { workspaceRoot: ROOT, sessionId: 'session-a' })

  // unread session → 「标为已读」（clearManual must be true）
  const readItem = openRowMenu('session-a')
  assert.equal(readItem.props['data-dsm-menu-action'], 'mark-read')
  assert.equal(itemLabel(readItem), '标为已读')
  readItem.props.onClick()
  assert.equal(api.unread().ids.includes('session-a'), false, 'click clears unread optimistically')
  assert.equal('session-a' in api.manualUnread(), false)
  await new Promise((resolve) => setTimeout(resolve, 260))
  const readCalls = fake.calls.rpc.filter((call) => call.endpoint === 'map.markRead' && call.payload?.sessionId === 'session-a')
  assert.equal(readCalls.length, 1)
  assert.equal(readCalls[0].payload.clearManual, true)
  assert.equal(readCalls[0].payload.workspaceRoot, ROOT)
  fake.dispose()
})

test('manual unread reads: opening clears the flag (clearManual true), leaving keeps it', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test

  const rows = [unreadRow('session-a', { retainedBy: { mainView: 1 } }), unreadRow('session-b')]
  const scenario = { fake, api, rows, activity: [], baselineAt: 0, manualUnread: { 'session-b': 9000 } }
  seedUnread({ ...scenario, rows })
  assert.deepEqual(api.unread().manualIds, ['session-b'])
  const readsFor = (id) => fake.calls.rpc.filter((call) => call.endpoint === 'map.markRead' && call.payload?.sessionId === id)

  // page-load read of the current session is explicit → clearManual:true
  await new Promise((resolve) => setTimeout(resolve, 260))
  assert.ok(readsFor('session-a').some((call) => call.payload.clearManual === true))

  // switch current A → B: opening B clears its manual unread (optimistic + RPC)
  fake.sessionsList.set({
    ids: rows.map((row) => row.id),
    byId: { 'session-a': { ...rows[0], retainedBy: {} }, 'session-b': { ...rows[1], retainedBy: { mainView: 1 } } },
    phase: 'ready',
  })
  assert.deepEqual(api.unread().manualIds, [], 'opening the session clears its manual flag immediately')
  await new Promise((resolve) => setTimeout(resolve, 260))
  const openB = readsFor('session-b')
  assert.equal(openB.length, 1)
  assert.equal(openB[0].payload.clearManual, true)

  // switch back B → A: leaving B marks it read WITHOUT clearManual (§8A.3)
  fake.sessionsList.set({
    ids: rows.map((row) => row.id),
    byId: { 'session-a': { ...rows[0], retainedBy: { mainView: 1 } }, 'session-b': { ...rows[1], retainedBy: {} } },
    phase: 'ready',
  })
  await new Promise((resolve) => setTimeout(resolve, 260))
  const allB = readsFor('session-b')
  assert.equal(allB.length, 2, 'leave writes one more map.markRead for B')
  assert.equal(allB[1].payload.clearManual, undefined, 'leaving must NOT clear a manual unread flag')
  fake.dispose()
})

test('manual unread: map.delta replaces the mirror; a stale Host entry cannot resurrect a local clear', async () => {
  let revision = 1
  let manualMirror = { 'session-a': 5000 }
  const hostSnapshot = () => ({
    revision,
    workspaceKey: 'wk-unread',
    workspace: { key: 'wk-unread', root: ROOT, title: 'demo' },
    layout: { nodes: {}, parents: {} },
    knowledge: [],
    references: [],
    indexStatus: { running: false, scanned: 0, total: 0 },
    settings: null,
    activity: {},
    reads: {},
    manualUnread: manualMirror,
    unreadBaselineAt: 0,
  })
  const fake = createFakeCtx({
    rpcCall: (endpoint, payload) => {
      if (endpoint === 'map.load') return { ok: true, value: hostSnapshot() }
      if (endpoint === 'map.delta') {
        if (payload?.sinceRevision === revision) return { ok: true, value: { revision } }
        return { ok: true, value: hostSnapshot() }
      }
      return { ok: true, value: {} }
    },
  })
  const fresh = loadClient()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  const rows = [unreadRow('session-current', { retainedBy: { mainView: 1 } }), unreadRow('session-a')]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  const bump = (nextManual) => {
    revision += 1
    manualMirror = nextManual
  }
  await api.map.ready()
  assert.deepEqual(api.unread().manualIds, ['session-a'])

  // the Host cleared it elsewhere → full-replacement delta removes it
  bump({})
  await api.map.pollDelta()
  assert.deepEqual(api.unread().manualIds, [])

  // the Host marked it again → comes back
  bump({ 'session-a': 5000 })
  await api.map.pollDelta()
  assert.deepEqual(api.unread().manualIds, ['session-a'])

  // user's explicit 标为已读 clears it locally…
  bump({})
  await api.map.pollDelta()
  api.markUnread('session-a')
  assert.deepEqual(api.unread().manualIds, ['session-a'])
  api.markRead('session-a')
  assert.deepEqual(api.unread().manualIds, [])
  // …and a stale Host mirror that still lists the flag cannot resurrect it
  bump({ 'session-a': 5000 })
  await api.map.pollDelta()
  assert.deepEqual(api.unread().manualIds, [], 'page-local clear masks the stale sidecar entry')
  fake.dispose()
})

// ---------------------------------------------------------------- optimistic-mark reconciliation
// (: another window / direct RPC clears Host manualUnread, but the
// stale local optimistic mark must not keep the green dot alive until a page reload)

/** Common rows/workspaces for the reconciliation tests (session-a is not current). */
function seedReconcileScenario(fake) {
  const rows = [
    unreadRow('session-current', { retainedBy: { mainView: 1 }, updatedAt: 100 }),
    unreadRow('session-a', { updatedAt: 200 }),
  ]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  return rows
}

/** Mark session-a unread and wait for the map.markUnread RPC + its acknowledgement. */
async function markUnreadAndAwaitAck(fake, api) {
  api.markUnread('session-a')
  assert.deepEqual(api.unread().manualIds, ['session-a'])
  assert.equal(
    await waitForCondition(() => fake.calls.rpc.some((call) => call.endpoint === 'map.markUnread')),
    true,
    'map.markUnread reaches the Host',
  )
  // let the success continuation run so the ack timestamp is recorded before the
  // snapshot that must interpret the absence (microtask → next timer tick)
  await new Promise((resolve) => setTimeout(resolve, 20))
}

test('manual unread: a NEWER Host load snapshot without the flag drops the optimistic mark', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  const rows = seedReconcileScenario(fake)
  seedUnreadHost({ fake, api, rows, activity: [], baselineAt: 1000 })
  await markUnreadAndAwaitAck(fake, api)

  // Another window (or a direct map.markRead{clearManual:true} / map.markAllRead)
  // clears it Host-side: the NEWER snapshot has manualUnread: {}.
  seedUnreadHost({ fake, api, rows, activity: [], baselineAt: 1000, manualUnread: {} })
  assert.deepEqual(api.unread().manualIds, [], 'the newer Host snapshot overrides the stale optimistic mark')
  assert.deepEqual(api.manualUnread(), {})
  const tree = fake.components.get('sidebar.workspaces#')()
  const row = collectElements(tree, (el) => el.props?.['data-dsm-session-id'] === 'session-a')[0]
  assert.equal(row.props['data-dsm-unread'], undefined, 'the green dot/row state is gone')
  assert.equal(row.props['data-dsm-unread-manual'], undefined)
  fake.dispose()
})

test('manual unread: a NEWER full map.delta without the flag drops the optimistic mark', async () => {
  let revision = 1
  let manualMirror = {}
  const snapshot = () => hostMapValue({ revision, manualUnread: { ...manualMirror } })
  const fresh = loadClient()
  const fake = createFakeCtx({
    rpcCall: (endpoint, payload) => {
      if (endpoint === 'map.load') return { ok: true, value: snapshot() }
      if (endpoint === 'map.delta') {
        if (payload?.sinceRevision === revision) return { ok: true, value: { revision } }
        return { ok: true, value: snapshot() }
      }
      return { ok: true, value: {} }
    },
  })
  seedReconcileScenario(fake)
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  await api.map.ready()
  assert.deepEqual(api.unread().manualIds, [])
  await markUnreadAndAwaitAck(fake, api)

  // Another window clears it; the next poll returns the full replacement delta.
  revision += 1
  manualMirror = {}
  await api.map.pollDelta()
  assert.deepEqual(api.unread().manualIds, [], 'the newer full-replacement delta is authoritative')
  fake.dispose()
})

test('manual unread: a newer forced map.load without the flag drops the optimistic mark', async () => {
  let revision = 1
  let manualMirror = {}
  const snapshot = () => hostMapValue({ revision, manualUnread: { ...manualMirror } })
  const fresh = loadClient()
  const fake = createFakeCtx({
    rpcCall: (endpoint) => {
      if (endpoint === 'map.load') return { ok: true, value: snapshot() }
      if (endpoint === 'map.delta') return { ok: true, value: { revision } }
      return { ok: true, value: {} }
    },
  })
  seedReconcileScenario(fake)
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  await api.map.ready()
  await markUnreadAndAwaitAck(fake, api)

  // Another window clears it, then this page performs a forced map.load.
  revision += 1
  manualMirror = {}
  await api.ui.refresh()
  assert.deepEqual(api.unread().manualIds, [], 'a newer map.load snapshot is authoritative')
  fake.dispose()
})

test('manual unread: a Host snapshot that STILL lists the flag keeps it (Host value wins)', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  const rows = seedReconcileScenario(fake)
  seedUnreadHost({ fake, api, rows, activity: [], baselineAt: 1000 })
  await markUnreadAndAwaitAck(fake, api)

  // Host still has the flag, with a newer timestamp than the optimistic mark.
  const hostMarkedAt = Date.now() + 60_000
  seedUnreadHost({ fake, api, rows, activity: [], baselineAt: 1000, manualUnread: { 'session-a': hostMarkedAt } })
  assert.deepEqual(api.unread().manualIds, ['session-a'], 'the flag stays unread')
  assert.equal(api.manualUnread()['session-a'], hostMarkedAt, 'the Host timestamp replaces the optimistic one')
  fake.dispose()
})

test('manual unread: Host E_NOT_FOUND is silent, retried exactly once; the optimistic flag survives', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx({
    rpcCall: (endpoint) => {
      if (endpoint === 'map.markUnread') {
        return { ok: false, error: { code: 'E_NOT_FOUND', message: 'unknown endpoint', details: {} } }
      }
      return { ok: true, value: {} }
    },
  })
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test

  const rows = [unreadRow('session-current', { retainedBy: { mainView: 1 } }), unreadRow('session-a')]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  seedUnreadHost({ fake, api, rows, activity: [], baselineAt: 1000 })

  const result = api.markUnread('session-a')
  assert.equal(result.ok, true, 'markUnread never throws when the Host endpoint is missing')
  assert.deepEqual(api.unread().manualIds, ['session-a'], 'optimistic flag is visible immediately')
  await new Promise((resolve) => setTimeout(resolve, 1300))
  const unreadCalls = fake.calls.rpc.filter((call) => call.endpoint === 'map.markUnread')
  assert.equal(unreadCalls.length, 2, 'one initial call + exactly one silent retry')
  assert.deepEqual(api.unread().manualIds, ['session-a'], 'a failed RPC never drops the optimistic flag')
  fake.dispose()
})

test('manual unread: 「全部已读」 clears automatic + manual flags and calls map.markAllRead', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx()
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test

  const rows = [unreadRow('session-current', { retainedBy: { mainView: 1 } }), unreadRow('session-auto'), unreadRow('session-manual')]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  seedUnreadHost({
    fake,
    api,
    rows,
    activity: [['session-auto', 5000]],
    baselineAt: 1000,
    manualUnread: { 'session-manual': 7000 },
  })
  assert.deepEqual(api.unread().ids, ['session-auto', 'session-manual'])
  api.markAllRead()
  assert.equal(api.unread().count, 0, 'both automatic and manual flags clear synchronously')
  assert.deepEqual(api.unread().manualIds, [])
  assert.deepEqual(api.manualUnread(), {})
  await new Promise((resolve) => setTimeout(resolve, 260))
  assert.ok(
    fake.calls.rpc.some((call) => call.endpoint === 'map.markAllRead'),
    '「全部已读」 still reaches the Host (Host clears manualUnread too)',
  )
  fake.dispose()
})

// ---------------------------------------------------------------- unread hydration (2026-11-09 fix)
test('unread hydration: page refresh with empty sessions/workspaces still loads manualUnread (map never opened)', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx({
    rpcCall: (endpoint) => {
      if (endpoint === 'map.load') {
        return { ok: true, value: hostMapValue({ manualUnread: { 'session-manual': 7000 } }) }
      }
      if (endpoint === 'map.delta') return { ok: true, value: { revision: 2 } }
      return { ok: true, value: {} }
    },
  })
  // Cold-boot race (isolated verification repro): the services exist but their snapshots are
  // still EMPTY at the moment the plugin's unread sync starts.
  fake.sessionsList.set({ ids: [], byId: {}, phase: 'pending' })
  fake.workspacesList.set({ items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'pending' })
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  api.ui.setPrefs({ hintShown: true })
  assert.equal(fake.panelInfo.getSnapshot().activePanelId, null, 'the map panel is never opened')
  assert.equal(fake.calls.rpc.some((call) => call.endpoint === 'map.load'), false, 'nothing was loaded while the snapshots were empty')

  // …then the app shell publishes the real workspace/session snapshot.
  const rows = [
    unreadRow('session-current', { retainedBy: { mainView: 1 }, updatedAt: 100 }),
    unreadRow('session-manual', { updatedAt: 200 }),
  ]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })

  // The unconditional prime keeps waiting for the workspace root, then hydrates once.
  assert.equal(
    await waitForCondition(() => fake.calls.rpc.some((call) => call.endpoint === 'map.load')),
    true,
    'the page-start prime waits for the snapshots and then calls map.load',
  )
  assert.equal(
    await waitForCondition(() => api.unread().manualIds.includes('session-manual')),
    true,
    'manualUnread from map.load is merged into unread() without opening the map',
  )
  assert.deepEqual(api.unread().manualIds, ['session-manual'])
  // Tree row (data-dsm-unread + manual marker + green dot) and entry badge are restored.
  const tree = fake.components.get('sidebar.workspaces#')()
  const manualRow = collectElements(tree, (el) => el.props?.['data-dsm-session-id'] === 'session-manual')[0]
  assert.ok(manualRow, 'tree row rendered after the snapshots resolve')
  assert.equal(manualRow.props['data-dsm-unread'], '1')
  assert.equal(manualRow.props['data-dsm-unread-manual'], '1')
  assert.ok(findElement(manualRow, (el) => el.props?.['data-dsm-status'] === 'done'), 'green done dot restored')
  const icon = fake.components.get('sidebar.panellist#session-map')({ size: 18 })
  assert.equal(icon.props['data-dsm-unread-count'], '1')
  // One-shot prime: later session churn must not re-load the sidecar.
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(
    fake.calls.rpc.filter((call) => call.endpoint === 'map.load').length,
    1,
    'the page-start prime runs exactly once',
  )
  fake.dispose()
})

test('pollDelta backstop: an unloaded map store is hydrated before the delta (refresh fallback)', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx({
    rpcCall: (endpoint) => {
      if (endpoint === 'map.load') {
        return { ok: true, value: hostMapValue({ manualUnread: { 'session-manual': 7000 } }) }
      }
      if (endpoint === 'map.delta') return { ok: true, value: { revision: 2 } }
      return { ok: true, value: {} }
    },
  })
  const rows = [
    unreadRow('session-current', { retainedBy: { mainView: 1 }, updatedAt: 100 }),
    unreadRow('session-manual', { updatedAt: 200 }),
  ]
  fake.sessionsList.set({ ids: rows.map((row) => row.id), byId: Object.fromEntries(rows.map((row) => [row.id, row])), phase: 'ready' })
  fake.workspacesList.set({
    items: [{ workspaceId: 'w-current', path: ROOT, title: 'demo', sessionIds: rows.map((row) => row.id) }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
  })
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  // Called before the prime timer can run: the map store is NOT loaded yet, so the
  // periodic poll itself must `ensureLoaded()` first and only then request a delta.
  await api.map.pollDelta()
  assert.ok(fake.calls.rpc.some((call) => call.endpoint === 'map.load'), 'pollDelta hydrated via map.load')
  assert.ok(fake.calls.rpc.some((call) => call.endpoint === 'map.delta'), 'a delta is still requested after hydration')
  assert.equal(
    await waitForCondition(() => api.unread().manualIds.includes('session-manual')),
    true,
    'manualUnread from the hydrated snapshot reaches unread()',
  )
  fake.dispose()
})

test('manual unread wiring: DOM marker, menu action values, i18n labels and reused green visuals', () => {
  // context-menu action values (§8A.3): mark-unread / mark-read
  assert.ok(CLIENT_CODE.includes("menuAction: 'mark-unread'"))
  assert.ok(CLIENT_CODE.includes("menuAction: 'mark-read'"))
  assert.ok(CLIENT_CODE.includes("'data-dsm-menu-action': item.menuAction"))
  // both menu builders share buildMenuItemsForSession (tree row + map card)
  assert.ok(CLIENT_CODE.includes('buildMenuItemsForSession(deps, row)'))
  assert.ok(CLIENT_CODE.includes('buildMenuItemsForSession(deps, sessions.byId?.[node.id]'))
  // i18n labels
  assert.ok(CLIENT_CODE.includes("markUnread: '标为未读'") && CLIENT_CODE.includes("markRead: '标为已读'"))
  assert.ok(CLIENT_CODE.includes("markUnread: 'Mark as unread'") && CLIENT_CODE.includes("markRead: 'Mark as read'"))
  // RPCs: optimistic + retried
  assert.ok(CLIENT_CODE.includes("rpc.call('map.markUnread'"))
  assert.ok(CLIENT_CODE.includes('clearManual: true'))
  assert.ok(CLIENT_CODE.includes("'data-dsm-unread-manual': '1'"))
  assert.ok(CLIENT_CODE.includes('String(unreadEntryAt(unreadEntry))'))
  // green visuals stay keyed on data-dsm-unread only (manual inherits them unchanged)
  assert.ok(CLIENT_CODE.includes('.dsm-card[data-dsm-unread="1"]{background:'), 'card green background rule untouched')
})

// ---------------------------------------------------------------- knowledge UX v2 (client)
/** Walk a React-element tree produced by the stubbed factory. */
function findElementIn(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementIn(child, predicate)
      if (found) return found
    }
    return undefined
  }
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const found = findElementIn(child, predicate)
    if (found) return found
  }
  return undefined
}

/**
 * Deep element search: function components are expanded inline. The stub React
 * factory has no reconciler, so `footer` props (and nested components) would
 * otherwise stay invisible to a pure element-tree walk.
 */
function findDeep(node, predicate, depth = 0) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findDeep(child, predicate, depth)
      if (found) return found
    }
    return undefined
  }
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const found = findDeep(child, predicate, depth)
    if (found) return found
  }
  if (depth < 6 && typeof node.type === 'function') {
    try {
      return findDeep(node.type(node.props), predicate, depth + 1)
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Apply the plugin on a fresh fake ctx (each test gets an isolated global harness). */
function applyFresh(options = {}) {
  const fresh = loadClient()
  const fake = createFakeCtx(options)
  fresh.plugin.apply(fake.ctx)
  return { fresh, fake, api: fresh.window.__dsm_test }
}

/** Let the async generation pipeline (two awaited RPCs) settle. */
async function flushAsync(turns = 10) {
  for (let index = 0; index < turns; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** Fake native link element for `resolveNativeFileLink` samples. */
function makeLinkElement(attrs, parent) {
  return {
    attributes: attrs,
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    parentElement: parent ?? null,
  }
}

/** Render one pushed dialog through the real overlay host component. */
function renderPushedDialog(fake, dialogType) {
  const host = fake.components.get('shell.overlay#session-map.overlays')
  assert.equal(typeof host, 'function', 'overlay host registered')
  const element = findDeep(host(), (node) => typeof node.type === 'function' && node.props?.dialog?.type === dialogType)
  assert.ok(element, `dialog ${dialogType} is rendered by the overlay host`)
  return element.type(element.props)
}

test('knowledge UX v2: pending placeholder node + synthesized knowledge edge', () => {
  const pending = {
    draftId: 'draft-1',
    title: '用户标题',
    sourceKind: 'session',
    sourceId: 'session-parent',
    sourceTitle: 'Parent',
    createdAt: 900,
  }
  const node = model.pendingKnowledgeNode(pending, { titleFallback: '生成中的知识条目' })
  assert.equal(node.key, 'pending-knowledge:draft-1')
  assert.equal(node.id, 'pending-knowledge:draft-1')
  assert.equal(node.kind, 'knowledge')
  assert.equal(node.pending, true)
  assert.equal(node.running, true)
  assert.equal(node.title, '用户标题')
  assert.equal(node.sourceSessionId, 'session-parent')
  assert.equal(node.updatedAt, 900)

  // empty title → localized fallback ("生成中的知识条目")
  const unnamed = model.pendingKnowledgeNode(
    { draftId: 'draft-2', sourceKind: 'session', sourceId: 'session-parent', createdAt: 1 },
    { titleFallback: '生成中的知识条目' },
  )
  assert.equal(unnamed.title, '生成中的知识条目')
  assert.equal(model.pendingKnowledgeNode({}, {}), undefined)
  assert.equal(model.isPendingKnowledgeId('pending-knowledge:x'), true)
  assert.equal(model.isPendingKnowledgeId('kn-1'), false)

  // graph: placeholder hangs off the source session and is laid out to its right
  const graph = model.buildGraph(baseGraphInput({ pendingKnowledge: [pending], pendingKnowledgeTitle: '生成中的知识条目' }))
  const key = 'pending-knowledge:draft-1'
  assert.ok(graph.byKey.has(key), 'placeholder is a map node')
  assert.ok(edgeByKind(graph, 'knowledge', 'session:session-parent', key), 'synthesized knowledge edge from the source')
  assert.equal(graph.parentOf.get(key), 'session:session-parent')
  const layout = model.computeLayout(graph)
  assert.ok(layout.positions[key].x > layout.positions['session:session-parent'].x, 'placeholder appears right of the source')
  // removal: without pending input the placeholder disappears (spec §2/§4)
  assert.equal(model.buildGraph(baseGraphInput()).byKey.has(key), false)
})

test('knowledge UX v2: knowledgeLinks → deduped wiki reference edges (never layout parents)', () => {
  const knowledge = [
    { id: 'k-a', title: 'A', path: 'session-map-knowledge/a.md', createdAt: 1, updatedAt: 1, source: { kind: 'session', id: 'session-parent', title: 'Parent' } },
    { id: 'k-b', title: 'B', path: 'session-map-knowledge/b.md', createdAt: 2, updatedAt: 2, source: { kind: 'knowledge', id: 'k-a', title: 'A' } },
    { id: 'k-c', title: 'C', path: 'session-map-knowledge/c.md', createdAt: 3, updatedAt: 3, source: null },
  ]
  const input = baseGraphInput({
    knowledge,
    references: [{ fromSessionId: 'session-parent', toKind: 'knowledge', toId: 'k-a', firstSeenAt: 5 }],
    knowledgeLinks: [
      { fromId: 'k-a', toId: 'k-b' },
      { fromId: 'k-a', toId: 'k-b' }, // duplicate
      { fromId: 'k-b', toId: 'k-b' }, // self link
      { fromId: 'k-a', toId: 'missing' }, // unresolved target
      { fromId: 'k-c', toId: 'k-a' },
    ],
  })
  const graph = model.buildGraph(input)
  const wiki = graph.edges.filter((edge) => edge.wiki === true)
  assert.deepEqual(
    wiki.map((edge) => `${edge.from}->${edge.to}`).sort(),
    ['knowledge:k-a->knowledge:k-b', 'knowledge:k-c->knowledge:k-a'],
    'wiki edges are deduped; self/unresolved skipped',
  )
  assert.equal(wiki.every((edge) => edge.kind === 'reference'), true)
  // coexists with index reference edges
  assert.ok(edgeByKind(graph, 'reference', 'session:session-parent', 'knowledge:k-a'), 'session→knowledge reference edge stays')
  // never participates in the hierarchy/layout
  assert.equal(graph.parentOf.get('knowledge:k-a'), 'session:session-parent')
  assert.equal(graph.parentOf.get('knowledge:k-c'), 'root')
  const withWiki = model.computeLayout(graph)
  const withoutWiki = model.computeLayout(model.buildGraph({ ...input, knowledgeLinks: [] }))
  assert.deepEqual(withWiki.positions, withoutWiki.positions, 'wiki edges do not move cards')
  // shape normalization helper
  assert.deepEqual(model.normalizeKnowledgeLinks([{ fromId: ' a ', toId: 'b' }, { fromId: 'a', toId: 'b' }, { fromId: 'x' }]), [
    { fromId: 'a', toId: 'b' },
  ])
})

test('knowledge UX v2: knowledge unread storage + card state (never shared with session unread)', () => {
  assert.equal(model.knowledgeUnreadStorageKey('ws-1'), 'dsh-session-map.knowledgeUnread.ws-1')
  assert.equal(model.knowledgeUnreadStorageKey(), 'dsh-session-map.knowledgeUnread.default')
  const written = model.setKnowledgeUnread({ bad: 'x' }, 'k-1', 1234)
  assert.deepEqual(written, { 'k-1': 1234 })
  const both = model.setKnowledgeUnread(written, 'k-2', 2000)
  const entries = model.knowledgeUnreadEntries(both)
  assert.deepEqual(entries.ids, ['k-1', 'k-2'])
  assert.equal(entries.count, 2)
  const cleared = model.clearKnowledgeUnread(both, 'k-1')
  assert.deepEqual(cleared, { 'k-2': 2000 })
  assert.notEqual(cleared, both, 'helpers are immutable (new object every write)')
  // card state drives `data-dsm-state`
  assert.equal(model.knowledgeCardState({ id: 'k-1', pending: true }, new Set()), 'generating')
  assert.equal(model.knowledgeCardState({ id: 'k-1' }, new Set(['k-1'])), 'unread')
  assert.equal(model.knowledgeCardState({ id: 'k-1' }, new Set()), 'read')
  // localStorage round-trip per workspace key
  const fresh = loadClient()
  assert.deepEqual(fresh.model.readKnowledgeUnreadStorage('ws-1'), {})
  fresh.model.writeKnowledgeUnreadStorage('ws-1', { 'k-1': 42 })
  assert.deepEqual(fresh.model.readKnowledgeUnreadStorage('ws-1'), { 'k-1': 42 })
  fresh.model.writeKnowledgeUnreadStorage('ws-1', {})
  assert.equal(fresh.storage.getItem('dsh-session-map.knowledgeUnread.ws-1'), null)
  // rendering hook: unread → native "done" green dot; generating → native spinner
  assert.ok(CLIENT_CODE.includes("'data-dsm-knowledge-unread': '1'"))
  assert.ok(CLIENT_CODE.includes("'data-dsm-knowledge-id'"))
  assert.ok(CLIENT_CODE.includes("'data-dsm-source-session-id'"))
  assert.ok(CLIENT_CODE.includes("'data-dsm-pending': '1'"))
})

test('knowledge UX v2: native resource addresses + resolveNativeFileLink samples', () => {
  assert.equal(
    model.nativeFileResourceAddress('session-1', 'session-map-knowledge/知识 条目.md'),
    'dsh-resource://file/session/session-1/session-map-knowledge/%E7%9F%A5%E8%AF%86%20%E6%9D%A1%E7%9B%AE.md',
  )
  assert.equal(
    model.nativeFileResourceAddress('session-1', 'a:b/c.md'),
    'dsh-resource://file/session/session-1/a:b/c.md',
    'colon stays literal, other characters are segment-encoded',
  )
  assert.equal(model.nativeFileResourceAddress('', 'a.md'), '')

  assert.deepEqual(
    model.resolveNativeFileLink(
      makeLinkElement({
        href: 'dsh-resource://file/session/session-42/session-map-knowledge/%E4%BC%9A%E8%AF%9D%20%E5%9C%B0%E5%9B%BE.md',
      }),
    ),
    { path: 'session-map-knowledge/会话 地图.md', sessionId: 'session-42' },
  )
  // wrapper carries the resource uri; the pointer target is an inner element
  const wrapper = makeLinkElement({
    'data-resource-uri': 'dsh-resource://file/session/session-7/docs/a.md',
    'data-session-id': 'session-7',
  })
  assert.deepEqual(model.resolveNativeFileLink(makeLinkElement({}, wrapper)), { path: 'docs/a.md', sessionId: 'session-7' })
  // plain data-* carriers
  assert.deepEqual(model.resolveNativeFileLink(makeLinkElement({ 'data-file-path': 'docs/b.md' })), { path: 'docs/b.md' })
  assert.deepEqual(model.resolveNativeFileLink(makeLinkElement({ 'data-dsh-path': 'docs/c.md', 'data-dsh-session-id': 's-9' })), {
    path: 'docs/c.md',
    sessionId: 's-9',
  })
  // query/anchor fragments and Windows absolute paths
  assert.deepEqual(model.resolveNativeFileLink(makeLinkElement({ href: 'dsh-resource://file/session/s/a.md?x=1#L9' })), {
    path: 'a.md',
    sessionId: 's',
  })
  assert.deepEqual(model.resolveNativeFileLink(makeLinkElement({ 'data-file-path': 'D:\\ws\\doc.md' })), { path: 'D:/ws/doc.md' })
  // native chat link DOM (DSH UI evidence): a file-link <button> carries
  // the absolute path in `title` (class hash changes; there is no href/data-*)
  assert.deepEqual(
    model.resolveNativeFileLink(makeLinkElement({ class: '_fileMention_1ypvv_85 _fileLink_1ypvv_59', title: 'D:/fixture/ws/docs/fix.md' })),
    { path: 'D:/fixture/ws/docs/fix.md' },
  )
  // ...and a generic `button[title]` whose title is a .md path is accepted too
  assert.deepEqual(model.resolveNativeFileLink(makeLinkElement({ title: 'C:\\ws\\a.md', tagName: 'BUTTON' })), { path: 'C:/ws/a.md' })
  // real assistant Markdown file link: button[title] inside [data-chat-flow], session id
  // from the [data-conversation-session] ancestor (DSH DOM recipe §3.2)
  const chatButton = makeLinkElement(
    { class: '_fileMention_1ypvv_85 _fileLink_1ypvv_59', title: 'D:/ws/docs/x.md', tagName: 'BUTTON' },
    makeLinkElement({ 'data-chat-flow': '' }, makeLinkElement({ 'data-conversation-session': 'session-42' })),
  )
  assert.deepEqual(model.resolveNativeFileLink(chatButton), { path: 'D:/ws/docs/x.md', sessionId: 'session-42' })
  assert.equal(model.resolveNativeFileLink(makeLinkElement({ title: 'just a tooltip' })), undefined)
  // non-links are ignored
  assert.equal(model.resolveNativeFileLink(makeLinkElement({ href: 'https://example.com/a.md' })), undefined)
  assert.equal(model.resolveNativeFileLink(makeLinkElement({ href: '#' })), undefined)
  assert.equal(model.resolveNativeFileLink(null), undefined)
  assert.equal(model.isMarkdownPath('a/b.MD'), true)
  assert.equal(model.isMarkdownPath('a/b.md#x'), true)
  assert.equal(model.isMarkdownPath('a/b.txt'), false)
})

test('knowledge UX v2: knowledge-doc path helpers (dir gate + session fallback chain)', () => {
  assert.equal(model.isUnderKnowledgeDir('D:\\ws\\demo\\session-map-knowledge\\a.md', 'D:\\ws\\demo'), true)
  assert.equal(model.isUnderKnowledgeDir('D:\\ws\\demo\\docs\\a.md', 'D:\\ws\\demo'), false)
  assert.equal(model.isUnderKnowledgeDir('D:\\ws\\demo\\session-map-knowledge', 'D:\\ws\\demo'), false)
  assert.equal(model.toWorkspaceAbsolutePath('D:\\ws\\demo', 'session-map-knowledge/a.md'), 'D:/ws/demo/session-map-knowledge/a.md')
  assert.equal(model.toWorkspaceAbsolutePath('D:\\ws\\demo', 'D:\\ws\\demo\\x.md'), 'D:/ws/demo/x.md')
  assert.equal(model.toWorkspaceAbsolutePath('D:\\ws\\demo', './docs/a.md'), 'D:/ws/demo/docs/a.md')
  assert.equal(model.knowledgeDocPathFromProps({ absolutePath: 'D:\\ws\\a.md' }), 'D:\\ws\\a.md')
  assert.equal(model.knowledgeDocPathFromProps({ resource: { path: 'D:\\ws\\b.md' } }), 'D:\\ws\\b.md')
  assert.equal(model.knowledgeDocPathFromProps({}), undefined)

  const doc = { source: { kind: 'session', id: 'src-session' } }
  assert.equal(model.resolveKnowledgeResourceSession({ doc, currentSessionId: 'cur' }), 'cur', 'current session wins')
  assert.equal(
    model.resolveKnowledgeResourceSession({ doc, workspaceRoot: ROOT, sessions: [sessionRow('other', { cwd: ROOT })] }),
    'src-session',
    'then the knowledge source session',
  )
  assert.equal(
    model.resolveKnowledgeResourceSession({ doc: { source: null }, workspaceRoot: ROOT, sessions: [sessionRow('other', { cwd: ROOT })] }),
    'other',
    'then any session in the workspace',
  )
})

test('knowledge UX v2: generate dialog defaults + confirm closes immediately + placeholder appears', async () => {
  const rpcCalls = []
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      rpcCalls.push({ endpoint, payload })
      if (endpoint === 'knowledge.generate') return { ok: true, value: { draft: { title: '模型标题', markdown: '# body' } } }
      if (endpoint === 'knowledge.save') return { ok: true, value: { id: 'kn-gen', path: 'D:\\ws\\demo\\session-map-knowledge\\gen.md', title: '模型标题' } }
      return { ok: true, value: {} }
    },
  })
  const zh = model.defaultKnowledgeInstructions.zh
  assert.equal(zh, '精简的总结会话，生成未来可被复用的知识条目，确保未来引用知识条目就能获得所有上下文要点')
  assert.equal(typeof model.defaultKnowledgeInstructions.en, 'string')
  assert.notEqual(model.defaultKnowledgeInstructions.en, zh)

  api.ui.openGenerateForSession('session-current')
  const dialogTree = renderPushedDialog(fake, 'knowledge-generate')
  const notes = findDeep(dialogTree, (element) => element.props?.['data-dsm-field'] === 'generate-notes')
  assert.ok(notes, 'notes textarea rendered')
  assert.equal(notes.props.value, zh, 'notes textarea starts with the reusable prompt (editable, not locked)')
  const topic = findDeep(dialogTree, (element) => element.props?.['data-dsm-field'] === 'generate-topic')
  assert.equal(topic.props.value === undefined || topic.props.value === '', true, 'title field keeps its old empty default')

  const confirm = findDeep(dialogTree, (element) => element.props?.['data-dsm-action'] === 'generate-confirm')
  assert.ok(confirm, 'primary generate button rendered')
  confirm.props.onClick()
  assert.deepEqual(api.ui.dialogs(), [], 'confirm closes the dialog immediately (no second confirm step)')
  const pending = api.pendingKnowledge()
  assert.equal(pending.length, 1, 'placeholder card is registered synchronously')
  assert.equal(pending[0].title, '生成中的知识条目')
  assert.equal(pending[0].sourceSessionId, 'session-current')
  assert.equal(pending[0].state, 'generating')

  await flushAsync()
  const generate = rpcCalls.find((call) => call.endpoint === 'knowledge.generate')
  assert.equal(generate.payload.instructions, zh, 'default notes travel as instructions unless cleared')
  assert.equal('topic' in generate.payload, false, 'empty title is omitted (old behavior kept)')
  const save = rpcCalls.find((call) => call.endpoint === 'knowledge.save')
  assert.equal(save.payload.title, '模型标题')
  assert.deepEqual(save.payload.source, { kind: 'session', id: 'session-current', title: 'Current' })
  assert.equal(api.pendingKnowledge().length, 0, 'placeholder is replaced after auto-save')
  assert.deepEqual(api.knowledgeUnread().ids, ['kn-gen'], 'saved knowledge starts unread (green dot)')
  assert.ok(api.ui.toasts().some((toast) => toast.message.includes('知识已保存')))
  fake.dispose()
})

test('knowledge UX v2: async generation pipeline (cleared notes, auto-save, unread, map refresh)', async () => {
  const rpcCalls = []
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      rpcCalls.push({ endpoint, payload })
      if (endpoint === 'knowledge.generate') return { ok: true, value: { draft: { title: '自动标题', markdown: '# 正文' } } }
      if (endpoint === 'knowledge.save') return { ok: true, value: { id: 'kn-1', path: 'D:\\ws\\demo\\session-map-knowledge\\a.md', title: '自动标题', createdAt: 123 } }
      if (endpoint === 'map.load') {
        return {
          ok: true,
          value: {
            revision: 3,
            workspaceKey: 'wk-1',
            knowledge: [
              {
                id: 'kn-1',
                title: '自动标题',
                path: 'D:\\ws\\demo\\session-map-knowledge\\a.md',
                source: { kind: 'session', id: 'session-current', title: 'Current' },
                createdAt: 123,
                updatedAt: 123,
              },
            ],
            knowledgeLinks: [],
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  const started = await api.generateFromDialog({ sourceSessionId: 'session-current', title: '用户标题', notes: '' })
  assert.equal(started.ok, true)
  assert.ok(started.draftId)
  assert.equal(started.key, `pending-knowledge:${started.draftId}`)
  assert.equal(api.pendingKnowledge()[0].title, '用户标题')

  await flushAsync()
  const generate = rpcCalls.find((call) => call.endpoint === 'knowledge.generate')
  assert.equal('instructions' in generate.payload, false, 'cleared notes → request carries no instructions')
  assert.equal(generate.payload.topic, '用户标题')
  const save = rpcCalls.find((call) => call.endpoint === 'knowledge.save')
  assert.equal(save.payload.title, '自动标题', 'draft title wins over the user title')
  assert.equal(save.payload.markdown, '# 正文')
  assert.deepEqual(save.payload.source, { kind: 'session', id: 'session-current', title: 'Current' })
  assert.equal(api.pendingKnowledge().length, 0)
  assert.deepEqual(api.knowledgeUnread().ids, ['kn-1'])

  const ready = await api.map.ready()
  assert.ok(ready.nodes.some((node) => node.key === 'knowledge:kn-1'), 'real knowledge card replaces the placeholder')
  assert.ok(ready.edges.some((edge) => edge.from === 'session:session-current' && edge.to === 'knowledge:kn-1' && edge.kind === 'knowledge'))
  // notes provided by the caller are forwarded
  rpcCalls.length = 0
  await api.generateFromDialog({ sourceSessionId: 'session-current', title: '', notes: '额外要求' })
  await flushAsync()
  const custom = rpcCalls.find((call) => call.endpoint === 'knowledge.generate')
  assert.equal(custom.payload.instructions, '额外要求')
  assert.equal('topic' in custom.payload, false)
  fake.dispose()
})

test('knowledge UX v2: generation failure removes the placeholder; save failure opens a prefilled editor', async () => {
  // (a) generation itself fails → placeholder removed, alert + retry hint
  const failed = applyFresh({
    rpcCall: (endpoint) => {
      if (endpoint === 'knowledge.generate') return { ok: false, error: { code: 'E_LLM_UNAVAILABLE', message: '模型没有返回任何内容' } }
      return { ok: true, value: {} }
    },
  })
  await failed.api.generateFromDialog({ sourceSessionId: 'session-current', title: 'T', notes: '' })
  assert.equal(failed.api.pendingKnowledge().length, 1)
  await flushAsync()
  assert.equal(failed.api.pendingKnowledge().length, 0, 'failed generation removes the placeholder')
  assert.deepEqual(failed.api.ui.dialogs().map((dialog) => dialog.type), ['alert'])
  assert.ok(failed.api.ui.toasts().some((toast) => toast.message.includes('再次')), 'retry hint toast')
  assert.deepEqual(failed.api.knowledgeUnread().ids, [])
  failed.fake.dispose()

  // (b) generation succeeds but knowledge.save fails → prefilled editor, nothing lost
  const saveFailed = applyFresh({
    rpcCall: (endpoint) => {
      if (endpoint === 'knowledge.generate') return { ok: true, value: { draft: { title: '草稿标题', markdown: '# 草稿正文' } } }
      if (endpoint === 'knowledge.save') return { ok: false, error: { code: 'E_WRITE', message: '磁盘只读' } }
      return { ok: true, value: {} }
    },
  })
  await saveFailed.api.generateFromDialog({ sourceSessionId: 'session-current', title: 'T', notes: '' })
  await flushAsync()
  assert.equal(saveFailed.api.pendingKnowledge().length, 0, 'placeholder removed before the editor opens')
  const dialogs = saveFailed.api.ui.dialogs()
  assert.equal(dialogs.length, 1)
  assert.equal(dialogs[0].type, 'knowledge-preview')
  assert.equal(dialogs[0].title, '保存生成的知识')
  const editor = renderPushedDialog(saveFailed.fake, 'knowledge-preview')
  const titleField = findDeep(editor, (element) => element.props?.['data-dsm-field'] === 'knowledge-title')
  const markdownField = findDeep(editor, (element) => element.props?.['data-dsm-field'] === 'knowledge-markdown')
  assert.equal(titleField.props.value, '草稿标题', 'editor is prefilled with the generated title')
  assert.equal(markdownField.props.value, '# 草稿正文', 'editor is prefilled with the generated markdown')
  assert.ok(findDeep(editor, (element) => element.props?.['data-dsm-hint'] === 'editor'), 'editor explains that a save is needed')
  assert.deepEqual(saveFailed.api.knowledgeUnread().ids, [])
  saveFailed.fake.dispose()
})

test('knowledge UX v2: double-click knowledge opens the native sidebar preview and clears unread', async () => {
  const opened = []
  const sidebarRight = {
    openResource(address, options) {
      opened.push({ address, options })
      return { ok: true }
    },
  }
  const { fake, api } = applyFresh({ sidebarRight })
  api.map.hostOverride({
    workspaceKey: 'wk-1',
    knowledge: [
      { id: 'kn-a', title: 'A', path: 'D:\\ws\\demo\\session-map-knowledge\\a.md', source: { kind: 'session', id: 'session-source', title: 'Source' } },
    ],
    knowledgeLinks: [],
  })
  api.markKnowledgeUnread('kn-a')
  assert.deepEqual(api.knowledgeUnread().ids, ['kn-a'])

  const result = await api.openKnowledge('kn-a')
  assert.equal(result.ok, true)
  assert.equal(result.native, true)
  assert.equal(opened.length, 1)
  assert.equal(opened[0].address, 'dsh-resource://file/session/session-current/D:/ws/demo/session-map-knowledge/a.md', 'absolute path address (current session preferred)')
  assert.deepEqual(opened[0].options, { params: { line: 1 } })
  assert.deepEqual(api.knowledgeUnread().ids, [], 'opening the native preview clears the green dot')

  // pending placeholder: no document to read → toast, no sidebar call
  api.map.hostOverride({ workspaceKey: 'wk-1', knowledge: [], knowledgeLinks: [] })
  opened.length = 0
  const pendingResult = await api.openKnowledge('pending-knowledge:draft-x')
  assert.equal(pendingResult.pending, true)
  assert.equal(opened.length, 0)
  assert.ok(api.ui.toasts().some((toast) => toast.message === '知识条目还在生成中，请稍候'))
  fake.dispose()
})

test('knowledge UX v2: reading from the map panel reveals the chat sidebar before the native preview', async () => {
  // DSH's sidebarRight has no on-screen Session while a non-chat panel (the map) is
  // active and refuses to navigate; the client must leave the map (same session) and
  // retry instead of falling back to the plugin editor.
  const opened = []
  const fresh = loadClient()
  const fake = createFakeCtx({
    sidebarRight: {
      openResource(address) {
        if ((fake.panelInfo.getSnapshot().activePanelId ?? null) !== null) {
          throw new Error('sidebarRight: no session surface is mounted')
        }
        opened.push(address)
        return { ok: true }
      },
    },
  })
  fresh.plugin.apply(fake.ctx)
  const api = fresh.window.__dsm_test
  fake.panelInfo.set({ activePanelId: 'session-map' })
  api.map.hostOverride({
    workspaceKey: 'wk-1',
    knowledge: [{ id: 'kn-m', title: 'M', path: 'D:\\ws\\demo\\session-map-knowledge\\m.md' }],
    knowledgeLinks: [],
  })
  const result = await api.openKnowledge('kn-m')
  assert.equal(result.ok, true)
  assert.equal(result.native, true)
  assert.equal(result.via, 'chat-panel')
  assert.equal(fake.panelInfo.getSnapshot().activePanelId, null, 'the map panel is left for the chat view')
  assert.deepEqual(opened, ['dsh-resource://file/session/session-current/D:/ws/demo/session-map-knowledge/m.md'])
  assert.deepEqual(api.ui.dialogs(), [], 'no plugin editor fallback')
  fake.dispose()
})

test('knowledge UX v2: openKnowledge falls back to the editor when the native preview is unavailable', async () => {
  const { fake, api } = applyFresh({ rpcCall: (endpoint) => {
    if (endpoint === 'knowledge.read') return { ok: true, value: { id: 'kn-f', title: 'F', path: 'D:\\ws\\demo\\session-map-knowledge\\f.md', markdown: '# fallback' } }
    return { ok: true, value: {} }
  } })
  api.map.hostOverride({
    workspaceKey: 'wk-1',
    knowledge: [{ id: 'kn-f', title: 'F', path: 'D:\\ws\\demo\\session-map-knowledge\\f.md' }],
    knowledgeLinks: [],
  })
  const result = await api.openKnowledge('kn-f')
  assert.equal(result.ok, true)
  assert.equal(result.editor, true)
  assert.ok(api.ui.toasts().some((toast) => toast.message.includes('原生文档预览不可用')))
  const dialogs = api.ui.dialogs()
  assert.equal(dialogs[0].type, 'knowledge-preview')
  assert.equal(dialogs[0].title, '编辑知识条目')
  fake.dispose()
})

test('knowledge UX v2: native document actions slot renders Edit only for knowledge .md', () => {
  const { fake } = applyFresh()
  const entry = fake.registered.find((options) => options.name === 'sidebar.right.tab.document.actions')
  assert.ok(entry, 'document action slot registered')
  assert.equal(entry.id, 'dsm-knowledge-edit')
  assert.equal(entry.order, 5, 'list slot order (open-in-app stays 0)')
  assert.equal(typeof entry.inject, 'function')
  assert.deepEqual(entry.inject('session-current'), { sessionId: 'session-current' })
  const action = fake.components.get('sidebar.right.tab.document.actions#dsm-knowledge-edit')
  assert.equal(typeof action, 'function')
  const inside = action({ absolutePath: 'D:\\ws\\demo\\session-map-knowledge\\a.md' })
  assert.ok(inside, 'Edit renders for a knowledge markdown document')
  assert.equal(inside.props['data-dsm-action'], 'edit-knowledge')
  assert.equal(inside.props['data-dsm-kb-path'], 'D:/ws/demo/session-map-knowledge/a.md')
  assert.equal(inside.props.title, '编辑')
  assert.equal(action({ absolutePath: 'D:\\ws\\demo\\docs\\a.md' }), null, 'non-knowledge documents stay read-only')
  assert.equal(action({ absolutePath: 'D:\\ws\\demo\\session-map-knowledge\\a.txt' }), null)
  // the native preview may expose a resource URL / workspace-relative path instead
  const viaUrl = action({ url: 'dsh-resource://file/session/session-current/session-map-knowledge/b.md' })
  assert.ok(viaUrl, 'resource URL props are resolved against the workspace root')
  assert.equal(viaUrl.props['data-dsm-action'], 'edit-knowledge')
  assert.ok(action({ path: 'session-map-knowledge/c.md' }), 'workspace-relative path props are accepted')
  assert.equal(action({}), null)
  fake.dispose()
})

test('knowledge UX v2: right-clicking a native chat md link offers adoption; dispose removes the hook', async () => {
  const rpcCalls = []
  const { fresh, fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      rpcCalls.push({ endpoint, payload })
      if (endpoint === 'knowledge.adopt') {
        return { ok: true, value: { id: 'kn-adopt', title: '外部文档', path: 'D:\\ws\\demo\\session-map-knowledge\\x.md', copied: true } }
      }
      return { ok: true, value: {} }
    },
  })
  const listeners = fresh.document.listeners.filter((entry) => entry.type === 'contextmenu' && entry.capture === true)
  assert.equal(listeners.length, 1, 'exactly one capturing contextmenu listener is installed')
  const handler = listeners[0].handler

  // markdown link → menu with the adopt entry, native menu suppressed
  const link = makeLinkElement({ href: 'dsh-resource://file/session/session-current/docs/a.md' })
  // fake the native DOM ancestors the adoption hook requires (`closest`)
  link.closest = (selector) => {
    if (selector.includes('data-chat-flow')) return { attrs: { 'data-chat-flow': '' } }
    return null
  }
  const prevented = []
  handler({ target: link, clientX: 40, clientY: 60, preventDefault: () => prevented.push('prevent'), stopPropagation: () => prevented.push('stop') })
  assert.deepEqual(prevented, ['prevent', 'stop'])
  const menu = api.ui.menu()
  assert.equal(menu.kind, 'adopt-knowledge')
  assert.deepEqual(menu.items.map((item) => item.id), ['adopt-knowledge'])
  assert.equal(menu.items[0].label, '引申为本会话的知识条目')

  // adopt through the real action: RPC + toast + map refresh
  const result = await api.adoptKnowledge({ path: 'docs/a.md' })
  assert.equal(result.ok, true)
  assert.equal(result.copied, true)
  const adoptCall = rpcCalls.find((call) => call.endpoint === 'knowledge.adopt')
  assert.deepEqual(adoptCall.payload, { workspaceRoot: ROOT, path: 'docs/a.md', sessionId: 'session-current' })
  assert.ok(rpcCalls.some((call) => call.endpoint === 'map.load'), 'map data is refreshed after adoption')
  assert.ok(api.ui.toasts().some((toast) => toast.message === '已引申为会话知识条目'))
  assert.deepEqual(api.knowledgeUnread().ids, ['kn-adopt'], 'adopted knowledge starts unread')

  // non-markdown right-clicks are not intercepted
  prevented.length = 0
  handler({ target: makeLinkElement({ href: 'dsh-resource://file/session/session-current/docs/a.txt' }), preventDefault: () => prevented.push('prevent') })
  assert.deepEqual(prevented, [], 'non-md links keep their native behaviour')
  prevented.length = 0
  handler({ target: makeLinkElement({ href: 'https://example.com/page' }), preventDefault: () => prevented.push('prevent') })
  assert.deepEqual(prevented, [])

  fake.dispose()
  assert.equal(fresh.document.listeners.filter((entry) => entry.type === 'contextmenu').length, 0, 'listener removed on dispose')
})

test('knowledge UX v2: adopt RPC failure degrades to a toast (Host not ready)', async () => {
  const { fake, api } = applyFresh({
    rpcCall: (endpoint) => {
      if (endpoint === 'knowledge.adopt') return { ok: false, error: { code: 'E_NOT_FOUND', message: '文件不存在' } }
      return { ok: true, value: {} }
    },
  })
  const result = await api.adoptKnowledge({ path: 'docs/missing.md' })
  assert.equal(result.ok, false)
  assert.ok(api.ui.toasts().some((toast) => toast.message.includes('引申失败') && toast.message.includes('E_NOT_FOUND')))
  fake.dispose()
})

test('knowledge UX v2: map.load knowledgeLinks surface as wiki edges in map.ready()', async () => {
  const knowledge = [
    { id: 'k1', title: 'K1', path: 'session-map-knowledge/k1.md', createdAt: 1, updatedAt: 1 },
    { id: 'k2', title: 'K2', path: 'session-map-knowledge/k2.md', createdAt: 2, updatedAt: 2 },
  ]
  const { fake, api } = applyFresh({
    rpcCall: (endpoint) => {
      if (endpoint === 'map.load') {
        return { ok: true, value: { revision: 2, workspaceKey: 'wk-1', knowledge, knowledgeLinks: [{ fromId: 'k1', toId: 'k2' }] } }
      }
      return { ok: true, value: {} }
    },
  })
  const ready = await api.map.ready()
  assert.deepEqual(ready.knowledgeLinks, [{ fromId: 'k1', toId: 'k2' }])
  const wiki = ready.edges.filter((edge) => edge.wiki === true)
  assert.equal(wiki.length, 1)
  assert.equal(wiki[0].kind, 'reference')
  assert.equal(wiki[0].from, 'knowledge:k1')
  assert.equal(wiki[0].to, 'knowledge:k2')
  fake.dispose()
})

test('knowledge UX v2: knowledge unread persists per workspace key and is cleared on read', async () => {
  const { fresh, fake, api } = applyFresh({ sidebarRight: { openResource: () => ({ ok: true }) } })
  api.map.hostOverride({
    workspaceKey: 'wk-persist',
    knowledge: [{ id: 'kn-p', title: 'P', path: 'D:\\ws\\demo\\session-map-knowledge\\p.md' }],
    knowledgeLinks: [],
  })
  api.markKnowledgeUnread('kn-p')
  assert.deepEqual(api.knowledgeUnread().ids, ['kn-p'])
  const raw = fresh.storage.getItem('dsh-session-map.knowledgeUnread.wk-persist')
  assert.ok(raw, 'unread state is persisted under the workspace key')
  assert.ok(JSON.parse(raw)['kn-p'] > 0)
  await api.openKnowledge('kn-p')
  assert.deepEqual(api.knowledgeUnread().ids, [])
  assert.equal(fresh.storage.getItem('dsh-session-map.knowledgeUnread.wk-persist'), null, 'reading persists the cleared state')
  fake.dispose()
})

// ---------------------------------------------------------------- recorded fork lineage (platform 0.2.2)
// Official design change: ordinary forks no longer record `parentSession`, so the
// plugin records lineage for the forks it performs (docs/platform-0.2.2-upgrade.md).
test('buildGraph: recorded forkParents produce a fork edge marked recorded', () => {
  const sessions = [
    sessionRow('session-parent', { displayTitle: 'Parent', updatedAt: 100 }),
    sessionRow('session-child', { displayTitle: 'Child', updatedAt: 200 }),
  ]
  const input = {
    sessions,
    workspace: { workspaceId: 'w1', path: ROOT, title: 'demo', sessionIds: sessions.map((row) => row.id) },
    archivedSessionIds: [],
    knowledge: [],
    references: [],
    layout: { parents: {}, forkParents: { 'session-child': 'session-parent' } },
    options: { showSubagents: false, showArchived: true },
  }
  const graph = model.buildGraph(input)
  const edge = edgeByKind(graph, 'fork', 'session:session-parent', 'session:session-child')
  assert.ok(edge, 'recorded fork edge exists')
  assert.equal(edge.recorded, true)
  assert.equal(graph.parentOf.get('session:session-child'), 'session:session-parent')
  assert.equal(graph.roots.includes('session:session-child'), false, 'recorded child is not a root')
  assert.equal(graph.layoutChildrenOf.get('session:session-parent').includes('session:session-child'), true)
})

test('buildGraph: native parentId wins over recorded lineage; self/cycles are ignored', () => {
  const sessions = [
    sessionRow('session-native-parent', { displayTitle: 'Native', updatedAt: 100 }),
    sessionRow('session-other', { displayTitle: 'Other', updatedAt: 150 }),
    sessionRow('session-child', { displayTitle: 'Child', parentId: 'session-native-parent', updatedAt: 200 }),
  ]
  const graph = model.buildGraph({
    sessions,
    workspace: { workspaceId: 'w1', path: ROOT, title: 'demo', sessionIds: sessions.map((row) => row.id) },
    layout: { parents: {}, forkParents: { 'session-child': 'session-other' } },
    options: { showSubagents: false, showArchived: true },
  })
  assert.equal(graph.parentOf.get('session:session-child'), 'session:session-native-parent')
  assert.equal(edgeByKind(graph, 'fork', 'session:session-other', 'session:session-child'), undefined)
  assert.ok(edgeByKind(graph, 'root', 'root', 'session:session-other'))
  // a self-parenting record is ignored
  const selfGraph = model.buildGraph({
    sessions: [sessionRow('session-a', { updatedAt: 1 })],
    workspace: { workspaceId: 'w1', path: ROOT, title: 'demo', sessionIds: ['session-a'] },
    layout: { parents: {}, forkParents: { 'session-a': 'session-a' } },
    options: { showSubagents: false, showArchived: true },
  })
  assert.ok(edgeByKind(selfGraph, 'root', 'root', 'session:session-a'))
})

test('buildGraph: recorded parent missing from the graph degrades to a root edge', () => {
  const sessions = [sessionRow('session-child', { displayTitle: 'Child', updatedAt: 10 })]
  const graph = model.buildGraph({
    sessions,
    workspace: { workspaceId: 'w1', path: ROOT, title: 'demo', sessionIds: ['session-child'] },
    layout: { parents: {}, forkParents: { 'session-child': 'session-archived-parent' } },
    options: { showSubagents: false, showArchived: true },
  })
  assert.ok(edgeByKind(graph, 'root', 'root', 'session:session-child'))
  assert.equal(graph.edges.filter((edge) => edge.kind === 'fork').length, 0)
})

test('computeSidebarTreeLayers: recorded lineage fills the missing native parentId', () => {
  const byId = {
    'session-parent': sessionRow('session-parent', { displayTitle: 'Parent' }),
    'session-child': sessionRow('session-child', { displayTitle: 'Child' }),
    'session-other': sessionRow('session-other', { displayTitle: 'Other' }),
  }
  const layers = model.computeSidebarTreeLayers({
    byId,
    currentId: 'session-child',
    showSubagents: false,
    showArchived: true,
    workspaceRoot: ROOT,
    workspaceSessionIds: Object.keys(byId),
    forkParents: { 'session-child': 'session-parent' },
  })
  assert.equal(layers.parent?.id, 'session-parent', 'recorded parent is shown as the parent row')
  // on the parent's row, the recorded child counts as its child
  const parentLayers = model.computeSidebarTreeLayers({
    byId,
    currentId: 'session-parent',
    showSubagents: false,
    showArchived: true,
    workspaceRoot: ROOT,
    workspaceSessionIds: Object.keys(byId),
    forkParents: { 'session-child': 'session-parent' },
  })
  assert.deepEqual(parentLayers.children.map((row) => row.id), ['session-child'])
  // the recorded child is not offered as a top-level sibling
  assert.equal(parentLayers.siblings.some((row) => row.id === 'session-child'), false)
})



// ---------------------------------------------------------------- canvas 「增加已有知识」
// docs/canvas-add-existing-knowledge.md §1/§3: right-clicking BLANK canvas opens a
// single-item menu (「增加已有知识」) → pick an existing workspace Markdown file (or an
// absolute path outside the workspace) → the knowledge card is created at the
// right-click world position → the user can drag it under a session card afterwards.
const KNOWLEDGE_WS = 'D:\\ws\\demo'

test('canvas add existing knowledge: anchor → world coordinates, card centre, zoom promotion', () => {
  // screen point → world coordinates (canvas rect + pan/zoom), exactly the §3 formula
  assert.deepEqual(
    model.canvasAnchorOf({ clientX: 500, clientY: 300, rect: { left: 100, top: 50 }, view: { x: 40, y: 20, zoom: 2 } }),
    { clientX: 500, clientY: 300, worldX: 180, worldY: 115 },
  )
  // a degenerate zoom never divides by zero (defensive: view before first fit)
  assert.deepEqual(
    model.canvasAnchorOf({ clientX: 10, clientY: 10, rect: { left: 0, top: 0 }, view: { x: 0, y: 0, zoom: 0 } }),
    { clientX: 10, clientY: 10, worldX: 10, worldY: 10 },
  )
  // the CARD CENTRE lands on the click point (CARD_W 220 / CARD_H 92) and is rounded
  assert.deepEqual(model.knowledgePlacementOf({ worldX: 400, worldY: 300 }), { x: 290, y: 254 })
  assert.deepEqual(model.knowledgePlacementOf({ worldX: 400.4, worldY: 300.6 }), { x: 290, y: 255 })
  assert.deepEqual(model.knowledgePlacementOf({}), { x: -110, y: -46 })

  // below card mode (OVERVIEW_ZOOM 0.55) the zoom is promoted to 0.95 around the anchor:
  // the world point under the cursor keeps its screen position.
  assert.deepEqual(model.promoteZoomAtAnchor({ x: 0, y: 0, zoom: 0.4 }, { px: 200, py: 100 }), {
    x: -275,
    y: -137.5,
    zoom: 0.95,
  })
  // at/above card mode the view is untouched
  assert.equal(model.promoteZoomAtAnchor({ x: 0, y: 0, zoom: 0.55 }, { px: 10, py: 10 }), null)
  assert.equal(model.promoteZoomAtAnchor({ x: 5, y: 5, zoom: 1.4 }, { px: 10, py: 10 }), null)
  // custom target/threshold (the pure helper keeps DSH's clamp bounds)
  assert.deepEqual(model.promoteZoomAtAnchor({ x: 0, y: 0, zoom: 0.5 }, { px: 100, py: 100 }, { target: 1, threshold: 0.9 }), {
    x: -100,
    y: -100,
    zoom: 1,
  })
})

test('canvas browse: crumbs, parent and join handle drive and POSIX paths', () => {
  // docs v2 §1: 「此电脑」 first (path null = drive list), then one crumb per segment
  assert.deepEqual(model.browseCrumbs('C:\\Users\\x'), [
    { label: '此电脑', path: null },
    { label: 'C:', path: 'C:\\' },
    { label: 'Users', path: 'C:\\Users' },
    { label: 'x', path: 'C:\\Users\\x' },
  ])
  assert.deepEqual(model.browseCrumbs('/a/b'), [
    { label: '此电脑', path: null },
    { label: '/', path: '/' },
    { label: 'a', path: '/a' },
    { label: 'b', path: '/a/b' },
  ])
  // roots mode (empty path) is only 「此电脑」; the label is localizable by the dialog
  assert.deepEqual(model.browseCrumbs(''), [{ label: '此电脑', path: null }])
  assert.deepEqual(model.browseCrumbs(null), [{ label: '此电脑', path: null }])
  assert.deepEqual(model.browseCrumbs('C:\\', { rootLabel: 'This PC' }), [
    { label: 'This PC', path: null },
    { label: 'C:', path: 'C:\\' },
  ])
  assert.deepEqual(model.browseCrumbs('C:/Users/x').map((crumb) => crumb.path), [null, 'C:/', 'C:/Users', 'C:/Users/x'])

  // parentBrowsePath: a drive root's parent is null (→ roots list), POSIX root dir → '/'
  assert.equal(model.parentBrowsePath('C:\\Users'), 'C:\\')
  assert.equal(model.parentBrowsePath('C:\\Users\\x'), 'C:\\Users')
  assert.equal(model.parentBrowsePath('C:\\'), null)
  assert.equal(model.parentBrowsePath('/a/b'), '/a')
  assert.equal(model.parentBrowsePath('/a'), '/')
  assert.equal(model.parentBrowsePath('/'), null)
  assert.equal(model.parentBrowsePath(''), null)
  assert.equal(model.parentBrowsePath('C:/Users'), 'C:/')

  // joinBrowsePath never doubles the separator at a root
  assert.equal(model.joinBrowsePath('C:\\Users', 'x'), 'C:\\Users\\x')
  assert.equal(model.joinBrowsePath('C:\\', 'x'), 'C:\\x')
  assert.equal(model.joinBrowsePath('/', 'x'), '/x')
  assert.equal(model.joinBrowsePath('/a', 'b'), '/a/b')
  assert.equal(model.joinBrowsePath('C:/Users', 'x'), 'C:/Users/x')
  assert.equal(model.joinBrowsePath('C:\\Users', ''), 'C:\\Users')
  assert.equal(model.joinBrowsePath('', 'x'), 'x')
})

test('canvas browse: only .md files are offered, dirs first, sizes compact', () => {
  assert.equal(model.isMarkdownName('a.md'), true)
  assert.equal(model.isMarkdownName('A.MD'), true)
  assert.equal(model.isMarkdownName('note.md'), true)
  assert.equal(model.isMarkdownName('a.markdown'), false)
  assert.equal(model.isMarkdownName('a.txt'), false)
  assert.equal(model.isMarkdownName('md'), false)
  assert.equal(model.isMarkdownName('a.md.txt'), false)
  assert.equal(model.isMarkdownName(''), false)

  const entries = [
    { kind: 'file', name: 'Beta.md', path: 'C:\\d\\Beta.md' },
    { kind: 'dir', name: 'zeta', path: 'C:\\d\\zeta' },
    { kind: 'file', name: 'alpha.md', path: 'C:\\d\\alpha.md' },
    { kind: 'dir', name: 'Alpha', path: 'C:\\d\\Alpha' },
    { kind: 'file', name: 'alpha2.md', path: 'C:\\d\\alpha2.md' },
  ]
  assert.deepEqual(
    model.sortBrowseEntries(entries).map((entry) => entry.name),
    ['Alpha', 'zeta', 'alpha.md', 'alpha2.md', 'Beta.md'],
    'folders first, then files, each case-insensitively ascending',
  )
  assert.equal(entries[0].name, 'Beta.md', 'the Host array is never mutated')
  // equal names keep their original order (stable sort)
  const same = [
    { kind: 'file', name: 'a.md', path: '1' },
    { kind: 'file', name: 'a.md', path: '2' },
  ]
  assert.deepEqual(model.sortBrowseEntries(same).map((entry) => entry.path), ['1', '2'])
  assert.deepEqual(model.sortBrowseEntries(undefined), [])
  assert.deepEqual(model.sortBrowseEntries(null), [])

  assert.equal(model.formatBrowseSize(0), '0 B')
  assert.equal(model.formatBrowseSize(999), '999 B')
  assert.equal(model.formatBrowseSize(1024), '1 KB')
  assert.equal(model.formatBrowseSize(1536), '1.5 KB')
  assert.equal(model.formatBrowseSize(1048576), '1 MB')
  assert.equal(model.formatBrowseSize(1572864), '1.5 MB')
  assert.equal(model.formatBrowseSize(undefined), '')
  assert.equal(model.formatBrowseSize(-1), '')
})

test('canvas browse: fs.browse payloads degrade safely to the roots mode', () => {
  const dir = model.normalizeBrowsePayload({
    mode: 'dir',
    path: 'C:\\Users',
    parent: 'C:\\',
    roots: [{ path: 'C:\\', name: 'C:' }, { name: 'no path' }],
    shortcuts: [{ id: 'workspace', label: '工作区', path: 'D:\\ws\\demo' }, { id: 'missing' }],
    entries: [
      { kind: 'dir', name: 'x', path: 'C:\\Users\\x' },
      { kind: 'file', name: 'a.md', path: 'C:\\Users\\a.md', size: 2048, mtimeMs: 1700000000000 },
      { kind: 'other', name: 'skip', path: 'C:\\Users\\skip' },
      { kind: 'file', name: 'no-path.md' },
    ],
    truncated: true,
    scanned: 12,
  })
  assert.equal(dir.mode, 'dir')
  assert.equal(dir.path, 'C:\\Users')
  assert.equal(dir.parent, 'C:\\')
  assert.deepEqual(dir.roots, [{ name: 'C:', path: 'C:\\' }])
  assert.deepEqual(dir.shortcuts.map((shortcut) => shortcut.id), ['workspace'])
  assert.deepEqual(dir.entries.map((entry) => entry.path), ['C:\\Users\\x', 'C:\\Users\\a.md'])
  assert.equal(dir.entries[1].size, 2048)
  assert.equal(dir.truncated, true)
  assert.equal(dir.scanned, 12)
  // unknown / missing payloads are rendered as an empty drive list, never a crash
  assert.deepEqual(model.normalizeBrowsePayload(undefined), {
    mode: 'roots',
    path: '',
    parent: null,
    roots: [],
    shortcuts: [],
    entries: [],
    truncated: false,
    scanned: 0,
  })
  assert.equal(model.normalizeBrowsePayload({ mode: 'dir', entries: [] }).path, '')
})

test('canvas add existing knowledge: allowExternal only for absolute paths outside the workspace', () => {
  // absolute-path detection (Windows drive / UNC / POSIX)
  assert.equal(model.isAbsoluteFilePath('docs/a.md'), false)
  assert.equal(model.isAbsoluteFilePath('./docs/a.md'), false)
  assert.equal(model.isAbsoluteFilePath('D:\\ws\\demo\\docs\\a.md'), true)
  assert.equal(model.isAbsoluteFilePath('/home/u/a.md'), true)
  assert.equal(model.isAbsoluteFilePath('\\\\server\\share\\a.md'), true)
  assert.equal(model.isAbsoluteFilePath(''), false)

  // relative paths are ALWAYS workspace-resolved → the flag is never needed
  assert.equal(model.isExternalKnowledgePath('docs/a.md', KNOWLEDGE_WS), false)
  // absolute paths inside the workspace (either separator, drive/segment case ignored)
  assert.equal(model.isExternalKnowledgePath('D:\\ws\\demo\\docs\\a.md', KNOWLEDGE_WS), false)
  assert.equal(model.isExternalKnowledgePath('d:/WS/Demo/docs/a.md', KNOWLEDGE_WS), false)
  assert.equal(model.isExternalKnowledgePath('D:/ws/demo/a.md', KNOWLEDGE_WS), false)
  // outside the workspace → allowExternal:true
  assert.equal(model.isExternalKnowledgePath('E:\\notes\\a.md', KNOWLEDGE_WS), true)
  assert.equal(model.isExternalKnowledgePath('D:\\ws\\demo2\\a.md', KNOWLEDGE_WS), true, 'a prefix-similar sibling is outside')
  assert.equal(model.isExternalKnowledgePath('/home/u/a.md', KNOWLEDGE_WS), true)
  assert.equal(model.isExternalKnowledgePath('', KNOWLEDGE_WS), false)
})

test('canvas menu: exactly one item 「增加已有知识」 carrying the right-click anchor', () => {
  const seen = []
  const anchor = { clientX: 640, clientY: 320, worldX: 100, worldY: 50 }
  const items = model.canvasMenuItems({ label: '增加已有知识', anchor, onSelect: (value) => seen.push(value) })
  assert.equal(items.length, 1, 'the blank-canvas menu must contain exactly one item')
  assert.equal(items[0].id, 'add-existing-knowledge')
  assert.equal(items[0].menuAction, 'add-existing-knowledge')
  assert.equal(items[0].label, '增加已有知识')
  items[0].onSelect()
  assert.deepEqual(seen, [anchor], 'the menu item forwards the captured anchor')
  // a missing callback must not throw (menu opened read-only)
  assert.doesNotThrow(() => model.canvasMenuItems({}).at(0).onSelect())
})

test('canvas menu hook: openCanvasMenu opens the single-item canvas menu at the screen point', () => {
  const { fake, api } = applyFresh()
  const opened = api.ui.openCanvasMenu({ x: 640, y: 320 })
  assert.equal(opened.ok, true)
  assert.deepEqual(opened.anchor, { clientX: 640, clientY: 320, worldX: 640, worldY: 320 })
  const menu = api.ui.menu()
  assert.equal(menu.kind, 'canvas')
  assert.equal(menu.items.length, 1)
  assert.deepEqual(menu.items[0], {
    id: 'add-existing-knowledge',
    label: '增加已有知识',
    separator: false,
    menuAction: 'add-existing-knowledge',
  })
  fake.dispose()
})

// ---- explorer-style picker (docs v2 §1): 「此电脑」 → drive → folders → .md file -----
const BROWSE_LAST_DIR_KEY = 'dsh-session-map.knowledgeBrowse.lastDir'

function browseRootsValue(overrides = {}) {
  return {
    mode: 'roots',
    path: '',
    parent: null,
    roots: [
      { name: 'C:', path: 'C:\\' },
      { name: 'D:', path: 'D:\\' },
    ],
    shortcuts: [
      { id: 'workspace', label: '工作区', path: KNOWLEDGE_WS },
      { id: 'knowledge', label: '知识目录', path: `${KNOWLEDGE_WS}\\session-map-knowledge` },
    ],
    entries: [],
    truncated: false,
    scanned: 0,
    ...overrides,
  }
}

function browseDirValue(path, entries, overrides = {}) {
  return {
    mode: 'dir',
    path,
    parent: model.parentBrowsePath(path),
    roots: [],
    shortcuts: [{ id: 'workspace', label: '工作区', path: KNOWLEDGE_WS }],
    entries,
    truncated: false,
    scanned: entries.length,
    ...overrides,
  }
}

test('canvas browse: the picker opens in roots mode and carries the explorer DOM markers', async () => {
  const calls = []
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'fs.browse') return { ok: true, value: browseRootsValue() }
      return { ok: true, value: {} }
    },
  })
  const opened = api.ui.openAddExistingKnowledge({ clientX: 300, clientY: 200, worldX: 100, worldY: 60 })
  assert.equal(opened.ok, true)
  assert.deepEqual(api.ui.dialogs(), [{ type: 'knowledge-pick', title: '增加已有知识' }])
  await flushAsync(4)

  // the opening request is roots mode: workspaceRoot only, no path
  const browseCalls = calls.filter((call) => call.endpoint === 'fs.browse')
  assert.equal(browseCalls.length, 1, 'exactly one fs.browse on open')
  assert.deepEqual(browseCalls[0].payload, { workspaceRoot: KNOWLEDGE_WS }, 'roots mode sends no path')
  assert.equal(api.ui.browseState().mode, 'roots')
  assert.equal(api.ui.browseState().path, '')
  assert.equal(api.ui.browseState().parent, null)
  assert.deepEqual(api.ui.browseState().entries, [], 'roots mode has no entries')

  const tree = renderPushedDialog(fake, 'knowledge-pick')
  assert.ok(findDeep(tree, (node) => node.props?.['data-dsm-dialog'] === 'knowledge-pick'), 'data-dsm-dialog="knowledge-pick"')
  assert.ok(findDeep(tree, (node) => node.props?.['data-dsm-hint'] === 'pick-knowledge'), 'hint marker')
  assert.ok(findDeep(tree, (node) => node.props?.['data-dsm-browse-up'] !== undefined), 'data-dsm-browse-up')
  assert.ok(findDeep(tree, (node) => node.props?.['data-dsm-browse-path'] !== undefined), 'data-dsm-browse-path')
  assert.ok(findDeep(tree, (node) => node.props?.['data-dsm-browse-refresh'] !== undefined), 'data-dsm-browse-refresh')
  assert.ok(findDeep(tree, (node) => node.props?.['data-dsm-browse-list'] !== undefined), 'data-dsm-browse-list')
  const addressInput = findDeep(tree, (node) => node.props?.['data-dsm-browse-path'] !== undefined)
  assert.equal(addressInput.props.value, '', 'roots mode has no path yet')
  assert.equal(addressInput.props.placeholder, '此电脑', 'roots mode shows 「此电脑」 as the address placeholder')
  assert.ok(findDeep(tree, (node) => node.props?.['data-dsm-browse-drive'] === 'C:\\'), 'drive row for C:\\')
  assert.equal(findDeep(tree, (node) => node.props?.['data-dsm-browse-drive'] === 'D:\\') !== undefined, true, 'drive row for D:\\')
  // drive rows carry the absolute path as an attribute (acceptance clicks by it)
  const driveRow = findDeep(tree, (node) => node.props?.['data-dsm-browse-drive'] === 'C:\\')
  assert.equal(driveRow.props['data-dsm-browse-path'], 'C:\\')
  assert.equal(driveRow.props['data-dsm-browse-name'], 'C:')
  // the selection marker is always rendered (empty attribute = nothing selected yet)
  assert.ok(findDeep(tree, (node) => node.props?.['data-dsm-pick-selection'] === ''), 'empty [data-dsm-pick-selection] before a selection')
  // roots mode renders no entries and no file rows
  assert.equal(findDeep(tree, (node) => node.props?.['data-dsm-browse-entry'] !== undefined), undefined, 'no entries in roots mode')
  // known shortcuts use the active locale
  const shortcut = findDeep(tree, (node) => node.props?.['data-dsm-browse-shortcut'] === 'workspace')
  assert.ok(shortcut, 'data-dsm-browse-shortcut="workspace"')
  assert.equal(shortcut.children[0], '工作区', 'the workspace label is localized')
  // 「此电脑」 is the first crumb and jumps back to the drive list
  const thisPc = findDeep(tree, (node) => node.props?.['data-dsm-crumb'] === '')
  assert.ok(thisPc, 'data-dsm-crumb="" = 此电脑')
  assert.equal(thisPc.children[0], '此电脑')
  const confirm = findDeep(tree, (node) => node.props?.['data-dsm-action'] === 'confirm-add-knowledge')
  assert.ok(confirm, 'confirm button marker')
  assert.equal(confirm.props.disabled, true, 'confirm stays disabled until a file is selected')
  assert.ok(
    findDeep(tree, (node) => typeof node.children?.[0] === 'string' && node.children[0].includes('右键的位置')),
    'the hint explains that the card appears at the right-click position',
  )
  fake.dispose()
})

test('canvas browse: drive click, address bar and 「上一级」 navigate with the right payloads', async () => {
  const calls = []
  const { fake, api, fresh } = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint !== 'fs.browse') return { ok: true, value: {} }
      if (!payload.path) return { ok: true, value: browseRootsValue() }
      if (payload.path === 'C:\\') {
        return { ok: true, value: browseDirValue('C:\\', [{ kind: 'dir', name: 'Users', path: 'C:\\Users' }]) }
      }
      if (payload.path === 'D:\\docs') {
        return {
          ok: true,
          value: browseDirValue('D:\\docs', [
            { kind: 'file', name: 'zzz.md', path: 'D:\\docs\\zzz.md', size: 2048, mtimeMs: 1700000000000 },
            { kind: 'dir', name: 'sub', path: 'D:\\docs\\sub' },
            { kind: 'file', name: 'notes.txt', path: 'D:\\docs\\notes.txt' },
            { kind: 'file', name: 'A.md', path: 'D:\\docs\\A.md' },
          ]),
        }
      }
      if (payload.path === 'D:\\docs\\sub') {
        return {
          ok: true,
          value: browseDirValue('D:\\docs\\sub', [{ kind: 'file', name: 'deep.md', path: 'D:\\docs\\sub\\deep.md' }]),
        }
      }
      return { ok: true, value: browseDirValue(payload.path, []) }
    },
  })
  api.ui.openAddExistingKnowledge({ clientX: 10, clientY: 10, worldX: 5, worldY: 5 })
  await flushAsync(4)

  // single click on a drive row enters its root
  let tree = renderPushedDialog(fake, 'knowledge-pick')
  const drive = findDeep(tree, (node) => node.props?.['data-dsm-browse-drive'] === 'C:\\')
  drive.props.onClick()
  await flushAsync(4)
  assert.deepEqual(
    calls.filter((call) => call.endpoint === 'fs.browse').at(-1).payload,
    { path: 'C:\\', workspaceRoot: KNOWLEDGE_WS },
    'drive click browses the drive root',
  )
  assert.equal(api.ui.browseState().path, 'C:\\')

  // address bar + Enter browses the typed absolute path
  await api.ui.browseGo('D:\\docs')
  tree = renderPushedDialog(fake, 'knowledge-pick')
  const address = findDeep(tree, (node) => node.props?.['data-dsm-browse-path'] !== undefined)
  assert.equal(address.props.value, 'D:\\docs', 'the address bar shows the current absolute path')
  assert.ok(String(address.props.placeholder).includes('地址'), 'directory mode labels the address bar')
  const preventDefault = () => {}
  address.props.onKeyDown({ key: 'Enter', preventDefault, target: { value: 'D:\\docs\\sub' } })
  await flushAsync(4)
  assert.deepEqual(
    calls.filter((call) => call.endpoint === 'fs.browse').at(-1).payload,
    { path: 'D:\\docs\\sub', workspaceRoot: KNOWLEDGE_WS },
    'Enter in the address bar browses the typed path',
  )

  // the listing only shows folders + .md, folders first, names case-insensitively ascending
  await api.ui.browseGo('D:\\docs')
  assert.deepEqual(
    api.ui.browseState().entries.map((entry) => entry.name),
    ['sub', 'A.md', 'zzz.md'],
    'notes.txt is hidden; the folder comes first',
  )
  assert.equal(api.ui.browseState().entries[2].size, 2048)
  // every successful directory lands in localStorage so the next open resumes there
  assert.equal(fresh.storage.getItem(BROWSE_LAST_DIR_KEY), 'D:\\docs')

  // 「上一级」 goes to the parent directory (folder click enters the sub folder first)
  tree = renderPushedDialog(fake, 'knowledge-pick')
  const subRow = findDeep(tree, (node) => node.props?.['data-dsm-browse-path'] === 'D:\\docs\\sub')
  assert.equal(subRow.props['data-dsm-browse-kind'], 'dir')
  subRow.props.onClick()
  await flushAsync(4)
  assert.equal(api.ui.browseState().path, 'D:\\docs\\sub')
  tree = renderPushedDialog(fake, 'knowledge-pick')
  findDeep(tree, (node) => node.props?.['data-dsm-browse-up'] !== undefined).props.onClick()
  await flushAsync(4)
  assert.equal(api.ui.browseState().path, 'D:\\docs', '「上一级」 returns to the parent')

  // the drive root's parent is the drive list (roots mode again)
  await api.ui.browseGo('C:\\')
  tree = renderPushedDialog(fake, 'knowledge-pick')
  findDeep(tree, (node) => node.props?.['data-dsm-browse-up'] !== undefined).props.onClick()
  await flushAsync(4)
  assert.equal(api.ui.browseState().mode, 'roots')
  assert.equal(api.ui.browseState().path, '')
  fake.dispose()
})

test('canvas browse: last visited directory is restored on open and written after navigation', async () => {
  const calls = []
  const { fake, api, fresh } = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint !== 'fs.browse') return { ok: true, value: {} }
      if (!payload.path) return { ok: true, value: browseRootsValue() }
      return { ok: true, value: browseDirValue(payload.path, []) }
    },
  })
  // ---- restore: the remembered directory is requested first (no roots round-trip)
  fresh.storage.setItem(BROWSE_LAST_DIR_KEY, 'D:\\restored')
  api.ui.openAddExistingKnowledge({ clientX: 1, clientY: 1, worldX: 2, worldY: 2 })
  await flushAsync(4)
  assert.deepEqual(calls.filter((call) => call.endpoint === 'fs.browse')[0].payload, {
    path: 'D:\\restored',
    workspaceRoot: KNOWLEDGE_WS,
  })
  assert.equal(api.ui.browseState().mode, 'dir')
  assert.equal(api.ui.browseState().path, 'D:\\restored')
  // every successful directory entry is remembered
  await api.ui.browseGo('D:\\restored\\child')
  assert.equal(fresh.storage.getItem(BROWSE_LAST_DIR_KEY), 'D:\\restored\\child')
  fake.dispose()

  // ---- fallback: a remembered directory that no longer opens falls back to 「此电脑」
  const calls2 = []
  const second = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls2.push({ endpoint, payload })
      if (endpoint !== 'fs.browse') return { ok: true, value: {} }
      if (payload.path) return { ok: false, error: { code: 'E_NOT_FOUND', message: 'gone' } }
      return { ok: true, value: browseRootsValue() }
    },
  })
  second.fresh.storage.setItem(BROWSE_LAST_DIR_KEY, 'D:\\gone')
  second.api.ui.openAddExistingKnowledge({ clientX: 1, clientY: 1, worldX: 2, worldY: 2 })
  await flushAsync(6)
  const payloads = calls2.filter((call) => call.endpoint === 'fs.browse').map((call) => call.payload)
  assert.deepEqual(payloads[0], { path: 'D:\\gone', workspaceRoot: KNOWLEDGE_WS }, 'the remembered directory is tried first')
  assert.deepEqual(payloads.at(-1), { workspaceRoot: KNOWLEDGE_WS }, 'then the drive list')
  assert.equal(second.api.ui.browseState().mode, 'roots')
  assert.equal(second.api.ui.browseState().error, null, 'the fallback clears the error')
  second.fake.dispose()
})

test('canvas add existing knowledge: adopt → load → queueSaveNode → flushSave, in that order', async () => {
  const calls = []
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'knowledge.adopt') {
        return {
          ok: true,
          value: { id: 'kn-new', title: '新知识', path: `${KNOWLEDGE_WS}\\session-map-knowledge\\new.md`, copied: true },
        }
      }
      if (endpoint === 'map.load') {
        return {
          ok: true,
          value: { revision: 3, knowledge: [{ id: 'kn-new', title: '新知识', path: `${KNOWLEDGE_WS}\\session-map-knowledge\\new.md` }] },
        }
      }
      if (endpoint === 'map.saveLayout') return { ok: true, value: { revision: 4 } }
      return { ok: true, value: {} }
    },
  })
  const result = await api.ui.addExistingKnowledge({ path: 'docs/new.md', worldX: 400, worldY: 300 })
  assert.deepEqual(result, { ok: true, id: 'kn-new', position: { x: 290, y: 254 }, existed: false, attachedTo: null })

  const relevant = calls
    .filter((call) => ['knowledge.adopt', 'map.load', 'map.saveLayout'].includes(call.endpoint))
    .map((call) => call.endpoint)
  const adoptIndex = relevant.indexOf('knowledge.adopt')
  assert.ok(adoptIndex >= 0, 'knowledge.adopt was called')
  assert.equal(relevant[adoptIndex + 1], 'map.load', 'the snapshot is reloaded right after the adopt')
  assert.equal(relevant[relevant.length - 1], 'map.saveLayout', 'placement is persisted last (load would overwrite it)')

  const adopt = calls.find((call) => call.endpoint === 'knowledge.adopt')
  assert.deepEqual(
    adopt.payload,
    { workspaceRoot: KNOWLEDGE_WS, path: 'docs/new.md' },
    'canvas additions send no sessionId (source:null) and no allowExternal for a workspace path',
  )
  const save = calls.find((call) => call.endpoint === 'map.saveLayout')
  assert.deepEqual(save.payload.nodes, [{ key: 'knowledge:kn-new', x: 290, y: 254 }], 'the card centre sits on the right-click point')
  assert.deepEqual(api.map.nodePosition('knowledge:kn-new'), { x: 290, y: 254 })
  assert.ok(api.ui.toasts().some((toast) => toast.message === '已增加知识条目'))
  fake.dispose()
})

test('canvas add existing knowledge: the default parent is the nearest card (short edge, not the root)', () => {
  // Card centres: session-a at (100,100)+card/2, session-b at (520,320)… the new card
  // lands at (560,360) → session-b is the nearest one.
  const nodes = [
    { key: 'root', kind: 'root', title: 'demo' },
    { key: 'session:session-a', kind: 'session', title: 'A' },
    { key: 'session:session-b', kind: 'session', title: 'B' },
    { key: 'knowledge:kn-old', kind: 'knowledge', title: '旧知识' },
    { key: 'pending-knowledge:d1', kind: 'knowledge', title: '生成中', pending: true },
  ]
  const positions = {
    root: { x: 0, y: 0 },
    'session:session-a': { x: 100, y: 100 },
    'session:session-b': { x: 520, y: 320 },
    'knowledge:kn-old': { x: 2000, y: 2000 },
    'pending-knowledge:d1': { x: 560, y: 360 },
  }
  const parent = model.knowledgeAutoParent({ nodes, positions, anchor: { worldX: 670, worldY: 412 } })
  assert.deepEqual(parent, { key: 'session:session-b', title: 'B' })

  // root / placeholders / the card itself (via exclude) never win
  assert.equal(model.knowledgeAutoParent({ nodes: [{ key: 'root', kind: 'root' }], positions: { root: { x: 0, y: 0 } }, anchor: { worldX: 10, worldY: 10 } }), null)
  assert.equal(
    model.knowledgeAutoParent({ nodes, positions, anchor: { worldX: 670, worldY: 412 }, exclude: ['session:session-b', 'session:session-a'] })?.key,
    'knowledge:kn-old',
    'excluding the two sessions falls through to the next nearest non-root card',
  )
  assert.equal(model.nearestNodeKey({ nodes, positions, point: { x: 670, y: 412 }, exclude: ['session:session-a', 'session:session-b', 'knowledge:kn-old', 'pending-knowledge:d1'] }), null)

  // the resulting graph hangs the new card under a real session with a manual edge and
  // no root edge (baseGraphInput's sessions are session-parent/child-*/top)
  const graph = model.buildGraph({
    ...baseGraphInput(),
    knowledge: [{ id: 'kn-new', title: '新知识', path: 'session-map-knowledge/new.md', source: null, createdAt: 1, updatedAt: 1 }],
    layout: { parents: { 'knowledge:kn-new': 'session:session-parent' } },
  })
  assert.equal(graph.parentOf.get('knowledge:kn-new'), 'session:session-parent')
  assert.ok(graph.edges.some((edge) => edge.kind === 'manual' && edge.from === 'session:session-parent' && edge.to === 'knowledge:kn-new'))
  assert.equal(graph.edges.some((edge) => edge.kind === 'root' && edge.to === 'knowledge:kn-new'), false, 'no long root edge')
})

test('knowledge cards are always attachable; sessions keep their lineage rule', () => {
  assert.equal(model.isCardAttachable({ kind: 'root' }), false)
  assert.equal(model.isCardAttachable({ kind: 'knowledge' }), true, 'knowledge cards can be dragged anywhere')
  assert.equal(model.isCardAttachable({ kind: 'knowledge' }, { nativeParent: 'session:x' }), true, 'even when they have a source session')
  assert.equal(model.isCardAttachable({ kind: 'session' }, { nativeParent: 'root' }), true)
  assert.equal(model.isCardAttachable({ kind: 'session' }, { nativeParent: 'session:parent' }), false, 'native fork lineage stays fixed')
  assert.equal(model.isCardAttachable({ kind: 'session' }, { nativeParent: 'session:parent', hasManualParent: true }), true)
})

test('graph: a hand-attached knowledge card wins over its frontmatter source edge', () => {
  const knowledge = [{ id: 'kn-src', title: '源知识', path: 'session-map-knowledge/s.md', source: { kind: 'session', id: 'session-top', title: 'Top' }, createdAt: 1, updatedAt: 2 }]
  const automatic = model.buildGraph({ ...baseGraphInput(), knowledge })
  assert.equal(automatic.parentOf.get('knowledge:kn-src'), 'session:session-top')
  assert.ok(automatic.edges.some((edge) => edge.kind === 'knowledge' && edge.to === 'knowledge:kn-src'))

  const hand = model.buildGraph({ ...baseGraphInput(), knowledge, layout: { parents: { 'knowledge:kn-src': 'session:session-parent' } } })
  assert.equal(hand.parentOf.get('knowledge:kn-src'), 'session:session-parent')
  assert.ok(hand.edges.some((edge) => edge.kind === 'manual' && edge.from === 'session:session-parent' && edge.to === 'knowledge:kn-src'))
  assert.equal(hand.edges.some((edge) => edge.kind === 'knowledge' && edge.to === 'knowledge:kn-src'), false, 'one visible parent only')
  assert.equal(hand.manualParent.get('knowledge:kn-src'), 'session:session-parent')
})

test('knowledge card labels: canvas-added cards lead with the file name, title on the small line', () => {
  // Canvas-added knowledge (no frontmatter source) → file name first.
  assert.deepEqual(
    model.knowledgeCardLabels({ title: 'ADK Alpha Note', path: 'session-map-knowledge/adk-alpha-note-43C4MV2F.md', source: null }),
    { fileNameFirst: true, primary: 'adk-alpha-note-43C4MV2F.md', secondary: 'ADK Alpha Note', fileName: 'adk-alpha-note-43C4MV2F.md' },
  )
  // Windows separators are accepted too.
  assert.equal(model.knowledgeCardLabels({ title: 'T', path: 'session-map-knowledge\\a.md', source: null }).primary, 'a.md')
  // Generated / session-adopted knowledge keeps its human title first.
  assert.deepEqual(
    model.knowledgeCardLabels({ title: '需求文档', path: 'session-map-knowledge/需求文档-5ZPLQEWV.md', source: { kind: 'session', id: 'session-1' } }),
    { fileNameFirst: false, primary: '需求文档', secondary: '需求文档-5ZPLQEWV.md', fileName: '需求文档-5ZPLQEWV.md' },
  )
  // No path (defensive) → title only, no file name line.
  assert.deepEqual(model.knowledgeCardLabels({ title: '无文件' }), { fileNameFirst: false, primary: '无文件', secondary: '', fileName: '' })
})

test('knowledge edit: patchKnowledgeDoc updates the map card title/path in place', async () => {
  const { fake, api } = applyFresh({
    rpcCall: (endpoint) => {
      if (endpoint === 'map.load') {
        return {
          ok: true,
          value: {
            revision: 9,
            knowledge: [
              { id: 'kn-a', title: '旧标题', path: 'session-map-knowledge/old-a.md', source: null },
              { id: 'kn-b', title: '别的条目', path: 'session-map-knowledge/b.md', source: { kind: 'session', id: 'session-1' } },
            ],
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  await api.ui.refresh({ force: true })
  await flushAsync()
  assert.equal(api.map.knowledge().find((doc) => doc.id === 'kn-a')?.title, '旧标题')

  assert.deepEqual(api.map.patchKnowledgeDoc({ id: 'kn-a', title: '新标题', path: 'session-map-knowledge/new-a.md' }), { ok: true })
  const docs = api.map.knowledge()
  assert.equal(docs.find((doc) => doc.id === 'kn-a')?.title, '新标题', 'the edited title reaches the card store')
  assert.equal(docs.find((doc) => doc.id === 'kn-a')?.path, 'session-map-knowledge/new-a.md', 'a renamed file updates the path too')
  assert.equal(docs.find((doc) => doc.id === 'kn-b')?.title, '别的条目', 'other entries are untouched')
  assert.equal(docs.length, 2)
  assert.deepEqual(api.map.patchKnowledgeDoc({ id: 'missing', title: 'x' }), { ok: false })
  fake.dispose()
})

test('canvas add existing knowledge: an existing card keeps its position (no move, no write)', async () => {
  const calls = []
  const existing = { id: 'kn-old', title: '旧知识', path: `${KNOWLEDGE_WS}\\session-map-knowledge\\old.md` }
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'knowledge.adopt') return { ok: true, value: { id: 'kn-old', title: '旧知识', path: existing.path, copied: false } }
      if (endpoint === 'map.load') {
        return { ok: true, value: { revision: 5, knowledge: [existing], layout: { nodes: { 'knowledge:kn-old': { x: 12, y: 34 } } } } }
      }
      return { ok: true, value: {} }
    },
  })
  const result = await api.ui.addExistingKnowledge({ path: 'session-map-knowledge/old.md', worldX: 900, worldY: 700 })
  assert.equal(result.ok, true)
  assert.equal(result.existed, true)
  assert.equal(calls.some((call) => call.endpoint === 'map.saveLayout'), false, 'an existing coordinate is never rewritten')
  assert.deepEqual(api.map.nodePosition('knowledge:kn-old'), { x: 12, y: 34 })
  assert.ok(api.ui.toasts().some((toast) => toast.message === '该文件已是知识条目'))
  fake.dispose()
})

test('canvas add existing knowledge: an absolute path outside the workspace sends allowExternal', async () => {
  const calls = []
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'knowledge.adopt') {
        return { ok: true, value: { id: 'kn-out', title: '外部', path: `${KNOWLEDGE_WS}\\session-map-knowledge\\out.md`, copied: true } }
      }
      if (endpoint === 'map.load') return { ok: true, value: { revision: 6, knowledge: [] } }
      return { ok: true, value: { revision: 7 } }
    },
  })
  await api.ui.addExistingKnowledge({ path: 'E:\\notes\\outside.md', worldX: 10, worldY: 20 })
  const adopt = calls.find((call) => call.endpoint === 'knowledge.adopt')
  assert.deepEqual(adopt.payload, { workspaceRoot: KNOWLEDGE_WS, path: 'E:\\notes\\outside.md', allowExternal: true })
  fake.dispose()
})

test('canvas add existing knowledge: Host failure and empty path never place a card', async () => {
  const calls = []
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'knowledge.adopt') return { ok: false, error: { code: 'E_INVALID', message: '不是 Markdown 文件' } }
      return { ok: true, value: {} }
    },
  })
  const failure = await api.ui.addExistingKnowledge({ path: 'docs/a.txt' })
  assert.equal(failure.ok, false)
  assert.equal(failure.error?.code, 'E_INVALID')
  assert.equal(calls.some((call) => call.endpoint === 'map.saveLayout'), false)
  assert.equal(api.ui.toasts().some((toast) => toast.message === '已增加知识条目'), false)

  calls.length = 0
  const empty = await api.ui.addExistingKnowledge({ path: '   ' })
  assert.equal(empty.ok, false)
  assert.equal(calls.length, 0, 'an empty path never reaches the Host')
  fake.dispose()
})

// ------------------------------------------------- canvas browse: confirm + errors
test('canvas browse: selecting a file and confirming adopts the absolute path (allowExternal outside the workspace)', async () => {
  const calls = []
  const adopted = {
    id: 'kn-out',
    title: '外部',
    path: `${KNOWLEDGE_WS}\\session-map-knowledge\\outside.md`,
  }
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'fs.browse') {
        return {
          ok: true,
          value: browseDirValue('E:\\notes', [
            { kind: 'file', name: 'outside.md', path: 'E:\\notes\\outside.md', size: 1024, mtimeMs: 1700000000000 },
            { kind: 'file', name: 'plain.txt', path: 'E:\\notes\\plain.txt' },
          ]),
        }
      }
      if (endpoint === 'knowledge.adopt') return { ok: true, value: { ...adopted, copied: true } }
      if (endpoint === 'map.load') return { ok: true, value: { revision: 4, knowledge: [adopted] } }
      if (endpoint === 'map.saveLayout') return { ok: true, value: { revision: 5 } }
      return { ok: true, value: {} }
    },
  })
  api.ui.openAddExistingKnowledge({ clientX: 300, clientY: 200, worldX: 100, worldY: 60 })
  await flushAsync(4)
  await api.ui.browseGo('E:\\notes')
  const listed = api.ui.browseState()
  assert.equal(listed.mode, 'dir')
  assert.equal(listed.path, 'E:\\notes')
  assert.deepEqual(listed.entries.map((entry) => entry.name), ['outside.md'], 'non-Markdown files never appear')

  // single click selects; confirm is disabled until then
  let tree = renderPushedDialog(fake, 'knowledge-pick')
  assert.equal(findDeep(tree, (node) => node.props?.['data-dsm-action'] === 'confirm-add-knowledge').props.disabled, true)
  const row = findDeep(tree, (node) => node.props?.['data-dsm-browse-path'] === 'E:\\notes\\outside.md')
  assert.ok(row, 'file row [data-dsm-browse-path]')
  assert.equal(row.props['data-dsm-browse-kind'], 'file')
  assert.equal(row.props['data-dsm-browse-entry'], '')
  row.props.onClick()
  assert.equal(api.ui.browseState().selected, 'E:\\notes\\outside.md')

  // the footer shows the selected absolute path; confirming runs the placement pipeline
  tree = renderPushedDialog(fake, 'knowledge-pick')
  assert.ok(findDeep(tree, (node) => node.props?.['data-dsm-pick-selection'] === 'E:\\notes\\outside.md'), 'selection marker')
  const confirm = findDeep(tree, (node) => node.props?.['data-dsm-action'] === 'confirm-add-knowledge')
  assert.equal(confirm.props.disabled, false)
  await confirm.props.onClick()
  await flushAsync(6)

  const adopt = calls.find((call) => call.endpoint === 'knowledge.adopt')
  assert.deepEqual(
    adopt.payload,
    { workspaceRoot: KNOWLEDGE_WS, path: 'E:\\notes\\outside.md', allowExternal: true },
    'the picked absolute path outside the workspace sends allowExternal',
  )
  const pipeline = calls
    .filter((call) => ['knowledge.adopt', 'map.load', 'map.saveLayout'].includes(call.endpoint))
    .map((call) => call.endpoint)
  const adoptIndex = pipeline.indexOf('knowledge.adopt')
  assert.ok(adoptIndex >= 0, 'knowledge.adopt was called')
  assert.deepEqual(
    pipeline.slice(adoptIndex),
    ['knowledge.adopt', 'map.load', 'map.saveLayout'],
    'adopt → load → queueSaveNode → flushSave',
  )
  assert.deepEqual(api.ui.dialogs(), [], 'the dialog closes on success')
  assert.ok(api.ui.toasts().some((toast) => toast.message === '已增加知识条目'))
  fake.dispose()
})

test('canvas browse: double click on a file selects and confirms; a folder double click enters it', async () => {
  const calls = []
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'fs.browse') {
        if (!payload.path) return { ok: true, value: browseRootsValue() }
        return {
          ok: true,
          value: browseDirValue(payload.path, [
            { kind: 'dir', name: 'sub', path: `${payload.path}\\sub` },
            { kind: 'file', name: 'pick.md', path: `${payload.path}\\pick.md` },
          ]),
        }
      }
      if (endpoint === 'knowledge.adopt') return { ok: true, value: { id: 'kn-pick', title: 'pick', path: 'x' } }
      if (endpoint === 'map.load') return { ok: true, value: { revision: 1, knowledge: [{ id: 'kn-pick', title: 'pick', path: 'x' }] } }
      return { ok: true, value: {} }
    },
  })
  api.ui.openAddExistingKnowledge({ clientX: 10, clientY: 10, worldX: 10, worldY: 10 })
  await flushAsync(4)
  await api.ui.browseGo('D:\\docs')

  let tree = renderPushedDialog(fake, 'knowledge-pick')
  const folder = findDeep(tree, (node) => node.props?.['data-dsm-browse-path'] === 'D:\\docs\\sub')
  assert.equal(folder.props['data-dsm-browse-kind'], 'dir')
  folder.props.onDoubleClick()
  await flushAsync(4)
  assert.equal(api.ui.browseState().path, 'D:\\docs\\sub', 'double click on a folder enters it')

  await api.ui.browseGo('D:\\docs')
  tree = renderPushedDialog(fake, 'knowledge-pick')
  const file = findDeep(tree, (node) => node.props?.['data-dsm-browse-path'] === 'D:\\docs\\pick.md')
  file.props.onDoubleClick()
  await flushAsync(6)
  assert.equal(api.ui.browseState().selected, 'D:\\docs\\pick.md')
  assert.deepEqual(api.ui.dialogs(), [], 'double click on a file confirms and closes')
  assert.equal(calls.filter((call) => call.endpoint === 'knowledge.adopt').length, 1)
  fake.dispose()
})

test('canvas browse: a failed listing keeps the current directory, shows the error and can retry', async () => {
  const calls = []
  let forbidden = true
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint !== 'fs.browse') return { ok: true, value: {} }
      if (!payload.path) return { ok: true, value: browseRootsValue() }
      if (payload.path === 'C:\\Windows' && forbidden) return { ok: false, error: { code: 'E_FORBIDDEN', message: 'EACCES: permission denied' } }
      return {
        ok: true,
        value: browseDirValue(payload.path, [{ kind: 'file', name: 'ok.md', path: `${payload.path}\\ok.md` }]),
      }
    },
  })
  api.ui.openAddExistingKnowledge({ clientX: 10, clientY: 10, worldX: 10, worldY: 10 })
  await flushAsync(4)
  await api.ui.browseGo('D:\\docs')
  assert.equal(api.ui.browseState().path, 'D:\\docs')
  assert.equal(api.ui.browseState().error, null)

  const result = await api.ui.browseGo('C:\\Windows')
  assert.equal(result.ok, false, 'the navigation reports the failure')
  const failed = api.ui.browseState()
  assert.equal(failed.path, 'D:\\docs', 'the current directory is kept on failure')
  assert.equal(failed.error?.code, 'E_FORBIDDEN')
  assert.deepEqual(failed.entries.map((entry) => entry.name), ['ok.md'], 'the previous listing stays in the store (refresh/up can retry)')

  const tree = renderPushedDialog(fake, 'knowledge-pick')
  const errorBar = findDeep(tree, (node) => node.props?.['data-dsm-browse-error'] !== undefined)
  assert.ok(errorBar, 'error marker [data-dsm-browse-error]')
  assert.equal(
    findDeep(tree, (node) => node.props?.['data-dsm-browse-entry'] !== undefined),
    undefined,
    'a failed listing renders no stale rows (they would look clickable)',
  )
  assert.ok(
    findDeep(tree, (node) => typeof node.children?.[0] === 'string' && node.children[0].includes('权限')),
    'the copy names the permission problem',
  )

  // refresh / navigate again after the permission is fixed
  forbidden = false
  await api.ui.browseGo('C:\\Windows')
  assert.equal(api.ui.browseState().path, 'C:\\Windows')
  assert.equal(api.ui.browseState().error, null)
  fake.dispose()
})

// ============================================================================
// `@` mention menu 「知识」 category (docs/mention-knowledge-source.md §3/§4)
// ============================================================================

/** One Host `knowledge.list` item (`updatedAt` descending is the Host's job). */
function knowledgeItem(id, title, relPath, updatedAt = 0) {
  return {
    id,
    title,
    path: relPath,
    tags: [],
    source: null,
    createdAt: new Date(updatedAt || 0).toISOString(),
    updatedAt: new Date(updatedAt || 0).toISOString(),
  }
}

test('formatKnowledgeMention: native @file grammar, backslash normalization, unsafe paths', () => {
  assert.equal(model.formatKnowledgeMention('session-map-knowledge/note.md'), '@session-map-knowledge/note.md')
  assert.equal(
    model.formatKnowledgeMention('session-map-knowledge/my note.md'),
    '@"session-map-knowledge/my note.md"',
    'whitespace uses the quoted grammar',
  )
  assert.equal(
    model.formatKnowledgeMention('session-map-knowledge\\win\\note.md'),
    '@session-map-knowledge/win/note.md',
    'backslashes normalize to POSIX',
  )
  assert.equal(
    model.formatKnowledgeMention('./session-map-knowledge/note.md'),
    '@session-map-knowledge/note.md',
    'a leading ./ is dropped like the native codec',
  )
  assert.equal(model.formatKnowledgeMention('bad"quote.md'), undefined, 'a double quote cannot be represented')
  assert.equal(model.formatKnowledgeMention('bad\u0001name.md'), undefined, 'control characters are rejected')
  assert.equal(model.formatKnowledgeMention('bad\u007fname.md'), undefined, 'DEL is rejected')
  assert.equal(model.formatKnowledgeMention(''), undefined)
  assert.equal(model.formatKnowledgeMention(undefined), undefined)
})

test('filterKnowledgeEntries: empty query keeps Host order, title/path case-insensitive match', () => {
  const entries = [
    knowledgeItem('k-release', 'Release checklist', 'session-map-knowledge/release.md'),
    knowledgeItem('k-deploy', '部署手册', 'session-map-knowledge/deploy guide.md'),
    knowledgeItem('k-debug', 'Debugging notes', 'notes/debug.md'),
  ]

  assert.deepEqual(model.filterKnowledgeEntries(entries, '').map((entry) => entry.id), ['k-release', 'k-deploy', 'k-debug'])
  assert.deepEqual(model.filterKnowledgeEntries(entries, '   ').map((entry) => entry.id), ['k-release', 'k-deploy', 'k-debug'])
  assert.deepEqual(model.filterKnowledgeEntries(entries, 'release').map((entry) => entry.id), ['k-release'], 'title match')
  assert.deepEqual(model.filterKnowledgeEntries(entries, 'RELEASE').map((entry) => entry.id), ['k-release'], 'case-insensitive')
  assert.deepEqual(model.filterKnowledgeEntries(entries, 'deploy').map((entry) => entry.id), ['k-deploy'], 'path match')
  assert.deepEqual(model.filterKnowledgeEntries(entries, '部署').map((entry) => entry.id), ['k-deploy'], 'CJK title match')
  assert.deepEqual(model.filterKnowledgeEntries(entries, 'notes/').map((entry) => entry.id), ['k-debug'], 'path substring match')
  assert.deepEqual(model.filterKnowledgeEntries(entries, 'no-such-entry'), [])
  assert.deepEqual(model.filterKnowledgeEntries(undefined, 'x'), [])
})

test('knowledgeMentionCandidates: candidate shape, roundtrip value and age bucket', () => {
  const now = Date.parse('2026-11-28T14:12:00.000Z')
  const items = [
    {
      id: 'k-1',
      title: '发布流程',
      path: 'session-map-knowledge\\release notes.md',
      updatedAt: '2026-11-28T14:00:00.000Z',
    },
  ]
  const [candidate, ...rest] = model.knowledgeMentionCandidates(items, { section: '知识', now })
  assert.equal(rest.length, 0)
  assert.equal(candidate.name, '发布流程')
  assert.equal(candidate.description, '12 分钟前 · session-map-knowledge/release notes.md')
  assert.equal(candidate.icon, 'file')
  assert.equal(candidate.section, '知识')
  assert.equal(typeof candidate.value, 'string')

  const parsed = model.parseKnowledgeMentionCandidate(candidate.value)
  assert.deepEqual(parsed, {
    id: 'k-1',
    title: '发布流程',
    path: 'session-map-knowledge/release notes.md',
    mention: '@"session-map-knowledge/release notes.md"',
  })
  assert.equal(model.parseKnowledgeMentionCandidate('not-json'), undefined)
  assert.equal(model.parseKnowledgeMentionCandidate(JSON.stringify({ kind: 'file', id: 'x' })), undefined)
  assert.equal(model.parseKnowledgeMentionCandidate(undefined), undefined)
})

test('knowledgeMentionCandidates: English age, path fallback title, 200-row cap, unsafe paths skipped', () => {
  const now = Date.parse('2026-11-28T14:00:00.000Z')
  const recent = new Date(now - 60_000).toISOString()
  const [candidate] = model.knowledgeMentionCandidates([{ id: 'k-en', title: '  ', path: 'a/b.md', updatedAt: recent }], {
    section: 'Knowledge',
    now,
    lang: 'en',
  })
  assert.equal(candidate.name, 'a/b.md', 'a blank title falls back to the path')
  assert.equal(candidate.description, '1 min ago · a/b.md')

  const many = Array.from({ length: 250 }, (_, index) => knowledgeItem(`k-${index}`, `条目 ${index}`, `dir/${index}.md`, now))
  const capped = model.knowledgeMentionCandidates(many, { section: '知识', now })
  assert.equal(capped.length, 200, 'the candidate list is capped at 200 rows')
  assert.equal(JSON.parse(capped[0].value).id, 'k-0', 'Host order is preserved')
  assert.equal(JSON.parse(capped[199].value).id, 'k-199')

  const mixed = model.knowledgeMentionCandidates(
    [knowledgeItem('k-bad', 'bad', 'dir/bad"quote.md', now), knowledgeItem('k-good', 'good', 'dir/good.md', now)],
    { section: '知识', now },
  )
  assert.deepEqual(mixed.map((entry) => entry.name), ['good'], 'unrepresentable paths never become candidates')
})

test('formatKnowledgeAge: 刚刚 / 分钟 / 小时 / 天 / absolute date (zh + en)', () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z')
  const ago = (ms) => new Date(now - ms).toISOString()
  assert.equal(model.formatKnowledgeAge(ago(0), now), '刚刚')
  assert.equal(model.formatKnowledgeAge(ago(59_000), now), '刚刚')
  assert.equal(model.formatKnowledgeAge(ago(60_000), now), '1 分钟前')
  assert.equal(model.formatKnowledgeAge(ago(59 * 60_000), now), '59 分钟前')
  assert.equal(model.formatKnowledgeAge(ago(3_600_000), now), '1 小时前')
  assert.equal(model.formatKnowledgeAge(ago(23 * 3_600_000), now), '23 小时前')
  assert.equal(model.formatKnowledgeAge(ago(86_400_000), now), '1 天前')
  assert.equal(model.formatKnowledgeAge(ago(29 * 86_400_000), now), '29 天前')
  // Local-time absolute date (TZ independent: both instants are local noon, 40 days apart).
  assert.equal(
    model.formatKnowledgeAge(new Date(2026, 9, 19, 12, 0, 0).getTime(), new Date(2026, 10, 28, 12, 0, 0).getTime()),
    '2026-10-19',
  )
  assert.equal(model.formatKnowledgeAge(ago(60_000), now, 'en'), '1 min ago')
  assert.equal(model.formatKnowledgeAge(ago(0), now, 'en'), 'just now')
  assert.equal(model.formatKnowledgeAge(ago(86_400_000), now, 'en'), '1 d ago')
  // Host timestamps may be ISO strings, epoch numbers or numeric strings.
  assert.equal(model.formatKnowledgeAge(String(now - 60_000), now), '1 分钟前')
  assert.equal(model.formatKnowledgeAge(undefined, now), '')
  assert.equal(model.formatKnowledgeAge(0, now), '', 'the Host epoch fallback renders no age')
  assert.equal(model.formatKnowledgeAge('not-a-timestamp', now), '')
})

test('@ knowledge source: scoped registration, frozen shape and dispose lifecycle', () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    const { fake, api } = applyFresh()
    assert.equal(fake.calls.knowledgeSources.length, 1, 'exactly one `@` source is registered')
    const source = fake.calls.knowledgeSources[0]
    assert.equal(source.trigger, '@')
    assert.equal(source.name, 'session-map-knowledge')
    assert.equal(source.order, -100, 'negative order sorts the group in front of `reference` (order 0)')
    assert.equal(source.showGroupTitle, false, 'only the section title row is rendered')
    assert.equal(typeof source.candidates, 'function')
    assert.equal(typeof source.onPick, 'function')

    assert.deepEqual(api.ui.hasKnowledgeSource(), { registered: true, error: null })
    fake.dispose()
    assert.deepEqual(api.ui.hasKnowledgeSource(), { registered: false, error: null }, 'dispose unregisters the source')
    assert.equal(fake.calls.knowledgeSourceDisposed, 1)
  } finally {
    console.warn = warn
  }
})

test('@ knowledge source: session cwd payload, quoted short-circuit, Host order, cache and pick', async () => {
  const now = Date.now()
  const items = [
    knowledgeItem('k-release', '发布流程', 'session-map-knowledge/release.md', now - 12 * 60_000),
    knowledgeItem('k-deploy', '部署手册', 'session-map-knowledge/deploy guide.md', now - 2 * 3_600_000),
  ]
  const knowledgeCalls = []
  const { fake, api } = applyFresh({
    rpcCall: (endpoint, payload) => {
      if (endpoint === 'knowledge.list') {
        knowledgeCalls.push(payload)
        return { ok: true, value: { items, count: items.length } }
      }
      return { ok: true, value: {} }
    },
  })
  // The source reads the workspace root from the retained session row's `cwd`.
  fake.sessionsList.set((state) => ({
    ...state,
    byId: { ...state.byId, 'session-current': { ...state.byId['session-current'], cwd: 'D:\\ws\\demo' } },
  }))
  const source = fake.calls.knowledgeSources[0]
  const session = { sessionId: 'session-current' }

  assert.deepEqual(await source.candidates(session, { query: '', quoted: true }), [], 'quoted input is left to the native source')
  assert.equal(knowledgeCalls.length, 0, 'no Host call while a quoted path is being typed')

  const candidates = await source.candidates(session, { query: '', quoted: false })
  assert.deepEqual(knowledgeCalls, [{ workspaceRoot: 'D:\\ws\\demo' }], 'payload is exactly {workspaceRoot}')
  assert.deepEqual(candidates.map((candidate) => candidate.name), ['发布流程', '部署手册'], 'Host updatedAt-desc order kept')
  assert.equal(candidates[0].section, '知识')
  assert.match(candidates[0].description, /^12 分钟前 · session-map-knowledge\/release\.md$/)

  // A second menu open inside the 5 s window must reuse the cache.
  await source.candidates(session, { query: '', quoted: false })
  assert.equal(knowledgeCalls.length, 1, 'the per-workspace list is cached')

  // The harness hook shares the same pipeline (same cache entry, query filtering).
  const filtered = await api.ui.knowledgeMentionCandidates({ query: 'DEPLOY' })
  assert.deepEqual(filtered.map((candidate) => candidate.name), ['部署手册'], 'title/path filtering is case-insensitive')
  assert.equal(knowledgeCalls.length, 1, 'the hook reuses the same cache')

  const picked = source.onPick({ candidate: candidates[0], action: 'pick' })
  assert.deepEqual(picked, {
    insert: {
      source: 'reference',
      ref: '@session-map-knowledge/release.md',
      label: '发布流程',
      appearance: 'file',
      clipboardText: '@session-map-knowledge/release.md',
    },
  })
  assert.deepEqual(api.ui.knowledgeMentionPick(candidates[0].value), picked, 'harness pick equals onPick')
  assert.equal(
    api.ui.knowledgeMentionPick(JSON.stringify({ kind: 'knowledge', id: 'k', title: 't', path: 'x y.md', mention: '@"x y.md"' })).insert.ref,
    '@"x y.md"',
    'a quoted mention is inserted verbatim',
  )
  assert.equal(api.ui.knowledgeMentionPick('not-json'), undefined)
  assert.equal(api.ui.knowledgeMentionPick(undefined), undefined)

  // Aborting the fetch (menu closed / query superseded) yields no candidates and no throw.
  const controller = new AbortController()
  controller.abort()
  assert.deepEqual(await source.candidates(session, { query: '', quoted: false, signal: controller.signal }), [])

  // A session without a known cwd never touches the Host.
  assert.deepEqual(await source.candidates({ sessionId: 'unknown-session' }, { query: '', quoted: false }), [])
  assert.equal(knowledgeCalls.length, 1)
  fake.dispose()
})

test('@ knowledge source: Host failure or missing endpoint yields [] without throwing (cached)', async () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    let calls = 0
    const failing = applyFresh({
      rpcCall: (endpoint) => {
        if (endpoint !== 'knowledge.list') return { ok: true, value: {} }
        calls += 1
        return { ok: false, error: { code: 'E_UNKNOWN', message: 'unknown method knowledge.list', details: {} } }
      },
    })
    assert.deepEqual(await failing.api.ui.knowledgeMentionCandidates({ workspaceRoot: 'D:\\ws\\demo' }), [])
    assert.deepEqual(await failing.api.ui.knowledgeMentionCandidates({ workspaceRoot: 'D:\\ws\\demo' }), [])
    assert.equal(calls, 1, 'a failed listing is cached as an empty list (no retry storm)')
    // The rest of the harness is alive after the failure.
    assert.equal(typeof failing.api.ui.hasKnowledgeSource, 'function')
    failing.fake.dispose()

    let thrown = 0
    const transport = applyFresh({
      rpcCall: (endpoint) => {
        if (endpoint !== 'knowledge.list') return { ok: true, value: {} }
        thrown += 1
        const error = new Error('connection closed')
        error.code = 'E_TRANSPORT'
        throw error
      },
    })
    const source = transport.fake.calls.knowledgeSources[0]
    transport.fake.sessionsList.set((state) => ({
      ...state,
      byId: { ...state.byId, 'session-current': { ...state.byId['session-current'], cwd: 'D:\\ws\\demo' } },
    }))
    assert.deepEqual(await source.candidates({ sessionId: 'session-current' }, { query: '', quoted: false }), [])
    assert.equal(thrown, 1)
    transport.fake.dispose()
  } finally {
    console.warn = warn
  }
})

test('@ knowledge source: concurrent menus share one in-flight knowledge.list', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let calls = 0
  const { fake } = applyFresh({
    rpcCall: (endpoint) => {
      if (endpoint !== 'knowledge.list') return { ok: true, value: {} }
      calls += 1
      return gate
    },
  })
  fake.sessionsList.set((state) => ({
    ...state,
    byId: { ...state.byId, 'session-current': { ...state.byId['session-current'], cwd: 'D:\\ws\\demo' } },
  }))
  const source = fake.calls.knowledgeSources[0]
  const session = { sessionId: 'session-current' }
  const first = source.candidates(session, { query: '', quoted: false })
  const second = source.candidates(session, { query: '', quoted: false })
  release({ ok: true, value: { items: [], count: 0 } })
  assert.deepEqual(await Promise.all([first, second]), [[], []])
  assert.equal(calls, 1, 'in-flight requests are deduped per workspace')
  fake.dispose()
})

test('@ knowledge source: missing inputTriggers or a throwing registration degrades silently', () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    const fresh = loadClient()
    const fake = createFakeCtx()
    delete fake.services.inputTriggers
    fresh.plugin.apply(fake.ctx)
    assert.deepEqual(fresh.window.__dsm_test.ui.hasKnowledgeSource(), { registered: false, error: null })
    assert.equal(typeof fresh.window.__dsm_test.ping, 'function', 'the plugin still loads without the trigger service')
    fake.dispose()

    const broken = loadClient()
    const brokenCtx = createFakeCtx()
    brokenCtx.services.inputTriggers.registerSource = () => {
      throw new Error('slash source "@session-map-knowledge" is already registered')
    }
    broken.plugin.apply(brokenCtx.ctx)
    const state = broken.window.__dsm_test.ui.hasKnowledgeSource()
    assert.equal(state.registered, false)
    assert.match(state.error, /already registered/)
    assert.equal(typeof broken.window.__dsm_test.ui.knowledgeMentionPick, 'function')
    brokenCtx.dispose()
  } finally {
    console.warn = warn
  }
})

test('rpc fallback: a transport refusal switches to the direct /session-map channel (Desktop dsh-app://app)', async () => {
  const fresh = loadClient()
  const fake = createFakeCtx({
    rpcCall: () => {
      throw new Error('transport failure for /session-map/ping: HTTP 403')
    },
  })
  fresh.plugin.apply(fake.ctx)
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    const body = JSON.parse(init.body)
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: true, value: { version: 'direct', capabilities: { host: true } } },
        }),
    }
  }
  try {
    const value = await fresh.window.__dsm_test.rpc.call('ping', {})
    assert.deepEqual(value, { version: 'direct', capabilities: { host: true } })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/session-map/ping', 'the fallback stays same-origin')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.credentials, 'include')
    const payload = JSON.parse(calls[0].init.body)
    assert.equal(payload.type, 'client-request')
    assert.equal(payload.method, 'ping')
    // sticky: the next call goes straight to the direct channel
    await fresh.window.__dsm_test.rpc.call('settings.get', {})
    assert.equal(calls.length, 2)
    assert.equal(calls[1].url, '/session-map/settings.get')
  } finally {
    globalThis.fetch = originalFetch
    fake.dispose()
  }
})

test('rpc fallback: a Host business error does not retry over the direct channel', async () => {
  const fresh = loadClient()
  let platformCalls = 0
  const fake = createFakeCtx({
    rpcCall: () => {
      platformCalls += 1
      return { ok: false, error: { code: 'E_INVALID', message: 'bad payload', details: {} } }
    },
  })
  fresh.plugin.apply(fake.ctx)
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    throw new Error('must not be called')
  }
  try {
    await assert.rejects(() => fresh.window.__dsm_test.rpc.call('ping', {}), (error) => error.code === 'E_INVALID')
    assert.equal(platformCalls, 1)
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
    fake.dispose()
  }
})

test('canvas browse: localizes known shortcuts and preserves custom Host labels', async () => {
  const labels = [
    ['workspace', '工作区', 'Workspace'],
    ['knowledge', '知识目录', 'Knowledge directory'],
    ['home', '主目录', 'Home'],
    ['desktop', '桌面', 'Desktop'],
    ['documents', '文档', 'Documents'],
    ['downloads', '下载', 'Downloads'],
    ['custom', 'My folder', 'My folder'],
  ]
  const shortcuts = labels.map(([id]) => ({ id, label: id === 'custom' ? 'My folder' : 'Host', path: KNOWLEDGE_WS }))
  const { fake, api } = applyFresh({
    rpcCall: (endpoint) => endpoint === 'fs.browse'
      ? { ok: true, value: { ...browseRootsValue(), shortcuts } }
      : { ok: true, value: {} },
  })
  api.ui.openAddExistingKnowledge({ clientX: 300, clientY: 200, worldX: 100, worldY: 60 })
  await flushAsync(4)
  for (const active of ['en', 'zh']) {
    fake.ctx.locale.getSnapshot = () => ({ active, revision: 2 })
    const tree = renderPushedDialog(fake, 'knowledge-pick')
    for (const [id, zh, en] of labels) {
      const button = findDeep(tree, (node) => node.props?.['data-dsm-browse-shortcut'] === id)
      assert.equal(button.children[0], active === 'en' ? en : zh)
      assert.equal(button.props['data-dsm-browse-label'], button.children[0])
      assert.equal(button.props['data-dsm-browse-path'], KNOWLEDGE_WS)
    }
  }
})
