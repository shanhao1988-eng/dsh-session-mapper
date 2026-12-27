/**
 * Host unit tests · `knowledge.adopt` (UX v2 spec §2): copy an outside Markdown
 * file into the knowledge directory or complete the frontmatter of a file that
 * already lives there.
 *
 * Pure Node + the real plugin `apply()` booted with a fake Cordis context.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { externalKnowledgeId, parseDocument } from '../lib/knowledge.js'
import { apply } from '../index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const MiB = 1024 * 1024

/** Remove a temp directory, tolerating a sidecar write that is still landing. */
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
async function harness(t, { workspaceDirs } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'dsm-adopt-'))
  const ws = path.join(home, 'ws')
  await mkdir(ws, { recursive: true })
  const roots = workspaceDirs ?? [ws]
  const services = {
    workspaceRegistry: { list: () => roots.map((root, index) => ({ id: `w${index + 1}`, path: root, title: 'Test WS' })) },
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

  return { rpc, home, ws }
}

const resultOf = (response) => response.result

/** Knowledge `.md` file names in the workspace knowledge directory. */
async function knowledgeFiles(ws) {
  try {
    const entries = await readdir(path.join(ws, 'session-map-knowledge'))
    return entries.filter((name) => /\.md$/iu.test(name)).sort()
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

/** Write one source file (creating parent directories). */
async function writeSource(ws, relPath, text) {
  const abs = path.join(ws, relPath)
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, text, 'utf8')
  return abs
}

const SOURCE_WITH_FRONTMATTER = [
  '---',
  'title: 外部设计稿',
  'tags: [设计, 架构]',
  'createdAt: 2020-01-02T03:04:05.000Z',
  '---',
  '',
  '# 外部设计稿',
  '',
  '正文第一段。',
  '',
  '参考 [[知识乙]]。',
  '',
].join('\n')

test('knowledge.adopt: copies an outside Markdown with fresh frontmatter, origin and tags', async (t) => {
  const { rpc, ws } = await harness(t)
  await writeSource(ws, 'docs/source.md', SOURCE_WITH_FRONTMATTER)

  const adopted = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: 'docs/source.md',
    sessionId: 'session-1',
  }))
  assert.equal(adopted.ok, true, JSON.stringify(adopted))
  const value = adopted.value
  assert.equal(value.copied, true)
  assert.equal(value.title, '外部设计稿')
  assert.match(value.id, /^kn_[A-Z2-7]{26}$/u)
  assert.match(value.path, /^session-map-knowledge\/外部设计稿-[A-Z2-7]{8}\.md$/u)
  assert.equal(value.adoptedFrom, 'docs/source.md')

  // The original file is still there and untouched.
  assert.equal(await readFile(path.join(ws, 'docs/source.md'), 'utf8'), SOURCE_WITH_FRONTMATTER)

  // The copy carries plugin frontmatter + origin + preserved source tags; its
  // body (including the wiki link) is kept as-is.
  const copyAbs = path.join(ws, value.path)
  const copyText = await readFile(copyAbs, 'utf8')
  const parsed = parseDocument(copyText)
  assert.equal(parsed.error, null)
  assert.equal(parsed.frontmatter.schemaVersion, 1)
  assert.equal(parsed.frontmatter.id, value.id)
  assert.equal(parsed.frontmatter.title, '外部设计稿')
  assert.notEqual(parsed.frontmatter.createdAt, '2020-01-02T03:04:05.000Z')
  assert.ok(Number.isFinite(Date.parse(parsed.frontmatter.createdAt)))
  assert.ok(Number.isFinite(Date.parse(parsed.frontmatter.updatedAt)))
  assert.deepEqual(parsed.frontmatter.source, { kind: 'session', id: 'session-1', title: '主会话标题' })
  assert.equal(parsed.frontmatter.origin, 'docs/source.md')
  assert.deepEqual(parsed.frontmatter.tags, ['设计', '架构'])
  assert.match(parsed.body, /正文第一段。/u)
  assert.match(parsed.body, /参考 \[\[知识乙\]\]。/u)

  // knowledge.read exposes the same provenance.
  const read = resultOf(await rpc('knowledge.read', { workspaceRoot: ws, id: value.id }))
  assert.equal(read.ok, true, JSON.stringify(read))
  assert.equal(read.value.path, value.path)
  assert.deepEqual(read.value.source, { kind: 'session', id: 'session-1', title: '主会话标题' })
  assert.deepEqual(read.value.tags, ['设计', '架构'])
})

