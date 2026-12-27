/**
 * Host unit tests · Obsidian wiki links + `knowledgeLinks` on map.load/map.delta
 * (UX v2 spec §1.4 / §2).
 *
 * Pure Node: the resolver tests use plain records, the store test uses a temp
 * directory and the RPC tests boot the real plugin with a fake Cordis context.
 */

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  KnowledgeStore,
  buildKnowledgeLinks,
  compareKnowledgeLinks,
  extractWikiLinks,
  normalizeWikiTarget,
  parseWikiLink,
  resolveWikiTarget,
} from '../lib/knowledge.js'
import { apply } from '../index.js'

/* ------------------------------------------------------------------------- *
 * Pure functions
 * ------------------------------------------------------------------------- */

test('wiki links: extracts all four syntax variants (alias/heading/embed)', () => {
  const links = extractWikiLinks(
    '见 [[Alpha]]，再看 [[Beta|B 别名]]，然后 [[Gamma#概述]]，最后 ![[Delta]]。',
  )
  assert.deepEqual(
    links.map((link) => [link.target, link.alias ?? null, link.heading ?? null, link.embedded]),
    [
      ['Alpha', null, null, false],
      ['Beta', 'B 别名', null, false],
      ['Gamma', null, '概述', false],
      ['Delta', null, null, true],
    ],
  )

  // Alias and heading combine; the alias is everything after the first `|`.
  const combined = extractWikiLinks('[[Target#Heading|Alias]] [[T|Alias#NotHeading]]')
  assert.deepEqual(
    combined.map((link) => [link.target, link.heading ?? null, link.alias ?? null]),
    [
      ['Target', 'Heading', 'Alias'],
      ['T', null, 'Alias#NotHeading'],
    ],
  )
})

test('wiki links: heading-only, empty and multi-line payloads are not links', () => {
  assert.deepEqual(extractWikiLinks('[[]] [[#heading]] [[|alias]] [[   ]]'), [])
  assert.deepEqual(extractWikiLinks('[[first\nsecond]]'), [])
  assert.deepEqual(extractWikiLinks(''), [])
  assert.deepEqual(extractWikiLinks(undefined), [])
  assert.deepEqual(extractWikiLinks('no links here'), [])
})

test('wiki links: fenced code blocks and inline code are ignored', () => {
  const markdown = [
    '# Body',
    '',
    '正常 [[Real]]。',
    '',
    '```md',
    '[[InFence]]',
    '```',
    '',
    '~~~',
    '![[AlsoInFence]]',
    '~~~',
    '',
    '行内 `[[InCode]]` 后 [[AlsoReal]]。',
  ].join('\n')
  assert.deepEqual(extractWikiLinks(markdown).map((link) => link.target), ['Real', 'AlsoReal'])
})

test('parseWikiLink: trims and splits alias/heading', () => {
  assert.equal(parseWikiLink(''), null)
  assert.equal(parseWikiLink('   '), null)
  assert.equal(parseWikiLink('|alias'), null)
  assert.equal(parseWikiLink('#heading'), null)
  assert.equal(parseWikiLink('  Target  ').target, 'Target')
  const parsed = parseWikiLink(' Target # heading | alias ')
  assert.equal(parsed.target, 'Target')
  assert.equal(parsed.heading, 'heading')
  assert.equal(parsed.alias, 'alias')
})

test('normalizeWikiTarget: strips .md, normalizes separators and ./', () => {
  assert.equal(normalizeWikiTarget('dir\\file.MD'), 'dir/file')
  assert.equal(normalizeWikiTarget('./dir/file.md'), 'dir/file')
  assert.equal(normalizeWikiTarget('  plain  '), 'plain')
  assert.equal(normalizeWikiTarget(''), '')
  // A mid-name `.md` is untouched.
  assert.equal(normalizeWikiTarget('a.md.b'), 'a.md.b')
})

