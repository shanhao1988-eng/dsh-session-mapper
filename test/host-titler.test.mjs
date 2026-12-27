/**
 * Host unit tests · child-session titler (docs/child-title-design.md).
 *
 * Covers the pure title helpers (template / UTF-8 byte budget / fallback /
 * normalization), the pending-title store (persistence, `.bak`, TTL,
 * idempotency) and the phase-B flow with fake `sessions` / `sessionTitle` /
 * `llm` services (seed watermark, manual-rename respect, fallbacks,
 * duplicate-event safety, workspace filtering).
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  AUTO_TITLE_MAX_BYTES,
  CHILD_TITLE_MAX_BYTES,
  ChildTitler,
  DEFAULT_CHILD_TITLE_TEMPLATE,
  MAX_KNOWN_TITLES,
  MAX_KNOWN_TITLE_CHARS,
  PENDING_TITLES_SCHEMA_VERSION,
  PENDING_TITLES_TTL_MS,
  PendingTitleStore,
  buildChildTitle,
  extractUserMessageText,
  fallbackTitleFromMessage,
  formatLocalTime,
  isValidChildTitleTemplate,
  makeUniqueChildTitle,
  normalizeGeneratedTitle,
  normalizeKnownTitles,
  resolveChildTitleTemplate,
  truncateUtf8,
  utf8ByteLength,
} from '../lib/titler.js'
import { DEFAULT_SETTINGS } from '../lib/settings.js'
import { AppError } from '../lib/errors.js'

/** Fixed local timestamp: 2026-10-26 22:31:12 (second precision). */
const FIXED_DATE = new Date(2026, 9, 26, 22, 31, 12)
const FIXED_MS = FIXED_DATE.getTime()
const FIXED_STAMP = '2026-10-26 22:31:12'

async function tempHome(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'dsm-titler-'))
  // Some stores may still be flushing when the test body ends; fs.rm retries
  // transient ENOTEMPTY/EBUSY on Windows before giving up.
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  return home
}

/** One `user/message` session event. */
function userEvent(seq, text, { source = { kind: 'user' }, content } = {}) {
  return {
    type: 'user/message',
    seq,
    data: {
      id: `u-${seq}`,
      role: 'user',
      source,
      content: content ?? [{ type: 'text', text }],
    },
  }
}

/** Fake live session object (the store's `sessions.get(id)` result). */
function liveSession(id, { seq = 10, inheritedEventCount = 0 } = {}) {
  return { id, seq, inheritedEventCount, header: { id } }
}

/** Fake native `sessionTitle` service. */
function fakeSessionTitle({ get, rename } = {}) {
  const calls = []
  return {
    calls,
    get: get ?? (() => undefined),
    rename(session, title) {
      calls.push({ session, title })
      if (typeof rename === 'function') return rename(session, title, calls.length)
      return { title }
    },
  }
}