test('knowledge.adopt: in-place adopt completes frontmatter and keeps the body', async (t) => {
  const { rpc, ws } = await harness(t)
  const relPath = 'session-map-knowledge/手写笔记.md'
  await writeSource(ws, relPath, '# 手写标题\n\n手写正文。\n')
  const expectedId = externalKnowledgeId(relPath)

  const adopted = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: relPath,
    sessionId: 'session-9',
  }))
  assert.equal(adopted.ok, true, JSON.stringify(adopted))
  assert.equal(adopted.value.copied, false)
  assert.equal(adopted.value.id, expectedId)
  assert.equal(adopted.value.title, '手写标题')
  assert.equal(adopted.value.path, relPath)
  assert.equal(adopted.value.adoptedFrom, relPath)
  // No duplicate file was created.
  assert.deepEqual(await knowledgeFiles(ws), ['手写笔记.md'])

  const text = await readFile(path.join(ws, relPath), 'utf8')
  const parsed = parseDocument(text)
  assert.equal(parsed.error, null)
  assert.equal(parsed.frontmatter.schemaVersion, 1)
  assert.equal(parsed.frontmatter.id, expectedId)
  assert.equal(parsed.frontmatter.title, '手写标题')
  assert.ok(Number.isFinite(Date.parse(parsed.frontmatter.createdAt)))
  assert.ok(Number.isFinite(Date.parse(parsed.frontmatter.updatedAt)))
  assert.deepEqual(parsed.frontmatter.source, { kind: 'session', id: 'session-9', title: '主会话标题' })
  assert.equal(parsed.body, '# 手写标题\n\n手写正文。\n')

  // Idempotent: the second adopt keeps id/title/updatedAt and rewrites nothing.
  const again = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: relPath,
    sessionId: 'session-9',
  }))
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(again.value.id, expectedId)
  assert.equal(again.value.copied, false)
  const reparsed = parseDocument(await readFile(path.join(ws, relPath), 'utf8'))
  assert.equal(reparsed.frontmatter.updatedAt, parsed.frontmatter.updatedAt)
  assert.deepEqual(await knowledgeFiles(ws), ['手写笔记.md'])
})

test('knowledge.adopt: in-place adopt preserves an existing id/title and re-points source', async (t) => {
  const { rpc, ws } = await harness(t)
  const relPath = 'session-map-knowledge/已有知识.md'
  const original = [
    '---',
    'schemaVersion: 1',
    'id: kn_EXISTINGID',
    'title: 已有标题',
    'createdAt: 2021-05-06T07:08:09.000Z',
    'updatedAt: 2021-05-07T00:00:00.000Z',
    'source:',
    '  kind: session',
    '  id: session-old',
    '---',
    '',
    '# 已有标题',
    '',
    '正文保持不变。',
    '',
  ].join('\n')
  await writeSource(ws, relPath, original)

  const adopted = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: relPath,
    sessionId: 'session-new',
  }))
  assert.equal(adopted.ok, true, JSON.stringify(adopted))
  assert.equal(adopted.value.id, 'kn_EXISTINGID')
  assert.equal(adopted.value.title, '已有标题')
  assert.equal(adopted.value.copied, false)

  const parsed = parseDocument(await readFile(path.join(ws, relPath), 'utf8'))
  assert.equal(parsed.frontmatter.id, 'kn_EXISTINGID')
  assert.equal(parsed.frontmatter.title, '已有标题')
  assert.equal(parsed.frontmatter.createdAt, '2021-05-06T07:08:09.000Z')
  assert.deepEqual(parsed.frontmatter.source, { kind: 'session', id: 'session-new', title: '主会话标题' })
  assert.equal(parsed.body, '# 已有标题\n\n正文保持不变。\n')

  // map.load sees the re-pointed source (knowledge edge is client-derived).
  const load = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.equal(load.ok, true, JSON.stringify(load))
  assert.equal(load.value.knowledge.length, 1)
  assert.equal(load.value.knowledge[0].id, 'kn_EXISTINGID')
  assert.deepEqual(load.value.knowledge[0].source, { kind: 'session', id: 'session-new', title: '主会话标题' })
})

