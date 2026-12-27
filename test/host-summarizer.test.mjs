/**
 * Host unit tests · summarizer (source building, chunking, model resolution,
 * streamed generation, draft/busy/cancel behaviour).
 */

import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  CHUNK_CHAR_BUDGET,
  DraftStore,
  KnowledgeSummarizer,
  MAX_CHUNKS,
  MAX_SUMMARY_EVENTS,
  SOURCE_CHAR_BUDGET,
  buildSessionSource,
  countTurns,
  resolveModel,
  splitSource,
} from '../lib/summarizer.js'
import { AppError } from '../lib/errors.js'
import { KnowledgeStore } from '../lib/knowledge.js'
import { SidecarStore } from '../lib/sidecar.js'
import { comparisonKey } from '../lib/paths.js'

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsm-summarizer-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function chunk(text, type = 'text-delta') {
  return type === 'text-delta' ? { type, index: 0, text } : { type: 'finish', reason: { kind: 'stop' } }
}

/** Fake `llm` service; `stream` yields configurable text deltas. */
function fakeLlm({ provider = 'fake-provider', model = 'fake-model', text = '# 草稿标题\n\n## 摘要\n内容', calls = [] , gate } = {}) {
  return {
    calls,
    listProviders: () => [{ id: provider, name: 'Fake' }],
    listModels: async () => [{ provider, id: model, name: 'Fake Model' }],
    stream(options) {
      calls.push(options)
      return (async function* stream() {
        if (gate !== undefined) await gate.promise
        const parts = Array.isArray(text) ? text : [text]
        for (const part of parts) {
          if (options.signal?.aborted) return
          yield chunk(part)
        }
        yield chunk('', 'finish')
      })()
    },
  }
}

function fakeCtx({ llm, agentDefaultModel, sessionQuery } = {}) {
  const services = { llm, agentDefaultModel, sessionQuery }
  return { get: (name) => services[name] }
}

async function fakeWorkspace(t) {
  const home = await tempDir(t)
  const root = path.join(home, 'ws')
  await import('node:fs/promises').then((fs) => fs.mkdir(root, { recursive: true }))
  const sidecar = new SidecarStore(home)
  const info = { key: 'k'.repeat(16), root, canonicalRoot: comparisonKey(root), title: 'ws' }
  return { home, info, state: await sidecar.open(info), sidecar, kstore: new KnowledgeStore({ root }) }
}

test('buildSessionSource: only human/model visible text, turn ordered', () => {
  const events = [
    {
      type: 'user/message',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一个问题' }] },
    },
    {
      type: 'assistant/message',
      data: {
        message: {
          id: 'a1',
          role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'reasoning', text: '思考' }, { type: 'text', text: '第一个回答' }],
        },
      },
    },
    {
      type: 'user/message',
      data: {
        id: 'u2',
        role: 'user',
        source: { kind: 'session-reference', references: [{ sessionId: 's2' }] },
        content: [{ type: 'text', text: '注入的上下文不应出现' }],
      },
    },
    {
      type: 'assistant/message',
      data: { message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '第二个回答' }] } },
    },
  ]
  const text = buildSessionSource(events)
  assert.match(text, /【第 1 轮 · 用户】\n第一个问题/u)
  assert.match(text, /【第 1 轮 · 助手】\n第一个回答/u)
  assert.match(text, /【第 1 轮 · 助手】\n第二个回答/u)
  assert.doesNotMatch(text, /注入的上下文/u)
  assert.doesNotMatch(text, /思考/u)
  assert.equal(countTurns(text), 1) // only the direct user prompt counted
})

test('splitSource: small source is a single chunk', () => {
  const split = splitSource('短材料')
  assert.deepEqual(split.chunks, ['短材料'])
  assert.equal(split.truncated, false)
  assert.equal(split.totalChunks, 1)
  assert.deepEqual(splitSource('').chunks, [])
  assert.equal(splitSource('x'.repeat(SOURCE_CHAR_BUDGET)).chunks.length, 1)
})