/** Fake `llm` service; `stream` yields one text delta + finish by default. */
function fakeLlm({ text = '海狸存水策略', fail = false } = {}) {
  const calls = []
  return {
    calls,
    listProviders: () => [{ id: 'fake-provider', name: 'Fake' }],
    listModels: async () => [{ provider: 'fake-provider', id: 'fake-model', name: 'Fake Model' }],
    stream(options) {
      calls.push(options)
      return (async function* stream() {
        if (fail) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad key' } } }
          return
        }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

/**
 * Build a `ChildTitler` over a fake runtime. `services` are exposed through
 * `ctx.get(...)` exactly like the plugin does on the real host.
 */
function makeTitler(t, { homeDir, settings = {}, services = {}, resolver } = {}) {
  const ctx = { get: (name) => services[name] }
  const runtime = {
    ctx,
    homeDir,
    settings: { get: () => ({ ...DEFAULT_SETTINGS, ...settings }) },
    workspaceResolver: resolver ?? {
      resolve: async (root) => ({ key: 'workspace-key-1', root }),
    },
  }
  const titler = new ChildTitler(runtime, { homeDir, now: () => FIXED_MS })
  t.after(() => titler.dispose())
  return titler
}

async function readPendingFile(home) {
  return JSON.parse(await readFile(path.join(home, 'session-map', 'pending-titles.json'), 'utf8'))
}

test('formatLocalTime: local second-precision stamp', () => {
  assert.equal(formatLocalTime(FIXED_DATE), FIXED_STAMP)
  assert.equal(formatLocalTime(new Date(2026, 0, 2, 3, 4, 59)), '2026-01-02 03:04:59')
  assert.match(formatLocalTime('not-a-date'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u)
})

test('buildChildTitle: default template, readable parent, ≤78 bytes', () => {
  const title = buildChildTitle({ parentTitle: '海狸浮生记的食物与水消耗调查', now: FIXED_DATE })
  assert.equal(title, `海狸浮生记的食物与水消耗调查的子会话 ${FIXED_STAMP}`)
  assert.ok(utf8ByteLength(title) <= CHILD_TITLE_MAX_BYTES)
  assert.equal(resolveChildTitleTemplate(undefined), DEFAULT_CHILD_TITLE_TEMPLATE)
})

test('buildChildTitle: over-long Chinese / English / emoji parents truncate on code points', () => {
  const chinese = buildChildTitle({ parentTitle: '海'.repeat(100), now: FIXED_DATE })
  assert.ok(utf8ByteLength(chinese) <= CHILD_TITLE_MAX_BYTES)
  assert.match(chinese, /^海+的子会话 2026-10-26 22:31:12$/u)
  assert.equal(chinese.endsWith(`的子会话 ${FIXED_STAMP}`), true)

  const english = buildChildTitle({ parentTitle: 'a'.repeat(200), now: FIXED_DATE })
  assert.equal(utf8ByteLength(english), CHILD_TITLE_MAX_BYTES)
  assert.equal(english, `${'a'.repeat(CHILD_TITLE_MAX_BYTES - utf8ByteLength(`的子会话 ${FIXED_STAMP}`))}的子会话 ${FIXED_STAMP}`)

  const emoji = buildChildTitle({ parentTitle: '😀'.repeat(40), now: FIXED_DATE })
  assert.ok(utf8ByteLength(emoji) <= CHILD_TITLE_MAX_BYTES)
  assert.equal(emoji.includes('\uFFFD'), false) // no split surrogate/UTF-8 sequence
  assert.equal(emoji.endsWith(`的子会话 ${FIXED_STAMP}`), true)
})

test('buildChildTitle: empty parent omits {parent} (and the default connector)', () => {
  assert.equal(buildChildTitle({ parentTitle: '', now: FIXED_DATE }), `子会话 ${FIXED_STAMP}`)
  assert.equal(buildChildTitle({ parentTitle: '   ', now: FIXED_DATE }), `子会话 ${FIXED_STAMP}`)
  assert.equal(
    buildChildTitle({ parentTitle: '', template: '{parent} - {time}', now: FIXED_DATE }),
    `- ${FIXED_STAMP}`,
  )
})

test('buildChildTitle: custom valid template reorders the placeholders', () => {
  const title = buildChildTitle({ parentTitle: '主会话', template: '{time} · {parent}', now: FIXED_DATE })
  assert.equal(title, `2026-10-26 22:31:12 · 主会话`)
})

test('makeUniqueChildTitle: same-second duplicates get #2/#3 suffixes within 78 bytes', () => {
  const base = buildChildTitle({ parentTitle: '主会话', now: FIXED_DATE })
  const used = new Set([base])
  const second = makeUniqueChildTitle({ parentTitle: '主会话', now: FIXED_DATE, existingTitles: used })
  assert.equal(second, `${base} #2`)
  assert.match(second, /2026-10-26 22:31:12 #2$/u)
  used.add(second)
  const third = makeUniqueChildTitle({ parentTitle: '主会话', now: FIXED_DATE, existingTitles: used })
  assert.equal(third, `${base} #3`)

  // A long parent keeps the timestamp + suffix inside the byte budget.
  const longParent = '海'.repeat(100)
  const longBase = buildChildTitle({ parentTitle: longParent, now: FIXED_DATE })
  const deduped = makeUniqueChildTitle({
    parentTitle: longParent,
    now: FIXED_DATE,
    existingTitles: new Set([longBase]),
  })
  assert.ok(utf8ByteLength(deduped) <= CHILD_TITLE_MAX_BYTES)
  assert.match(deduped, /2026-10-26 22:31:12 #2$/u)

  // No collision: the plain base title is returned.
  assert.equal(makeUniqueChildTitle({ parentTitle: '主会话', now: FIXED_DATE, existingTitles: new Set() }), base)
})

test('registerChild: same-second siblings get unique default titles', async (t) => {
  const home = await tempHome(t)
  const titler = makeTitler(t, { homeDir: home })
  const register = (childId) => titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId,
    parentId: 'parent-1',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  const first = await register('child-1')
  const second = await register('child-2')
  const third = await register('child-3')
  assert.equal(first.defaultTitle, `主会话的子会话 ${FIXED_STAMP}`)
  assert.equal(second.defaultTitle, `${first.defaultTitle} #2`)
  assert.equal(third.defaultTitle, `${first.defaultTitle} #3`)
  for (const result of [first, second, third]) {
    assert.ok(utf8ByteLength(result.defaultTitle) <= CHILD_TITLE_MAX_BYTES)
  }
  // Re-registering the same child is idempotent (keeps its title; no new suffix).
  assert.equal((await register('child-2')).defaultTitle, second.defaultTitle)
})

test('registerChild: concurrent same-second forks still get unique titles', async (t) => {
  const home = await tempHome(t)
  const titler = makeTitler(t, { homeDir: home })
  const register = (childId) => titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId,
    parentId: 'parent-1',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  const results = await Promise.all([register('child-a'), register('child-b'), register('child-c')])
  const titles = results.map((result) => result.defaultTitle)
  assert.equal(new Set(titles).size, 3)
  for (const title of titles) assert.ok(utf8ByteLength(title) <= CHILD_TITLE_MAX_BYTES)
  assert.equal(titles.some((title) => title.endsWith(' #2')), true)
})

test('registerChild: appends a suffix when a same-workspace title already exists (knownTitles, no log replay)', async (t) => {
  const home = await tempHome(t)
  const base = `主会话的子会话 ${FIXED_STAMP}`
  let replayCalls = 0
  // The persisted-log scan is gone (docs/child-title-design.md §2 "修订 B"): a call
  // to readTitleSnapshots would cost 4.4–4.7 s on a 100-session workspace.
  const sessionQuery = {
    listSessions: async () => [{ header: { id: 'session-existing', cwd: 'D:\\ws' } }],
    readTitleSnapshots: async () => {
      replayCalls += 1
      return []
    },
  }
  const titler = makeTitler(t, { homeDir: home, services: { sessionQuery } })
  const result = await titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId: 'child-1',
    parentId: 'parent-1',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
    knownTitles: ['与本次无关的标题', base, base, 42, '   '],
  })
  assert.equal(result.defaultTitle, `${base} #2`)
  assert.equal(replayCalls, 0, 'the Host must not replay persisted session logs for title de-duplication')
})

test('normalizeKnownTitles: trims, de-duplicates, drops malformed and over-long entries', () => {
  assert.deepEqual(normalizeKnownTitles([' A ', 'A', '', '   ', 42, null, 'B']), ['A', 'B'])
  assert.deepEqual(normalizeKnownTitles('not-an-array'), [])
  assert.deepEqual(normalizeKnownTitles(undefined), [])
  const long = 'x'.repeat(MAX_KNOWN_TITLE_CHARS + 1)
  assert.deepEqual(normalizeKnownTitles([long, 'ok']), ['ok'])
  const many = Array.from({ length: MAX_KNOWN_TITLES + 10 }, (_, index) => `t${index}`)
  assert.equal(normalizeKnownTitles(many).length, MAX_KNOWN_TITLES)
})

test('isValidChildTitleTemplate: rejects malformed templates; invalid falls back', () => {
  assert.equal(isValidChildTitleTemplate(DEFAULT_CHILD_TITLE_TEMPLATE), true)
  assert.equal(isValidChildTitleTemplate('{parent} 的记录 {time}'), true)
  assert.equal(isValidChildTitleTemplate('{time}'), true)

  for (const invalid of ['', '   ', '{parent}', '{parent} 无时间', '{bogus} {time}', '{parent}{parent} {time}', 'a\n{time}', 'x'.repeat(301), undefined, 42]) {
    assert.equal(isValidChildTitleTemplate(invalid), false, `expected invalid: ${String(invalid)}`)
    assert.equal(resolveChildTitleTemplate(invalid), DEFAULT_CHILD_TITLE_TEMPLATE)
  }
})

test('truncateUtf8: byte budget without splitting code points', () => {
  assert.equal(truncateUtf8('abc', 10), 'abc')
  assert.equal(truncateUtf8('海狸', 4), '海') // 3-byte char, 4-byte budget keeps one
  assert.equal(truncateUtf8('😀😀', 4), '😀')
  assert.equal(truncateUtf8('abc', 0), '')
  assert.equal(truncateUtf8('abc', -1), '')
  assert.ok(utf8ByteLength(truncateUtf8('汉字'.repeat(50), 40)) <= 40)
})

test('normalizeGeneratedTitle: one clean line, quotes/punctuation/controls removed', () => {
  assert.equal(normalizeGeneratedTitle('  “海狸存水策略”。\n多余第二行'), '海狸存水策略')
  assert.equal(normalizeGeneratedTitle('# 标题：海狸存水策略'), '海狸存水策略')
  assert.equal(normalizeGeneratedTitle('`海狸存水策略`'), '海狸存水策略')
  assert.equal(normalizeGeneratedTitle('海狸\u0000存水\u202E策略'), '海狸存水策略')
  assert.equal(normalizeGeneratedTitle('   \n\t '), '')
  assert.equal(normalizeGeneratedTitle(''), '')
  const long = normalizeGeneratedTitle('海'.repeat(100))
  assert.ok(utf8ByteLength(long) <= AUTO_TITLE_MAX_BYTES)
  assert.equal(long.length, 26) // 26 × 3 = 78 bytes; 27 would be 81
})

test('fallbackTitleFromMessage: first 5 words, then 40-byte CJK truncation', () => {
  assert.equal(fallbackTitleFromMessage('帮 我 分析 一下 海狸 的 存水 策略'), '帮 我 分析 一下 海狸')
  const cjk = fallbackTitleFromMessage('海'.repeat(100))
  assert.ok(utf8ByteLength(cjk) <= 40)
  assert.equal(cjk.length, 13) // 13 × 3 = 39 bytes
  assert.equal(fallbackTitleFromMessage('   '), '')
})

test('extractUserMessageText: text blocks + readable @labels, capped at 4000 chars', () => {
  const text = extractUserMessageText({
    content: [
      { type: 'text', text: '帮我看看' },
      { type: 'image', attachment: { name: 'ignored.png' } },
      { type: 'file', attachment: { name: 'notes.md' } },
    ],
  })
  assert.equal(text, '帮我看看\n@notes.md')
  assert.equal(extractUserMessageText({ content: [{ type: 'text', text: 'x'.repeat(10_000) }] }).length, 4000)
  assert.equal(extractUserMessageText({}), '')
})

test('PendingTitleStore: atomic file with schemaVersion/bak, reload, idempotent overwrite', async (t) => {
  const home = await tempHome(t)
  const store = new PendingTitleStore({ homeDir: home, now: () => FIXED_MS })
  await store.load()
  const record = {
    childId: 'child-1',
    parentId: 'parent-1',
    parentTitle: '主会话',
    defaultTitle: `主会话的子会话 ${FIXED_STAMP}`,
    workspaceKey: 'workspace-key-1',
    createdAt: FIXED_MS,
    consumed: false,
    seedSeq: 12,
  }
  store.set(record)
  await store.flush()
  let raw = await readPendingFile(home)
  assert.equal(raw.schemaVersion, PENDING_TITLES_SCHEMA_VERSION)
  assert.equal(raw.items['child-1'].defaultTitle, record.defaultTitle)
  assert.equal(raw.items['child-1'].seedSeq, 12)

  // Repeated registration overwrites in place (one entry per child).
  store.set({ ...record, defaultTitle: '新标题' })
  await store.flush()
  assert.equal(store.list().length, 1)
  assert.equal(store.get('child-1').defaultTitle, '新标题')
  // The previous generation is kept as the `.bak` file.
  const backup = JSON.parse(await readFile(path.join(home, 'session-map', 'pending-titles.bak.json'), 'utf8'))
  assert.equal(backup.items['child-1'].defaultTitle, record.defaultTitle)

  // A fresh process re-reads the same record.
  const reloaded = new PendingTitleStore({ homeDir: home, now: () => FIXED_MS })
  await reloaded.load()
  assert.equal(reloaded.list().length, 1)
  assert.equal(reloaded.get('child-1').defaultTitle, '新标题')
})

test('PendingTitleStore: corrupt primary recovers from .bak', async (t) => {
  const home = await tempHome(t)
  const store = new PendingTitleStore({ homeDir: home, now: () => FIXED_MS })
  await store.load()
  store.set({
    childId: 'child-1',
    parentId: 'parent-1',
    parentTitle: '',
    defaultTitle: 'a',
    workspaceKey: 'wk',
    createdAt: FIXED_MS,
    consumed: false,
  })
  await store.flush() // primary = generation 1
  store.set({
    childId: 'child-2',
    parentId: 'parent-1',
    parentTitle: '',
    defaultTitle: 'b',
    workspaceKey: 'wk',
    createdAt: FIXED_MS,
    consumed: false,
  })
  await store.flush() // .bak = generation 1, primary = generation 2
  await writeFile(path.join(home, 'session-map', 'pending-titles.json'), '{not json', 'utf8')

  const recovered = new PendingTitleStore({ homeDir: home, now: () => FIXED_MS })
  await recovered.load()
  assert.deepEqual(recovered.list().map((item) => item.childId), ['child-1'])
})

test('PendingTitleStore: a consumed record without readyTitle is re-armed on load', async (t) => {
  const home = await tempHome(t)
  const dir = path.join(home, 'session-map')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'pending-titles.json'), `${JSON.stringify({
    schemaVersion: 1,
    items: {
      claimed: {
        childId: 'claimed',
        parentId: 'parent-1',
        parentTitle: '主会话',
        defaultTitle: `主会话的子会话 ${FIXED_STAMP}`,
        workspaceKey: 'wk',
        createdAt: FIXED_MS,
        consumed: true,
      },
      delivered: {
        childId: 'delivered',
        parentId: 'parent-1',
        parentTitle: '主会话',
        defaultTitle: `主会话的子会话 ${FIXED_STAMP}`,
        workspaceKey: 'wk',
        createdAt: FIXED_MS,
        consumed: true,
        readyTitle: '海狸存水策略',
      },
    },
  }, null, 2)}\n`, 'utf8')

  const store = new PendingTitleStore({ homeDir: home, now: () => FIXED_MS })
  await store.load()
  assert.equal(store.get('claimed').consumed, false)
  assert.equal(store.get('delivered').consumed, true)
  assert.equal(store.get('delivered').readyTitle, '海狸存水策略')
})

test('PendingTitleStore: 7-day TTL sweep drops expired records', async (t) => {
  const home = await tempHome(t)
  const old = FIXED_MS - PENDING_TITLES_TTL_MS - 1000
  const store = new PendingTitleStore({ homeDir: home, now: () => old })
  await store.load()
  store.set({
    childId: 'child-old',
    parentId: 'parent-1',
    parentTitle: '',
    defaultTitle: 'old',
    workspaceKey: 'wk',
    createdAt: old,
    consumed: false,
  })
  await store.flush()

  const later = new PendingTitleStore({ homeDir: home, now: () => FIXED_MS })
  await later.load()
  assert.deepEqual(later.list(), [])
  assert.equal(later.get('child-old'), undefined)
})

test('registerChild: default title, persisted pending record and seed watermark', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12, inheritedEventCount: 7 })
  const titler = makeTitler(t, {
    homeDir: home,
    services: { sessions: { get: (id) => (id === live.id ? live : undefined) } },
  })
  const result = await titler.registerChild({
    workspaceRoot: 'D:\\fixture\\ws',
    childId: live.id,
    parentId: 'parent-1',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  assert.equal(result.template, DEFAULT_CHILD_TITLE_TEMPLATE)
  assert.equal(result.defaultTitle, `主会话的子会话 ${FIXED_STAMP}`)
  assert.ok(utf8ByteLength(result.defaultTitle) <= CHILD_TITLE_MAX_BYTES)

  const items = await titler.pendingItems()
  assert.equal(items.length, 1)
  assert.equal(items[0].childId, 'child-1')
  assert.equal(items[0].parentId, 'parent-1')
  assert.equal(items[0].defaultTitle, result.defaultTitle)
  assert.equal(items[0].createdAt, FIXED_MS)
  assert.equal(items[0].readyTitle, undefined)

  const stored = await readPendingFile(home)
  assert.equal(stored.items['child-1'].seedSeq, 12)
  assert.equal(stored.items['child-1'].workspaceKey, 'workspace-key-1')

  // Idempotent re-registration: still one record, same default title.
  const again = await titler.registerChild({
    workspaceRoot: 'D:\\fixture\\ws',
    childId: live.id,
    parentId: 'parent-1',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  assert.equal(again.defaultTitle, result.defaultTitle)
  assert.equal((await titler.pendingItems()).length, 1)
})

test('registerChild: invalid workspace / children ids are business errors', async (t) => {
  const home = await tempHome(t)
  const denied = makeTitler(t, {
    homeDir: home,
    resolver: {
      resolve: async () => {
        throw new AppError('E_WORKSPACE', 'workspace is not registered on this host')
      },
    },
  })
  await assert.rejects(
    denied.registerChild({ workspaceRoot: 'D:\\nope', childId: 'c', parentId: 'p', parentTitle: 'x' }),
    (error) => error instanceof AppError && error.code === 'E_WORKSPACE',
  )

  const titler = makeTitler(t, { homeDir: home })
  await assert.rejects(
    titler.registerChild({ workspaceRoot: 'D:\\ws', childId: '', parentId: 'p' }),
    (error) => error instanceof AppError && error.code === 'E_INVALID',
  )
})

test('registerChild: an invalid configured template falls back to the default', async (t) => {
  const home = await tempHome(t)
  const titler = makeTitler(t, { homeDir: home, settings: { childTitleTemplate: '{bogus} {time}' } })
  const result = await titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId: 'child-1',
    parentId: 'parent-1',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  assert.equal(result.template, DEFAULT_CHILD_TITLE_TEMPLATE)
  assert.equal(result.defaultTitle, `主会话的子会话 ${FIXED_STAMP}`)
})

test('maybeApplyFirstMessage: first direct human message renames via sessionTitle', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12, inheritedEventCount: 3 })
  let currentTitle
  const sessionTitle = fakeSessionTitle({
    get: () => (currentTitle === undefined ? undefined : { title: currentTitle }),
    rename: (_session, title) => {
      currentTitle = title
      return { title }
    },
  })
  const llm = fakeLlm({ text: '“海狸存水策略”' })
  const titler = makeTitler(t, {
    homeDir: home,
    services: { sessions: { get: (id) => (id === live.id ? live : undefined) }, sessionTitle, llm },
  })
  const registered = await titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId: live.id,
    parentId: 'parent-1',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  currentTitle = registered.defaultTitle

  const applied = await titler.maybeApplyFirstMessage(live, userEvent(12, '帮我分析海狸的存水策略'))
  assert.equal(applied, true)
  assert.equal(llm.calls.length, 1)
  assert.match(llm.calls[0].messages[0].content[0].text, /帮我分析海狸的存水策略/u)
  assert.equal(sessionTitle.calls.length, 1)
  assert.equal(sessionTitle.calls[0].session, live)
  assert.equal(sessionTitle.calls[0].title, '海狸存水策略')
  assert.deepEqual(await titler.pendingItems(), [])
})

test('maybeApplyFirstMessage: non-human sources (approval / session-reference) never trigger', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12 })
  const sessionTitle = fakeSessionTitle({ get: () => ({ title: 主会话的子会话  }) })
  const llm = fakeLlm()
  const titler = makeTitler(t, {
    homeDir: home,
    services: { sessions: { get: () => live }, sessionTitle, llm },
  })
  await titler.registerChild({ workspaceRoot: 'D:\\ws', childId: live.id, parentId: 'p', parentTitle: '主会话', forkedAt: FIXED_MS })

  assert.equal(await titler.maybeApplyFirstMessage(live, userEvent(12, '批准这个命令', { source: { kind: 'approval' } })), false)
  assert.equal(
    await titler.maybeApplyFirstMessage(live, userEvent(13, '参考会话内容', { source: { kind: 'session-reference', references: [] } })),
    false,
  )
  assert.equal(llm.calls.length, 0)
  assert.equal(sessionTitle.calls.length, 0)
  assert.equal((await titler.pendingItems()).length, 1)
})