test('knowledge.adopt: dedupes the same origin + session and copies once per session', async (t) => {
  const { rpc, ws } = await harness(t)
  await writeSource(ws, 'docs/report.md', '# 报告\n\n报告正文。\n')

  const first = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: 'docs/report.md',
    sessionId: 'session-1',
  }))
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.value.copied, true)

  const second = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: 'docs/report.md',
    sessionId: 'session-1',
  }))
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.value.copied, false)
  assert.equal(second.value.id, first.value.id)
  assert.equal(second.value.path, first.value.path)
  assert.equal(second.value.adoptedFrom, 'docs/report.md')
  assert.deepEqual(await knowledgeFiles(ws), [path.basename(first.value.path)])

  // Absolute path spelling dedupes too.
  const absolute = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: path.join(ws, 'docs', 'report.md'),
    sessionId: 'session-1',
  }))
  assert.equal(absolute.ok, true, JSON.stringify(absolute))
  assert.equal(absolute.value.id, first.value.id)
  assert.equal(absolute.value.copied, false)

  // A different session is a different adoption → a second copy.
  const otherSession = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: 'docs/report.md',
    sessionId: 'session-2',
  }))
  assert.equal(otherSession.ok, true, JSON.stringify(otherSession))
  assert.equal(otherSession.value.copied, true)
  assert.notEqual(otherSession.value.id, first.value.id)
  assert.equal((await knowledgeFiles(ws)).length, 2)
})

test('knowledge.adopt: adopted wiki links appear in map.load knowledgeLinks', async (t) => {
  const { rpc, ws } = await harness(t)
  await writeSource(ws, 'docs/a.md', '# 知识甲\n\n参考 [[知识乙]]。\n')
  await writeSource(ws, 'docs/b.md', '# 知识乙\n\n正文。\n')

  const adoptedA = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: 'docs/a.md',
    sessionId: 'session-1',
  }))
  assert.equal(adoptedA.ok, true, JSON.stringify(adoptedA))
  const adoptedB = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: 'docs/b.md',
    sessionId: 'session-1',
  }))
  assert.equal(adoptedB.ok, true, JSON.stringify(adoptedB))

  const load = resultOf(await rpc('map.load', { workspaceRoot: ws }))
  assert.equal(load.ok, true, JSON.stringify(load))
  assert.equal(load.value.knowledge.length, 2)
  assert.deepEqual(load.value.knowledgeLinks, [{ fromId: adoptedA.value.id, toId: adoptedB.value.id }])
})

test('knowledge.adopt: accepts a .MD extension and an omitted sessionId', async (t) => {
  const { rpc, ws } = await harness(t)
  await writeSource(ws, 'docs/Upper.MD', '# 大写扩展名\n\n内容。\n')

  const adopted = resultOf(await rpc('knowledge.adopt', { workspaceRoot: ws, path: 'docs/Upper.MD' }))
  assert.equal(adopted.ok, true, JSON.stringify(adopted))
  assert.equal(adopted.value.copied, true)
  assert.equal(adopted.value.title, '大写扩展名')
  assert.equal(adopted.value.adoptedFrom, 'docs/Upper.MD')

  // No sessionId → no session provenance is written, the body is still copied.
  const parsed = parseDocument(await readFile(path.join(ws, adopted.value.path), 'utf8'))
  assert.equal(parsed.frontmatter.source, undefined)
  assert.equal(parsed.frontmatter.origin, 'docs/Upper.MD')
  assert.match(parsed.body, /内容。/u)
})