test('splitSource: over-budget source chunks by paragraph under the per-chunk cap', () => {
  const paragraph = 'x'.repeat(10_000)
  const source = Array.from({ length: 20 }, () => paragraph).join('\n\n')
  assert.equal(source.length > SOURCE_CHAR_BUDGET, true)
  const split = splitSource(source)
  assert.equal(split.chunks.length <= MAX_CHUNKS, true)
  assert.equal(split.truncated, false)
  // 20 paragraphs of 10k chars pack 4 per 50k chunk (separators included).
  assert.equal(split.totalChunks, 5)
  for (const piece of split.chunks) assert.equal(piece.length <= CHUNK_CHAR_BUDGET, true)
})

test('splitSource: keeps head and tail when more than maxChunks', () => {
  const paragraph = 'y'.repeat(30_000)
  // 10 paragraphs of ~30k chars → 10 chunks of one paragraph each.
  const source = Array.from({ length: 10 }, () => paragraph).join('\n\n')
  const split = splitSource(source, { maxSourceChars: 1000, chunkChars: 30_000, maxChunks: 4 })
  assert.equal(split.totalChunks, 10)
  assert.equal(split.chunks.length, 4)
  assert.equal(split.truncated, true)
  // Head is the first paragraphs, tail the last ones.
  assert.equal(split.chunks[0].startsWith('y'), true)
  assert.equal(split.chunks[3].startsWith('y'), true)
})

test('resolveModel: config → agentDefaultModel → llm catalog → unavailable', async () => {
  assert.deepEqual(await resolveModel(fakeCtx({}), { provider: 'p', model: 'm' }), { provider: 'p', model: 'm' })

  const viaDefault = fakeCtx({ agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } })
  assert.deepEqual(await resolveModel(viaDefault), { provider: 'deepseek-official', model: 'deepseek-flash' })

  const llm = fakeLlm({ provider: 'fallback-p', model: 'fallback-m' })
  assert.deepEqual(await resolveModel(fakeCtx({ llm })), { provider: 'fallback-p', model: 'fallback-m' })

  await assert.rejects(resolveModel(fakeCtx({})), (error) => error instanceof AppError && error.code === 'E_LLM_UNAVAILABLE')
  // A throwing default-model service falls through to the catalog.
  const brokenDefault = { currentSelection() { throw new Error('boom') } }
  assert.deepEqual(await resolveModel(fakeCtx({ agentDefaultModel: brokenDefault, llm })), { provider: 'fallback-p', model: 'fallback-m' })
})

test('generate: session source → Chinese Markdown draft, usage, no file written', async (t) => {
  const workspace = await fakeWorkspace(t)
  const llm = fakeLlm({ text: ['# 海狸生存知识\n\n## 摘要\n', '需要 30 天食物与水。\n\n## 要点\n- 存水\n\n## 来源与限制\n- 来自会话'] })
  const summarizer = new KnowledgeSummarizer(
    { ctx: fakeCtx({ llm }) },
    {},
  )
  const result = await summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: 'missing', draftId: 'd1' })
    .catch((error) => error)
  assert.ok(result instanceof AppError)
  assert.equal(result.code, 'E_SOURCE')

  // Seed a knowledge document and summarize it.
  const doc = await workspace.kstore.create({ title: '源文档', markdown: '# 源文档\n\n材料内容' })
  const before = (await readdir(workspace.kstore.dir)).sort()
  const generated = await summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'd2', topic: '生存' })
  // An explicit title typed by the user wins over the model's own heading.
  assert.equal(generated.value.draft.title, '生存')
  assert.match(generated.value.draft.markdown, /^# 生存\n/u)
  assert.doesNotMatch(generated.value.draft.markdown, /^# 海狸生存知识$/mu)
  assert.equal(generated.value.usage.provider, 'fake-provider')
  assert.equal(generated.value.usage.model, 'fake-model')
  assert.equal(generated.value.usage.calls, 1)
  assert.equal(generated.value.usage.chars > 0, true)
  assert.equal(llm.calls.length, 1)
  // Prompt must be Chinese and carry the material.
  assert.match(llm.calls[0].messages[0].content[0].text, /材料内容/u)
  assert.match(llm.calls[0].messages[0].content[0].text, /文档标题（一级标题必须原样使用，不要改写）：生存/u)
  assert.match(llm.calls[0].system, /知识整理助手/u)
  // No forced small output cap, and thinking is kept at low effort by default so
  // reasoning cannot consume the whole budget (empty-response fix).
  assert.equal(llm.calls[0].maxTokens, undefined)
  assert.equal(llm.calls[0].reasoningEffort, 'low')
  // No file was written and the draft is retained for knowledge.save.
  const after = (await readdir(workspace.kstore.dir)).sort()
  assert.deepEqual(after, before)
  assert.equal(summarizer.drafts.get(workspace.info.key, 'd2').title, '生存')
  summarizer.dispose()
})