test('maybeApplyFirstMessage: inherited parent seed user/messages stay below the seed watermark', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12, inheritedEventCount: 6 })
  let currentTitle
  const sessionTitle = fakeSessionTitle({ get: () => (currentTitle === undefined ? undefined : { title: currentTitle }) })
  const llm = fakeLlm()
  const titler = makeTitler(t, {
    homeDir: home,
    services: { sessions: { get: () => live }, sessionTitle, llm },
  })
  const registered = await titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId: live.id,
    parentId: 'parent-1',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  currentTitle = registered.defaultTitle

  // A seed event copied from the parent (seq below the registration watermark).
  assert.equal(await titler.maybeApplyFirstMessage(live, userEvent(2, '父会话里的第一句话')), false)
  assert.equal(llm.calls.length, 0)
  assert.equal(sessionTitle.calls.length, 0)
  assert.equal((await titler.pendingItems()).length, 1)

  // The child's own first message (seq >= watermark) does trigger.
  live.seq = 13
  assert.equal(await titler.maybeApplyFirstMessage(live, userEvent(12, '子会话里的第一句话')), true)
  assert.equal(llm.calls.length, 1)
  assert.equal(sessionTitle.calls.length, 1)
})

test('maybeApplyFirstMessage: a manual rename before the first message is respected', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12 })
  const sessionTitle = fakeSessionTitle({ get: () => ({ title: '手动标题XYZ' }) })
  const llm = fakeLlm()
  const titler = makeTitler(t, {
    homeDir: home,
    services: { sessions: { get: () => live }, sessionTitle, llm },
  })
  await titler.registerChild({ workspaceRoot: 'D:\\ws', childId: live.id, parentId: 'p', parentTitle: '主会话', forkedAt: FIXED_MS })

  assert.equal(await titler.maybeApplyFirstMessage(live, userEvent(12, '帮我分析海狸存水')), false)
  assert.equal(llm.calls.length, 0)
  assert.equal(sessionTitle.calls.length, 0)
  assert.deepEqual(await titler.pendingItems(), [])
})