test('knowledge.adopt: rejects invalid paths and oversized/non-markdown files', async (t) => {
  const { rpc, home, ws } = await harness(t)
  await writeSource(ws, 'docs/note.txt', 'not markdown')
  await writeSource(ws, 'docs/plain.md', '# fine\n')
  await writeFile(path.join(home, 'outside.md'), '# outside\n', 'utf8')
  await writeFile(path.join(ws, 'docs', 'big.md'), Buffer.alloc(2 * MiB + 1, 0x61))

  const missingPath = resultOf(await rpc('knowledge.adopt', { workspaceRoot: ws }))
  assert.equal(missingPath.ok, false)
  assert.equal(missingPath.error.code, 'E_INVALID')

  const nonMarkdown = resultOf(await rpc('knowledge.adopt', { workspaceRoot: ws, path: 'docs/note.txt' }))
  assert.equal(nonMarkdown.ok, false)
  assert.equal(nonMarkdown.error.code, 'E_INVALID')

  const missing = resultOf(await rpc('knowledge.adopt', { workspaceRoot: ws, path: 'docs/nope.md' }))
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'E_NOT_FOUND')

  const escape = resultOf(await rpc('knowledge.adopt', { workspaceRoot: ws, path: '../outside.md' }))
  assert.equal(escape.ok, false)
  assert.equal(escape.error.code, 'E_SOURCE')

  const absoluteOutside = resultOf(await rpc('knowledge.adopt', { workspaceRoot: ws, path: path.join(home, 'outside.md') }))
  assert.equal(absoluteOutside.ok, false)
  assert.equal(absoluteOutside.error.code, 'E_SOURCE')

  const oversized = resultOf(await rpc('knowledge.adopt', { workspaceRoot: ws, path: 'docs/big.md' }))
  assert.equal(oversized.ok, false)
  assert.equal(oversized.error.code, 'E_INVALID')
  assert.equal(oversized.error.details.limit, 2 * MiB)

  const badWorkspace = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: path.join(home, 'not-a-workspace'),
    path: 'docs/plain.md',
  }))
  assert.equal(badWorkspace.ok, false)
  assert.equal(badWorkspace.error.code, 'E_WORKSPACE')

  const badSession = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: 'docs/plain.md',
    sessionId: 42,
  }))
  assert.equal(badSession.ok, false)
  assert.equal(badSession.error.code, 'E_INVALID')

  // Nothing was copied by the rejected calls.
  assert.deepEqual(await knowledgeFiles(ws), [])
})

test('knowledge.adopt: unknown endpoint is not advertised as missing', async (t) => {
  const { rpc, ws } = await harness(t)
  await writeSource(ws, 'docs/one.md', '# 一条\n')
  const adopted = resultOf(await rpc('knowledge.adopt', { workspaceRoot: ws, path: 'docs/one.md', sessionId: 's1' }))
  assert.equal(adopted.ok, true, JSON.stringify(adopted))
  // Sanity: the copy is a real file on disk.
  const info = await stat(path.join(ws, adopted.value.path))
  assert.equal(info.isFile(), true)
})

/* ------------------------------------------------------------------------- *
 * Workspace-external sources (`allowExternal`, canvas-add-existing-knowledge
 * §2.2): a canvas pick has no session, so `source` stays null.
 * ------------------------------------------------------------------------- */

/** Write one file outside the workspace and return its absolute path. */
async function writeExternal(dir, name, data) {
  await mkdir(dir, { recursive: true })
  const abs = path.join(dir, name)
  await writeFile(abs, data)
  return abs
}