test('generate: multi-chunk path makes N+1 calls and aggregates', async (t) => {
  const workspace = await fakeWorkspace(t)
  const llm = fakeLlm({ text: '# 汇总\n\n## 摘要\n分段汇总' })
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm }) }, { maxSourceChars: 100, chunkChars: 60, maxChunks: 4 })
  const doc = await workspace.kstore.create({
    title: '长文档',
    markdown: Array.from({ length: 12 }, (_, index) => `段落 ${index} ${'内容'.repeat(20)}`).join('\n\n'),
  })
  const generated = await summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'multi' })
  assert.equal(generated.value.usage.calls > 1, true)
  assert.equal(llm.calls.length, generated.value.usage.calls)
  summarizer.dispose()
})

test('generate: E_BUSY for concurrent generation in one workspace', async (t) => {
  const workspace = await fakeWorkspace(t)
  let release
  const gate = { promise: new Promise((resolve) => { release = resolve }) }
  const llm = fakeLlm({ gate })
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm }) }, {})
  const doc = await workspace.kstore.create({ title: '源', markdown: '# 源' })
  const first = summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'a' })
  for (let attempt = 0; attempt < 100 && llm.calls.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(llm.calls.length, 1)
  await assert.rejects(
    summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'b' }),
    (error) => error instanceof AppError && error.code === 'E_BUSY',
  )
  release()
  const done = await first
  assert.match(done.value.draft.markdown, /草稿标题/u)
  // After completion another generation is allowed again.
  const again = summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'c' })
  release()
  await again
  summarizer.dispose()
})

test('generate: forked child summarises its inherited conversation context', async (t) => {
  const workspace = await fakeWorkspace(t)
  const llm = fakeLlm({ text: '# 子会话知识\n\n## 摘要\n继承上下文也可以总结' })
  const inheritedEvents = [
    { type: 'user/message', seq: 0, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '主会话里的问题' }] } },
    {
      type: 'assistant/message',
      seq: 1,
      data: { message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '主会话里的回答' }] } },
    },
  ]
  const sessionQuery = { readSession: async () => ({ inheritedEventCount: 2, events: inheritedEvents }), readTitleSnapshot: async () => ({ title: '派生子会话' }) }
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm, sessionQuery }) }, {})
  const generated = await summarizer.generate(workspace, { sourceKind: 'session', sourceId: 'child-1', draftId: 'child' })
  // The inherited parent log is context, not "no material".
  assert.equal(generated.value.draft.title, '子会话知识')
  assert.match(llm.calls[0].messages[0].content[0].text, /主会话里的问题/u)
  assert.match(llm.calls[0].messages[0].content[0].text, /主会话里的回答/u)
  summarizer.dispose()
})