test('maybeApplyFirstMessage: model failure falls back to the message text', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12 })
  let currentTitle
  const sessionTitle = fakeSessionTitle({ get: () => (currentTitle === undefined ? undefined : { title: currentTitle }) })
  const llm = fakeLlm({ fail: true })
  const titler = makeTitler(t, {
    homeDir: home,
    services: { sessions: { get: () => live }, sessionTitle, llm },
  })
  const registered = await titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId: live.id,
    parentId: 'p',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  currentTitle = registered.defaultTitle
  const text = '帮 我 分析 一下 海狸 的 存水 策略'

  assert.equal(await titler.maybeApplyFirstMessage(live, userEvent(12, text)), true)
  // One retry: two attempts in total, then the deterministic fallback.
  assert.equal(llm.calls.length, 2)
  assert.equal(sessionTitle.calls.length, 1)
  assert.equal(sessionTitle.calls[0].title, fallbackTitleFromMessage(text))
  assert.equal(sessionTitle.calls[0].title, '帮 我 分析 一下 海狸')
})

test('maybeApplyFirstMessage: missing llm service also degrades to the text fallback', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12 })
  let currentTitle
  const sessionTitle = fakeSessionTitle({ get: () => (currentTitle === undefined ? undefined : { title: currentTitle }) })
  const titler = makeTitler(t, {
    homeDir: home,
    services: { sessions: { get: () => live }, sessionTitle },
  })
  const registered = await titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId: live.id,
    parentId: 'p',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  currentTitle = registered.defaultTitle
  assert.equal(await titler.maybeApplyFirstMessage(live, userEvent(12, '海狸怎么存水')), true)
  assert.equal(sessionTitle.calls[0].title, '海狸怎么存水')
})

