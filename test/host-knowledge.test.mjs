/**
 * Host unit tests · knowledge document store / frontmatter / slug / mentions.
 *
 * Pure Node (no DSH boot): `node --test test/`.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  KnowledgeStore,
  composeDocument,
  extractFirstH1,
  externalKnowledgeId,
  matchMentionInRecords,
  normalizeMentionPath,
  parseDocument,
  parseScalar,
  parseYamlSubset,
  serializeFrontmatter,
  slugify,
  startsWithH1,
} from '../lib/knowledge.js'

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsm-knowledge-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('frontmatter: roundtrip scalars, nested source and inline tag array', () => {
  const frontmatter = {
    schemaVersion: 1,
    id: 'kn_01J8ZQ7K3M4N5P6Q7R8S9T0V',
    title: '30 人：干旱 生存规划 #1',
    createdAt: '2026-10-26T12:34:56.000Z',
    updatedAt: '2026-10-26T12:40:00.000Z',
    source: { kind: 'session', id: 'session-1a2b', title: '海狸浮生记' },
    tags: ['海狸浮生记', '生存规划'],
  }
  const doc = composeDocument(frontmatter, '# 标题\n\n## 摘要\n正文。\n')
  const parsed = parseDocument(doc)
  assert.equal(parsed.error, null)
  assert.deepEqual(parsed.frontmatter, frontmatter)
  assert.equal(parsed.body, '# 标题\n\n## 摘要\n正文。\n')
  // The title contains `: ` and ` #`, which must have been quoted.
  assert.match(doc, /title: "30 人：干旱 生存规划 #1"/u)
})

test('frontmatter: block list syntax and comment stripping', () => {
  const parsed = parseYamlSubset(['tags:', '  - alpha', '  - "b # c"', '', '# comment', 'ok: true'].join('\n'))
  assert.deepEqual(parsed, { tags: ['alpha', 'b # c'], ok: true })
  // Unquoted scalar with a trailing comment loses only the comment tail.
  assert.deepEqual(parseYamlSubset('title: 标题 # 注释'), { title: '标题' })
})

test('frontmatter: scalar parsing rules', () => {
  assert.equal(parseScalar('42'), 42)
  assert.equal(parseScalar('true'), true)
  assert.equal(parseScalar('null'), null)
  assert.equal(parseScalar('~'), null)
  assert.equal(parseScalar('"a: b"'), 'a: b')
  assert.equal(parseScalar("'it''s'"), "it's")
  assert.equal(parseScalar('2026-10-26T12:34:56.000Z'), '2026-10-26T12:34:56.000Z')
})

test('frontmatter: malformed input is tolerated (metadata anomaly, body kept)', () => {
  const unterminated = parseDocument('---\ntitle: no closing fence\n\n# Body\n')
  assert.equal(unterminated.frontmatter, null)
  assert.equal(unterminated.error, 'unterminated frontmatter')
  assert.match(unterminated.body, /# Body/u)

  const unsupported = parseDocument('---\ntitle: ok\nbad line without colon\n---\n\n# Body\n')
  assert.equal(unsupported.frontmatter, null)
  assert.match(unsupported.error, /invalid frontmatter line/u)
  assert.equal(unsupported.body, '# Body\n')

  // No frontmatter at all.
  const plain = parseDocument('# Just a doc\n')
  assert.equal(plain.frontmatter, null)
  assert.equal(plain.error, null)
  assert.equal(plain.body, '# Just a doc\n')
})

test('frontmatter: CRLF and BOM are accepted', () => {
  const text = '\uFEFF---\r\ntitle: CRLF\r\ntags: [a]\r\n---\r\n\r\n# Body\r\n'
  const parsed = parseDocument(text)
  assert.equal(parsed.error, null)
  assert.equal(parsed.frontmatter.title, 'CRLF')
  assert.deepEqual(parsed.frontmatter.tags, ['a'])
  assert.equal(parsed.body, '# Body\n')
})

test('serializeFrontmatter: stable key order and quotes unsafe strings', () => {
  const text = serializeFrontmatter({
    tags: ['a'],
    title: 'x',
    id: 'kn_1',
    schemaVersion: 1,
    createdAt: 'c',
    updatedAt: 'u',
    source: { kind: 'knowledge', id: 'kn_0' },
  })
  assert.match(text, /^---\nschemaVersion: 1\nid: kn_1\ntitle: x\ncreatedAt: c\nupdatedAt: u\nsource:\n {2}kind: knowledge\n {2}id: kn_0\ntags: \[a\]\n---\n$/u)
})

test('slugify: keeps CJK, letters, digits and dashes, caps at 40 chars', () => {
  assert.equal(slugify('  Hello  World!  '), 'hello-world')
  assert.equal(slugify('30 人 30 天干旱生存规划'), '30-人-30-天干旱生存规划')
  assert.equal(slugify('a/b\\c:d*e?f'), 'abcdef')
  assert.equal(slugify('!!!'), 'knowledge')
  assert.equal(slugify('x'.repeat(100)).length, 40)
  // No trailing dash after truncation.
  assert.ok(!slugify('ab '.repeat(30)).endsWith('-'))
})

test('extractFirstH1 skips fenced code blocks', () => {
  assert.equal(extractFirstH1('```\n# not a title\n```\n\n# Real Title\n'), 'Real Title')
  assert.equal(extractFirstH1('no heading'), undefined)
  assert.equal(startsWithH1('# yes'), true)
  assert.equal(startsWithH1('text\n# no'), false)
})

test('normalizeMentionPath: quotes, separators, absolute paths and traversal', () => {
  const root = process.platform === 'win32' ? 'D:\\work\\ws' : '/work/ws'
  assert.equal(normalizeMentionPath('session-map-knowledge/a.md', root), 'session-map-knowledge/a.md')
  assert.equal(normalizeMentionPath('session-map-knowledge\\a.md', root), 'session-map-knowledge/a.md')
  assert.equal(normalizeMentionPath('"session-map-knowledge/a b.md"', root), 'session-map-knowledge/a b.md')
  assert.equal(normalizeMentionPath('@session-map-knowledge/a.md'.slice(1), root), 'session-map-knowledge/a.md')
  assert.equal(normalizeMentionPath('session-map-knowledge/a.md,', root), 'session-map-knowledge/a.md')
  assert.equal(normalizeMentionPath('./a.md', root), 'a.md')
  assert.equal(normalizeMentionPath('../outside.md', root), null)
  assert.equal(normalizeMentionPath('a/../../outside.md', root), null)
  assert.equal(normalizeMentionPath('', root), null)
  assert.equal(normalizeMentionPath('a\u0000b', root), null)
  // Prose glued to the mention (no whitespace) must not be part of the path.
  assert.equal(
    normalizeMentionPath('session-map-knowledge/a.md，并用一句话说明它覆盖的主题。', root),
    'session-map-knowledge/a.md',
  )
  assert.equal(normalizeMentionPath('session-map-knowledge/a.md。', root), 'session-map-knowledge/a.md')

  const absoluteInside = path.join(root, 'session-map-knowledge', 'a.md')
  assert.equal(normalizeMentionPath(absoluteInside, root), 'session-map-knowledge/a.md')
  const absoluteOutside = path.join(path.dirname(root), 'outside.md')
  assert.equal(normalizeMentionPath(absoluteOutside, root), null)
})

test('externalKnowledgeId is stable and path-conditioned', () => {
  const id = externalKnowledgeId('session-map-knowledge/foo.md')
  assert.match(id, /^file:[0-9a-f]{16}$/u)
  assert.equal(id, externalKnowledgeId('session-map-knowledge\\foo.md'))
  assert.notEqual(id, externalKnowledgeId('session-map-knowledge/bar.md'))
})

test('KnowledgeStore: create/list/read/update/search/delete', async (t) => {
  const root = await tempDir(t)
  const store = new KnowledgeStore({ root, dirName: 'session-map-knowledge' })
  assert.deepEqual(await store.list(), [])

  const created = await store.create({
    title: '海狸生存规划',
    markdown: '# 海狸生存规划\n\n## 摘要\n需要 30 天食物。\n',
    tags: ['海狸', '生存'],
    source: { kind: 'session', id: 'session-1', title: '主会话' },
  })
  assert.match(created.id, /^kn_[A-Z2-7]{26}$/u)
  assert.equal(created.relPath, `session-map-knowledge/${path.basename(created.relPath)}`)
  assert.match(path.basename(created.absPath), /^海狸生存规划-[A-Z2-7]{8}\.md$/u)
  const onDisk = await readFile(created.absPath, 'utf8')
  assert.match(onDisk, /^---\n/u)
  assert.match(onDisk, /id: kn_/u)
  assert.match(onDisk, /tags: \[海狸, 生存\]/u)

  const listed = await store.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].title, '海狸生存规划')
  assert.equal(listed[0].external, false)

  const read = await store.read(created.id)
  assert.match(read.markdown, /30 天食物/u)
  assert.deepEqual(read.source, { kind: 'session', id: 'session-1', title: '主会话' })

  const updated = await store.update(created.id, { title: '新标题', tags: ['新标签'] })
  assert.ok(updated.updatedAt)
  const reread = await store.read(created.id)
  assert.equal(reread.title, '新标题')
  assert.deepEqual(reread.tags, ['新标签'])

  const hit = await store.search('30 天')
  assert.equal(hit.hits.length, 1)
  assert.equal(hit.hits[0].id, created.id)
  assert.deepEqual((await store.search('HELLO')).hits, [])

  const deleted = await store.delete(created.id)
  assert.match(deleted.trashedPath, /\.trash\//u)
  assert.deepEqual(await store.list(), [])
})

test('KnowledgeStore: same title never overwrites (conflict suffix path)', async (t) => {
  const root = await tempDir(t)
  const store = new KnowledgeStore({ root })
  const first = await store.create({ title: '同名知识', markdown: '# 同名知识\n\nA' })
  const second = await store.create({ title: '同名知识', markdown: '# 同名知识\n\nB' })
  assert.notEqual(first.absPath, second.absPath)
  assert.equal((await store.list()).length, 2)
  assert.match(await readFile(first.absPath, 'utf8'), /A/u)
  assert.match(await readFile(second.absPath, 'utf8'), /B/u)
})

test('KnowledgeStore: external markdown without frontmatter is listed then adopted on update', async (t) => {
  const root = await tempDir(t)
  const dir = path.join(root, 'session-map-knowledge')
  await import('node:fs/promises').then((fs) => fs.mkdir(dir, { recursive: true }))
  const external = path.join(dir, '手写笔记.md')
  await writeFile(external, '# 手写标题\n\n外部内容 CASE-insensitive.\n', 'utf8')

  const store = new KnowledgeStore({ root })
  const [record] = await store.list()
  assert.equal(record.title, '手写标题')
  assert.equal(record.external, true)
  assert.equal(record.id, externalKnowledgeId('session-map-knowledge/手写笔记.md'))

  const read = await store.read(record.id)
  assert.equal(read.markdown, '# 手写标题\n\n外部内容 CASE-insensitive.\n')

  await store.update(record.id, { title: '手写标题' })
  const text = await readFile(external, 'utf8')
  assert.match(text, /^---\n/u)
  // External ids carry a `file:` prefix, so the serializer quotes them.
  assert.match(text, /id: "?file:[0-9a-f]{16}"?/u)
  // The external file was never moved/renamed.
  assert.deepEqual(await readdir(dir), ['手写笔记.md'])

  const hit = await store.search('case-INSENSITIVE')
  assert.equal(hit.hits.length, 1)
})

test('KnowledgeStore: broken frontmatter falls back to H1/filename with anomaly flag', async (t) => {
  const root = await tempDir(t)
  const dir = path.join(root, 'session-map-knowledge')
  await import('node:fs/promises').then((fs) => fs.mkdir(dir, { recursive: true }))
  await writeFile(path.join(dir, 'bad.md'), '---\ntitle: x\nthis is not yaml\n---\n\n# 回退标题\n', 'utf8')
  const store = new KnowledgeStore({ root })
  const [record] = await store.list()
  assert.equal(record.title, '回退标题')
  assert.ok(record.metadataError)
  assert.equal(record.external, true)
})

test('KnowledgeStore: skips dotfiles, non-md files and .trash', async (t) => {
  const root = await tempDir(t)
  const dir = path.join(root, 'session-map-knowledge')
  const fsp = await import('node:fs/promises')
  await fsp.mkdir(path.join(dir, '.trash'), { recursive: true })
  await writeFile(path.join(dir, 'keep.md'), '# keep\n', 'utf8')
  await writeFile(path.join(dir, 'notes.txt'), 'not markdown', 'utf8')
  await writeFile(path.join(dir, '.hidden.md'), '# hidden\n', 'utf8')
  await writeFile(path.join(dir, '.trash', 'old.md'), '# old\n', 'utf8')
  const store = new KnowledgeStore({ root })
  const list = await store.list()
  assert.deepEqual(list.map((record) => path.basename(record.relPath)), ['keep.md'])
})

test('matchMentionInRecords: exact relative path and unique-basename fallback', () => {
  const records = [
    { id: 'a', relPath: 'session-map-knowledge/alpha.md' },
    { id: 'b', relPath: 'session-map-knowledge/beta.md' },
  ]
  const root = process.platform === 'win32' ? 'D:\\ws' : '/ws'
  assert.equal(matchMentionInRecords(records, 'session-map-knowledge/alpha.md', root)?.id, 'a')
  // Knowledge file names are case-sensitive on POSIX; Windows resolves them case-insensitively.
  if (process.platform === 'win32') {
    assert.equal(matchMentionInRecords(records, 'SESSION-MAP-KNOWLEDGE/ALPHA.MD', root)?.id, 'a')
  }
  assert.equal(matchMentionInRecords(records, 'alpha.md', root)?.id, 'a')
  assert.equal(matchMentionInRecords(records, 'session-map-knowledge/alpha.md，并用一句话说明。', root)?.id, 'a')
  // Prose glued without any punctuation/whitespace: fall back to the `.md` boundary.
  assert.equal(matchMentionInRecords(records, 'session-map-knowledge/alpha.md请继续', root)?.id, 'a')
  assert.equal(matchMentionInRecords(records, '../alpha.md', root), undefined)
  assert.equal(matchMentionInRecords(records, 'missing.md', root), undefined)
})

test('KnowledgeStore: renaming a canvas-added document renames the file (title ↔ file name)', async (t) => {
  const root = await tempDir(t)
  const store = new KnowledgeStore({ root })
  // No `source` → the map card leads with the file name, so the file must follow a
  // title edit (field feedback: the card kept the old name after saving).
  const created = await store.create({ title: '旧标题', markdown: '# 旧标题\n\n正文内容保留。' })
  const oldAbs = created.absPath
  const oldRel = created.relPath

  const updated = await store.update(created.id, { title: '新的标题' })
  assert.notEqual(updated.relPath, oldRel, 'the file is renamed')
  assert.equal(updated.previousRelPath, oldRel)
  assert.match(path.basename(updated.relPath), /^新的标题-[A-Z2-7]{8}\.md$/u)
  assert.equal(updated.id, created.id, 'the knowledge id never changes')
  // Old name is gone, new name carries the same content + the new frontmatter title.
  await assert.rejects(stat(oldAbs), /ENOENT/u)
  const text = await readFile(path.join(root, updated.relPath), 'utf8')
  assert.match(text, /title: 新的标题/u)
  assert.match(text, /正文内容保留。/u)
  const listed = await store.list()
  assert.equal(listed.length, 1, 'renaming never duplicates the document')
  assert.equal(listed[0].title, '新的标题')
  assert.equal((await store.read(created.id)).markdown, '# 旧标题\n\n正文内容保留。')
})

test('KnowledgeStore: a title edit only renames canvas-added documents (source/generated keeps its file)', async (t) => {
  const root = await tempDir(t)
  const store = new KnowledgeStore({ root })
  const generated = await store.create({
    title: '生成的知识',
    markdown: '# 生成的知识\n',
    source: { kind: 'session', id: 'session-1', title: '会话' },
  })
  const updated = await store.update(generated.id, { title: '生成的知识（改名）' })
  assert.equal(updated.relPath, generated.relPath, 'generated knowledge keeps its file name')
  assert.equal(updated.previousRelPath, generated.relPath)
  assert.equal((await store.read(generated.id)).title, '生成的知识（改名）')

  // Markdown-only edit and a case/punctuation-only title edit never churn the file.
  const canvas = await store.create({ title: 'Canvas Note', markdown: '# Canvas Note\n' })
  assert.equal((await store.update(canvas.id, { markdown: '# Canvas Note\n\n补充。' })).relPath, canvas.relPath)
  assert.equal((await store.update(canvas.id, { title: 'canvas note' })).relPath, canvas.relPath)
  assert.equal((await store.read(canvas.id)).markdown, '# Canvas Note\n\n补充。')
})