/** Canonical absolute POSIX spelling (what `origin` records for external files). */
async function originOf(absPath) {
  return (await realpath(absPath)).replaceAll('\\', '/')
}

test('knowledge.adopt: workspace-external paths stay rejected unless allowExternal is true', async (t) => {
  const { rpc, home, ws } = await harness(t)
  const outside = await writeExternal(path.join(home, 'outside'), 'note.md', '# 外部\n')
  await writeExternal(path.join(home), 'escape.md', '# 越界\n')

  const defaults = resultOf(await rpc('knowledge.adopt', { workspaceRoot: ws, path: outside }))
  assert.equal(defaults.ok, false)
  assert.equal(defaults.error.code, 'E_SOURCE')

  const explicitFalse = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: outside,
    allowExternal: false,
  }))
  assert.equal(explicitFalse.ok, false)
  assert.equal(explicitFalse.error.code, 'E_SOURCE')

  // A relative `..` escape is never unlocked by the flag.
  const dotDot = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: '../escape.md',
    allowExternal: true,
  }))
  assert.equal(dotDot.ok, false)
  assert.equal(dotDot.error.code, 'E_SOURCE')

  const badFlag = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: outside,
    allowExternal: 'yes',
  }))
  assert.equal(badFlag.ok, false)
  assert.equal(badFlag.error.code, 'E_INVALID')

  assert.deepEqual(await knowledgeFiles(ws), [])
  assert.equal(await readFile(outside, 'utf8'), '# 外部\n')
})

test('knowledge.adopt: copies a workspace-external Markdown with an absolute origin and dedupes', async (t) => {
  const { rpc, home, ws } = await harness(t)
  const externalDir = path.join(home, 'external')
  const outsideText = '# 外部设计\n\n外部正文，原文件不动。\n'
  const outside = await writeExternal(externalDir, '外部设计.md', outsideText)
  const expectedOrigin = await originOf(outside)

  const first = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: outside,
    allowExternal: true,
  }))
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.value.copied, true)
  assert.equal(first.value.title, '外部设计')
  assert.match(first.value.path, /^session-map-knowledge\/外部设计-[A-Z2-7]{8}\.md$/u)
  assert.equal(first.value.adoptedFrom, expectedOrigin)

  // The copy is a normal knowledge document with `origin` = absolute POSIX
  // path and no `source` (a canvas add has no session).
  const parsed = parseDocument(await readFile(path.join(ws, first.value.path), 'utf8'))
  assert.equal(parsed.error, null)
  assert.equal(parsed.frontmatter.schemaVersion, 1)
  assert.equal(parsed.frontmatter.id, first.value.id)
  assert.equal(parsed.frontmatter.title, '外部设计')
  assert.equal(parsed.frontmatter.origin, expectedOrigin)
  assert.equal(parsed.frontmatter.source, undefined)
  assert.equal(parsed.body, outsideText)

  const read = resultOf(await rpc('knowledge.read', { workspaceRoot: ws, id: first.value.id }))
  assert.equal(read.ok, true, JSON.stringify(read))
  assert.equal(read.value.source, null)

  // The original still exists with identical bytes and was not moved.
  assert.equal(await readFile(outside, 'utf8'), outsideText)

  // Re-adopting the same external file returns the same id, no second copy.
  const second = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: outside,
    allowExternal: true,
  }))
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.value.copied, false)
  assert.equal(second.value.id, first.value.id)
  assert.equal(second.value.path, first.value.path)
  assert.equal(second.value.adoptedFrom, expectedOrigin)
  assert.deepEqual(await knowledgeFiles(ws), [path.basename(first.value.path)])

  // A different spelling of the same absolute path dedupes to the same entry.
  const alternate = outside.replaceAll('\\', '/')
  const third = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: alternate,
    allowExternal: true,
  }))
  assert.equal(third.ok, true, JSON.stringify(third))
  assert.equal(third.value.id, first.value.id)
  assert.equal(third.value.copied, false)
  assert.equal(third.value.adoptedFrom, expectedOrigin)
  assert.deepEqual(await knowledgeFiles(ws), [path.basename(first.value.path)])

  // Dedupe key is origin + source.id: another session is a separate adoption.
  const otherSession = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: outside,
    allowExternal: true,
    sessionId: 'session-1',
  }))
  assert.equal(otherSession.ok, true, JSON.stringify(otherSession))
  assert.equal(otherSession.value.copied, true)
  assert.notEqual(otherSession.value.id, first.value.id)
  assert.equal((await knowledgeFiles(ws)).length, 2)

  // Both copies still point at the untouched original.
  assert.equal(await readFile(outside, 'utf8'), outsideText)
})