test('resolveWikiTarget: id → stem → path → title resolution order', () => {
  const records = [
    { id: 'kn_ALPHA', relPath: 'session-map-knowledge/Alpha-Note.md', title: 'Alpha Note' },
    { id: 'file:0123456789abcdef', relPath: 'session-map-knowledge/中文标题.md', title: '中文 标题' },
    { id: 'kn_TITLE', relPath: 'session-map-knowledge/title-clash.md', title: 'alpha-note' },
  ]
  const ids = (target) => resolveWikiTarget(records, target)?.id

  // 1) exact knowledge id
  assert.equal(ids('kn_ALPHA'), 'kn_ALPHA')
  assert.equal(ids('file:0123456789abcdef'), 'file:0123456789abcdef')
  // 2) file-name stem (case-insensitive, `.md` stripped, `/` normalized)
  assert.equal(ids('alpha-note'), 'kn_ALPHA')
  assert.equal(ids('ALPHA-NOTE.md'), 'kn_ALPHA')
  assert.equal(ids('中文标题'), 'file:0123456789abcdef')
  // 3) workspace-relative path (with or without `.md`, any separator/case)
  assert.equal(ids('session-map-knowledge/alpha-note'), 'kn_ALPHA')
  assert.equal(ids('SESSION-MAP-KNOWLEDGE\\Alpha-Note.MD'), 'kn_ALPHA')
  assert.equal(ids('./session-map-knowledge/alpha-note.md'), 'kn_ALPHA')
  // 4) frontmatter title (trimmed, case-insensitive); a stem match wins first
  assert.equal(ids(' 中文 标题 '), 'file:0123456789abcdef')
  assert.equal(ids('alpha note'), 'kn_ALPHA')
  // Stem beats title when both would match.
  assert.equal(ids('alpha-note'), 'kn_ALPHA')
  // Unresolved targets are ignored.
  assert.equal(ids('missing'), undefined)
  assert.equal(ids(''), undefined)
  assert.equal(resolveWikiTarget([], 'alpha-note'), undefined)
})

test('buildKnowledgeLinks: self-reference, unresolved, dedupe and deterministic order', () => {
  const records = [
    { id: 'id-c', relPath: 'session-map-knowledge/c.md', title: 'C 标题' },
    { id: 'id-b', relPath: 'session-map-knowledge/b.md', title: 'B 标题' },
    { id: 'id-a', relPath: 'session-map-knowledge/a.md', title: 'A 标题' },
  ]
  const bodies = new Map([
    ['id-a', '# A\n\n[[B 标题]]'],
    ['id-b', '# B\n\n[[A 标题]] [[A 标题|别名]] [[B 标题]] [[不存在的]] ![[A 标题]]'],
    ['id-c', '# C\n\nno links'],
  ])
  const links = buildKnowledgeLinks(records, bodies)
  assert.deepEqual(links, [
    { fromId: 'id-a', toId: 'id-b' },
    { fromId: 'id-b', toId: 'id-a' },
  ])
  // Same graph for a different input order (stable sort).
  assert.deepEqual(buildKnowledgeLinks([...records].reverse(), bodies), links)
  // Nothing to resolve → empty graph.
  assert.deepEqual(buildKnowledgeLinks(records, {}), [])
  assert.deepEqual(buildKnowledgeLinks([], bodies), [])
})

test('compareKnowledgeLinks orders by fromId then toId', () => {
  const links = [
    { fromId: 'b', toId: 'a' },
    { fromId: 'a', toId: 'b' },
    { fromId: 'a', toId: 'a' },
  ]
  assert.deepEqual([...links].sort(compareKnowledgeLinks), [
    { fromId: 'a', toId: 'a' },
    { fromId: 'a', toId: 'b' },
    { fromId: 'b', toId: 'a' },
  ])
})

/* ------------------------------------------------------------------------- *
 * KnowledgeStore integration
 * ------------------------------------------------------------------------- */

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsm-wikilinks-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('KnowledgeStore.knowledgeLinks: resolves by title/id and refreshes after update', async (t) => {
  const root = await tempDir(t)
  const store = new KnowledgeStore({ root })
  const a = await store.create({
    title: '知识甲',
    markdown: '# 知识甲\n\n参见 [[知识乙]] 与 [[知识乙|别名]]。\n',
  })
  const b = await store.create({
    title: '知识乙',
    markdown: `# 知识乙\n\n回链 [[${a.id}]]，自引 [[知识乙]]，未知 [[不存在]]。\n`,
  })
  const expected = [
    { fromId: a.id, toId: b.id },
    { fromId: b.id, toId: a.id },
  ].sort(compareKnowledgeLinks)
  assert.deepEqual(await store.knowledgeLinks(), expected)

  // A normal knowledge.update() drops the cached body → the graph refreshes.
  await store.update(b.id, { markdown: '# 知识乙\n\n链接已断开。\n' })
  assert.deepEqual(await store.knowledgeLinks(), [{ fromId: a.id, toId: b.id }])
  await store.update(a.id, { markdown: '# 知识甲\n\n只有自引 [[知识甲]]。\n' })
  assert.deepEqual(await store.knowledgeLinks(), [])
})