test('maybeApplyFirstMessage: rename failure parks the title in readyTitle for map.delta', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12 })
  let currentTitle
  const sessionTitle = fakeSessionTitle({
    get: () => (currentTitle === undefined ? undefined : { title: currentTitle }),
    rename: () => {
      throw new Error('session "child-1" is not live in this store')
    },
  })
  const llm = fakeLlm({ text: '海狸存水策略' })
  const titler = makeTitler(t, {
    homeDir: home,
    services: { sessions: { get: () => live }, sessionTitle, llm },
  })
  const registered = await titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId: live.id,
    parentId: 'p',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  currentTitle = registered.defaultTitle

  assert.equal(await titler.maybeApplyFirstMessage(live, userEvent(12, '帮我分析海狸存水')), true)
  const items = await titler.pendingItems()
  assert.equal(items.length, 1)
  assert.equal(items[0].readyTitle, '海狸存水策略')

  assert.deepEqual(await titler.takeReadyTitles('workspace-key-1'), [{ sessionId: 'child-1', title: '海狸存水策略' }])
  assert.deepEqual(await titler.takeReadyTitles('workspace-key-1'), [])
  assert.deepEqual(await titler.pendingItems(), [])
})

test('maybeApplyFirstMessage: missing sessionTitle service parks the title too', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12 })
  const llm = fakeLlm({ text: '海狸存水策略' })
  const titler = makeTitler(t, { homeDir: home, services: { sessions: { get: () => live }, llm } })
  await titler.registerChild({ workspaceRoot: 'D:\\ws', childId: live.id, parentId: 'p', parentTitle: '主会话', forkedAt: FIXED_MS })
  // Without a title service the manual-rename check cannot run, so the message
  // is treated as the child's first one and the result is handed to the client.
  assert.equal(await titler.maybeApplyFirstMessage(live, userEvent(12, '帮我分析海狸存水')), true)
  assert.equal((await titler.pendingItems())[0].readyTitle, '海狸存水策略')
})