test('generate: cancelled request rejects with E_CANCELLED', async (t) => {
  const workspace = await fakeWorkspace(t)
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm: fakeLlm() }) }, {})
  const doc = await workspace.kstore.create({ title: '源', markdown: '# 源' })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'x' }, { signal: controller.signal }),
    (error) => error instanceof AppError && error.code === 'E_CANCELLED',
  )
  summarizer.dispose()
})

test('generate: model error finish becomes E_LLM_UNAVAILABLE after retries', async (t) => {
  const workspace = await fakeWorkspace(t)
  let attempts = 0
  const llm = {
    listProviders: () => [{ id: 'p' }],
    listModels: async () => [{ provider: 'p', id: 'm', name: 'm' }],
    stream() {
      attempts += 1
      return (async function* stream() {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad key' } } }
      })()
    },
  }
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm }) }, {})
  const doc = await workspace.kstore.create({ title: '源', markdown: '# 源' })
  await assert.rejects(
    summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'err' }),
    (error) => error instanceof AppError && error.code === 'E_LLM_UNAVAILABLE' && /bad key/u.test(error.message),
  )
  assert.equal(attempts, 1)
  summarizer.dispose()
})

test('generate: a session from another workspace is rejected (E_SOURCE, review P2-20)', async (t) => {
  const workspace = await fakeWorkspace(t)
  const llm = fakeLlm()
  const sessionQuery = {
    readSession: async () => ({
      session: { id: 'foreign', cwd: 'D:\\somewhere\\else' },
      inheritedEventCount: 0,
      events: [{ type: 'user/message', data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '其他工作区内容' }] } }],
    }),
  }
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm, sessionQuery }) }, {})
  await assert.rejects(
    summarizer.generate(workspace, { sourceKind: 'session', sourceId: 'foreign', draftId: 'x' }),
    (error) => error instanceof AppError && error.code === 'E_SOURCE' && /不属于当前工作区/u.test(error.message),
  )
  assert.equal(llm.calls.length, 0)
  summarizer.dispose()
})

test('generate: huge event logs are bounded to the most recent events (review P2-20)', async (t) => {
  const workspace = await fakeWorkspace(t)
  const llm = fakeLlm({ text: '# 大日志\n\n## 摘要\n截断后总结' })
  const filler = Array.from({ length: MAX_SUMMARY_EVENTS + 10 }, (_, index) => ({ type: 'noop/event', seq: index }))
  const events = [
    ...filler,
    { type: 'user/message', data: { id: 'last', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '最后一条提问' }] } },
  ]
  const sessionQuery = {
    readSession: async () => ({ session: { id: 'big', cwd: workspace.info.root }, inheritedEventCount: 0, events }),
  }
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm, sessionQuery }) }, {})
  const generated = await summarizer.generate(workspace, { sourceKind: 'session', sourceId: 'big', draftId: 'big' })
  assert.equal(generated.value.draft.title, '大日志')
  const prompt = llm.calls[0].messages[0].content[0].text
  assert.match(prompt, /仅总结最近 20000 条事件/u)
  assert.match(prompt, /最后一条提问/u)
  summarizer.dispose()
})

test('generate: empty output lowers reasoning effort and retries', async (t) => {
  const workspace = await fakeWorkspace(t)
  const calls = []
  let attempt = 0
  const llm = {
    listProviders: () => [{ id: 'p' }],
    listModels: async () => [{ provider: 'p', id: 'm', name: 'm' }],
    stream(options) {
      calls.push({ ...options })
      attempt += 1
      const current = attempt
      return (async function* stream() {
        if (current === 1) {
          // Thinking exhausted the output budget: the normal failure shape.
          yield { type: 'reasoning-delta', index: 0, text: '很长很长的推理'.repeat(50) }
          yield { type: 'finish', reason: { kind: 'length' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: '# 模型标题\n\n## 摘要\n内容' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm }) }, {})
  const doc = await workspace.kstore.create({ title: '源', markdown: '# 源' })
  const result = await summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'retry', topic: '自定义标题' })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].reasoningEffort, 'low')
  assert.equal(calls[1].reasoningEffort, 'off')
  assert.equal(result.value.draft.title, '自定义标题')
  assert.match(result.value.draft.markdown, /^# 自定义标题\n/u)
  summarizer.dispose()
})