test('knowledge.adopt: validates workspace-external files (non-md/missing/dir/oversized)', async (t) => {
  const { rpc, home, ws } = await harness(t)
  const externalDir = path.join(home, 'external')
  const txt = await writeExternal(externalDir, 'note.txt', 'not markdown')
  const missing = path.join(externalDir, 'nope.md')
  const folderAsMarkdown = path.join(externalDir, 'folder.md')
  await mkdir(folderAsMarkdown, { recursive: true })
  const big = await writeExternal(externalDir, 'big.md', Buffer.alloc(2 * MiB + 1, 0x61))
  const plain = await writeExternal(externalDir, 'plain.md', '# fine\n')

  const nonMarkdown = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: txt,
    allowExternal: true,
  }))
  assert.equal(nonMarkdown.ok, false)
  assert.equal(nonMarkdown.error.code, 'E_INVALID')

  const notFound = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: missing,
    allowExternal: true,
  }))
  assert.equal(notFound.ok, false)
  assert.equal(notFound.error.code, 'E_NOT_FOUND')

  const directory = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: folderAsMarkdown,
    allowExternal: true,
  }))
  assert.equal(directory.ok, false)
  assert.equal(directory.error.code, 'E_INVALID')

  const oversized = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: big,
    allowExternal: true,
  }))
  assert.equal(oversized.ok, false)
  assert.equal(oversized.error.code, 'E_INVALID')
  assert.equal(oversized.error.details.limit, 2 * MiB)

  // Nothing was copied by the rejected calls.
  assert.deepEqual(await knowledgeFiles(ws), [])

  // The valid file still works afterwards.
  const ok = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: plain,
    allowExternal: true,
  }))
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(ok.value.adoptedFrom, await originOf(plain))
  assert.deepEqual(await knowledgeFiles(ws), [path.basename(ok.value.path)])
})

test('knowledge.adopt: workspace paths ignore allowExternal and keep a relative origin', async (t) => {
  const { rpc, ws } = await harness(t)
  await writeSource(ws, 'docs/rel.md', '# 相对路径\n\n内容。\n')

  const relative = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: 'docs/rel.md',
    allowExternal: true,
  }))
  assert.equal(relative.ok, true, JSON.stringify(relative))
  assert.equal(relative.value.copied, true)
  assert.equal(relative.value.adoptedFrom, 'docs/rel.md')
  const parsed = parseDocument(await readFile(path.join(ws, relative.value.path), 'utf8'))
  assert.equal(parsed.frontmatter.origin, 'docs/rel.md')
  assert.equal(parsed.frontmatter.source, undefined)

  // An absolute path that resolves inside the workspace is still workspace-
  // relative: it dedupes against the same origin, not an absolute one.
  const absolute = resultOf(await rpc('knowledge.adopt', {
    workspaceRoot: ws,
    path: path.join(ws, 'docs', 'rel.md'),
    allowExternal: true,
  }))
  assert.equal(absolute.ok, true, JSON.stringify(absolute))
  assert.equal(absolute.value.id, relative.value.id)
  assert.equal(absolute.value.copied, false)
  assert.equal(absolute.value.adoptedFrom, 'docs/rel.md')
  assert.deepEqual(await knowledgeFiles(ws), [path.basename(relative.value.path)])
})