test('maybeApplyFirstMessage: duplicate/replayed events generate exactly one title', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12 })
  let currentTitle
  const sessionTitle = fakeSessionTitle({
    get: () => (currentTitle === undefined ? undefined : { title: currentTitle }),
    rename: (_session, title) => {
      currentTitle = title
      return { title }
    },
  })
  const llm = fakeLlm({ text: '海狸存水策略' })
  const titler = makeTitler(t, {
    homeDir: home,
    services: { sessions: { get: () => live }, sessionTitle, llm },
  })
  const registered = await titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId: live.id,
    parentId: 'p',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  currentTitle = registered.defaultTitle

  const event = userEvent(12, '帮我分析海狸存水')
  const results = await Promise.all([
    titler.maybeApplyFirstMessage(live, event),
    titler.maybeApplyFirstMessage(live, event),
  ])
  assert.equal(results.filter(Boolean).length, 1)
  assert.equal(llm.calls.length, 1)
  assert.equal(sessionTitle.calls.length, 1)
  // A later replay finds no pending record at all.
  assert.equal(await titler.maybeApplyFirstMessage(live, event), false)
  assert.equal(llm.calls.length, 1)
})

test('maybeApplyFirstMessage: autoTitleFromFirstMessage=false keeps the default title', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12 })
  let currentTitle
  const sessionTitle = fakeSessionTitle({ get: () => (currentTitle === undefined ? undefined : { title: currentTitle }) })
  const llm = fakeLlm()
  const titler = makeTitler(t, {
    homeDir: home,
    settings: { autoTitleFromFirstMessage: false },
    services: { sessions: { get: () => live }, sessionTitle, llm },
  })
  const registered = await titler.registerChild({
    workspaceRoot: 'D:\\ws',
    childId: live.id,
    parentId: 'p',
    parentTitle: '主会话',
    forkedAt: FIXED_MS,
  })
  currentTitle = registered.defaultTitle
  assert.equal(await titler.maybeApplyFirstMessage(live, userEvent(12, '帮我分析海狸存水')), false)
  assert.equal(llm.calls.length, 0)
  assert.equal(sessionTitle.calls.length, 0)
  assert.deepEqual(await titler.pendingItems(), [])
})