test('generate: repeated empty output reports actionable diagnostics', async (t) => {
  const workspace = await fakeWorkspace(t)
  let attempts = 0
  const llm = {
    listProviders: () => [{ id: 'p' }],
    listModels: async () => [{ provider: 'p', id: 'm', name: 'm' }],
    stream() {
      attempts += 1
      return (async function* stream() {
        yield { type: 'reasoning-delta', index: 0, text: '推理内容'.repeat(100) }
        yield { type: 'finish', reason: { kind: 'length' } }
      })()
    },
  }
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm }) }, {})
  const doc = await workspace.kstore.create({ title: '源', markdown: '# 源' })
  await assert.rejects(
    summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'empty' }),
    (error) =>
      error instanceof AppError &&
      error.code === 'E_LLM_UNAVAILABLE' &&
      /模型没有返回任何文本内容/u.test(error.message) &&
      /finish=length/u.test(error.message) &&
      error.details?.finish === 'length' &&
      error.details?.reasoningChars > 0,
  )
  assert.equal(attempts, 4)
  summarizer.dispose()
})

test('generate: unsupported reasoning effort retries without the option', async (t) => {
  const workspace = await fakeWorkspace(t)
  const calls = []
  let attempt = 0
  const llm = {
    listProviders: () => [{ id: 'p' }],
    listModels: async () => [{ provider: 'p', id: 'm', name: 'm' }],
    stream(options) {
      calls.push({ ...options })
      attempt += 1
      const current = attempt
      return (async function* stream() {
        if (current === 1) {
          const error = new Error('provider "p" model "m" does not support reasoning effort "low"')
          error.code = 'UNSUPPORTED_REASONING_EFFORT'
          throw error
        }
        yield { type: 'text-delta', index: 0, text: '# 结果\n\n## 摘要\n内容' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm }) }, {})
  const doc = await workspace.kstore.create({ title: '源', markdown: '# 源' })
  const result = await summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'effort' })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].reasoningEffort, 'low')
  assert.equal(calls[1].reasoningEffort, undefined)
  assert.match(result.value.draft.markdown, /# 结果/u)
  summarizer.dispose()
})

test('generate: explicit Config caps override the defaults', async (t) => {
  const workspace = await fakeWorkspace(t)
  const llm = fakeLlm({ text: '# 结果\n\n## 摘要\n内容' })
  const summarizer = new KnowledgeSummarizer({ ctx: fakeCtx({ llm }) }, { maxTokens: 1234, reasoningEffort: 'high' })
  const doc = await workspace.kstore.create({ title: '源', markdown: '# 源' })
  await summarizer.generate(workspace, { sourceKind: 'knowledge', sourceId: doc.id, draftId: 'cfg' })
  assert.equal(llm.calls[0].maxTokens, 1234)
  assert.equal(llm.calls[0].reasoningEffort, 'high')
  summarizer.dispose()
})

test('DraftStore: TTL expiry and save idempotency table', async () => {
  const store = new DraftStore({ ttlMs: 5 })
  store.put('ws', 'd1', { title: 't', markdown: 'm' })
  assert.equal(store.get('ws', 'd1').title, 't')
  store.markSaved('ws', 'd1', 'kn_1')
  assert.equal(store.savedKnowledgeId('ws', 'd1'), 'kn_1')
  await new Promise((resolve) => setTimeout(resolve, 12))
  assert.equal(store.get('ws', 'd1'), undefined)
  assert.equal(store.savedKnowledgeId('ws', 'd1'), undefined)
  store.clear()
})