/* ------------------------------------------------------------------------- *
 * RPC: map.load / map.delta
 * ------------------------------------------------------------------------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function removeDir(target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true })
      return
    } catch (error) {
      if (!['ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES'].includes(error?.code) || attempt >= 20) return
      await sleep(25)
    }
  }
}

/** Boot the plugin into a fake Cordis context (same shape as host-rpc tests). */
async function harness(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'dsm-wikilinks-rpc-'))
  const ws = path.join(home, 'ws')
  await mkdir(ws, { recursive: true })
  const services = {
    workspaceRegistry: { list: () => [{ id: 'w1', path: ws, title: 'Test WS' }] },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => ({ inheritedEventCount: 0, events: [] }),
      readTitleSnapshot: async () => ({ title: '主会话标题' }),
    },
  }
  let capturedRoute
  const ctx = {
    get: (name) => services[name],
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
    webServer: {
      register(route) {
        capturedRoute = route
        return () => {}
      },
    },
  }
  const runtime = apply(ctx, { dshHome: home })
  t.after(async () => {
    try {
      await runtime.dispose()
    } catch {
      // best effort
    }
    await removeDir(home)
  })

  async function rpc(endpoint, payload) {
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

  return { rpc, ws, home }
}

test('RPC: map.load / map.delta carry knowledgeLinks and refresh after knowledge changes', async (t) => {
  const { rpc, ws } = await harness(t)
  const resultOf = (response) => response.result

  const load0 = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.equal(load0.ok, true, JSON.stringify(load0))
  assert.deepEqual(load0.value.knowledgeLinks, [])

  const savedA = resultOf(await rpc('knowledge.save', {
    workspaceRoot: ws,
    draftId: 'draft-a',
    title: '知识甲',
    markdown: '# 知识甲\n\n参考 [[知识乙]]。\n',
    source: { kind: 'session', id: 'session-1', title: '主会话' },
  }))
  assert.equal(savedA.ok, true, JSON.stringify(savedA))

  // The referenced document does not exist yet → no edge.
  const load1 = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.equal(load1.ok, true)
  assert.deepEqual(load1.value.knowledgeLinks, [])

  const savedB = resultOf(await rpc('knowledge.save', {
    workspaceRoot: ws,
    draftId: 'draft-b',
    title: '知识乙',
    markdown: '# 知识乙\n\n正文。\n',
  }))
  assert.equal(savedB.ok, true)

  // map.load resolves the link immediately after the second save.
  const load2 = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.deepEqual(load2.value.knowledgeLinks, [{ fromId: savedA.value.id, toId: savedB.value.id }])

  // The same revision bump delivers `knowledgeLinks` in the delta batch.
  const delta = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: load1.value.revision }))
  assert.equal(delta.ok, true)
  assert.ok(Array.isArray(delta.value.knowledge))
  assert.deepEqual(delta.value.knowledgeLinks, [{ fromId: savedA.value.id, toId: savedB.value.id }])

  // Breaking the link drops the edge from both endpoints.
  const updated = resultOf(await rpc('knowledge.update', {
    workspaceRoot: ws,
    id: savedA.value.id,
    markdown: '# 知识甲\n\n链接已断开。\n',
  }))
  assert.equal(updated.ok, true, JSON.stringify(updated))
  const load3 = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.deepEqual(load3.value.knowledgeLinks, [])
  const delta3 = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: load2.value.revision }))
  assert.deepEqual(delta3.value.knowledgeLinks, [])

  // Up-to-date clients still get the minimal delta shape.
  const upToDate = resultOf(await rpc('map.delta', { workspaceRoot: ws, sinceRevision: load3.value.revision }))
  assert.deepEqual(upToDate.value, { revision: load3.value.revision })
})