test('pendingItems: workspace filter only returns that workspace records', async (t) => {
  const home = await tempHome(t)
  const resolver = {
    resolve: async (root) => ({ key: root.includes('ws-b') ? 'workspace-key-b' : 'workspace-key-a', root }),
  }
  const titler = makeTitler(t, { homeDir: home, resolver })
  await titler.registerChild({ workspaceRoot: 'D:\\ws-a', childId: 'child-a', parentId: 'p', parentTitle: 'A', forkedAt: FIXED_MS })
  await titler.registerChild({ workspaceRoot: 'D:\\ws-b', childId: 'child-b', parentId: 'p', parentTitle: 'B', forkedAt: FIXED_MS })
  assert.deepEqual((await titler.pendingItems({ workspaceKey: 'workspace-key-a' })).map((item) => item.childId), ['child-a'])
  assert.equal((await titler.pendingItems()).length, 2)
  assert.equal((await titler.pendingItems({ workspaceKey: 'workspace-key-missing' })).length, 0)
})

test('dispose: no titles are applied after plugin unload', async (t) => {
  const home = await tempHome(t)
  const live = liveSession('child-1', { seq: 12 })
  const sessionTitle = fakeSessionTitle({ get: () => ({ title: 主会话的子会话  }) })
  const llm = fakeLlm()
  const titler = makeTitler(t, {
    homeDir: home,
    services: { sessions: { get: () => live }, sessionTitle, llm },
  })
  await titler.registerChild({ workspaceRoot: 'D:\\ws', childId: live.id, parentId: 'p', parentTitle: '主会话', forkedAt: FIXED_MS })
  titler.dispose()
  assert.equal(await titler.maybeApplyFirstMessage(live, userEvent(12, '帮我分析海狸存水')), false)
  assert.equal(llm.calls.length, 0)
  assert.equal(sessionTitle.calls.length, 0)
})
