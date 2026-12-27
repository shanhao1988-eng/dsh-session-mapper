/**
 * Knowledge summarizer (`knowledge.generate`, design §4.6).
 *
 * Reads a session log or a knowledge document, optionally chunks long material
 * by turns, calls `ctx.llm.stream` (never writes files; the client previews the
 * draft), and keeps drafts in memory for the subsequent `knowledge.save`.
 */

import { randomUUID } from 'node:crypto'
import { AppError, ERROR_CODES } from './errors.js'
import { isPlainObject, sleep } from './util.js'
import { extractFirstH1, startsWithH1 } from './knowledge.js'
import { headerInWorkspace } from './paths.js'

/** Characters accepted without splitting. */
export const SOURCE_CHAR_BUDGET = 120_000

/** Maximum characters per chunk when splitting. */
export const CHUNK_CHAR_BUDGET = 50_000

/** Maximum number of chunks sent to the model (head+tail beyond this). */
export const MAX_CHUNKS = 8

/**
 * Explicit output-token cap used only when the caller configures one.
 *
 * We deliberately do NOT force a small cap per call any more. DeepSeek
 * advertises reasoning efforts `off | low | high | max` with `high` as the
 * route default, and thinking tokens share the request's output budget: a
 * 4096-token cap could be consumed entirely by reasoning, which surfaced to
 * users as "模型没有返回任何文本内容". Leaving `maxTokens` unset lets the
 * model apply its own (much larger) default cap; `Config.knowledge.maxTokens`
 * still allows an explicit override.
 */
export const MAX_OUTPUT_TOKENS = 16_384

/**
 * Reasoning effort for summarization calls. `low` keeps thinking from
 * crowding out the document text while still helping with long material.
 * Valid DeepSeek values are `off | low | high | max`; providers/models that
 * advertise no reasoning effort reject the option, and the retry loop drops it.
 */
export const DEFAULT_REASONING_EFFORT = 'low'

/** Lower efforts tried when a model call finishes without any visible text. */
const REASONING_EFFORT_FALLBACKS = ['low', 'off']

/** Draft lifetime for generate → save handoff (design §4.3 idempotency). */
export const DRAFT_TTL_MS = 5 * 60 * 1000

/** LLM attempts per call (initial + retries, design §4.6). */
const MAX_LLM_ATTEMPTS = 4

/**
 * Hard event-count guard before building source text (review P2-20): a huge
 * session log is bounded to its most recent events so one summary cannot pin an
 * unbounded string in memory. Character budgeting still runs afterwards.
 */
export const MAX_SUMMARY_EVENTS = 20_000

const SYSTEM_PROMPT = [
  '你是知识整理助手。你的输出是中文 Markdown 文档，只基于给定材料，不臆造事实：',
  '- 只使用材料中出现的数字、结论和名词；材料没说的不要编造。',
  '- 必须包含一级标题（以 "# " 开头），并包含 "## 摘要"、"## 要点"、"## 来源与限制" 三个二级标题。',
  '- 要点使用无序列表，简洁、具体、可执行。',
  '- 直接输出 Markdown，不要输出解释、前言、抱歉或代码围栏。',
].join('\n')

/** Extract plain text of one user/assistant message from a session event. */
function assistantText(message) {
  if (!isPlainObject(message) || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (!isPlainObject(block)) continue
    // Reasoning / tool-call / image blocks are deliberately ignored: a summary
    // must be grounded in visible conversation text only.
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * Format a session event log as turn-ordered source material.
 * Only direct human prompts (`source.kind === 'user'`) and model answers
 * (`message.source.kind === 'model'`) contribute text.
 * @param {Array<{type?: string, data?: unknown}>} events
 * @returns {string}
 */
export function buildSessionSource(events) {
  const list = Array.isArray(events) ? events : []
  const parts = []
  let turn = 0
  for (const event of list) {
    if (!isPlainObject(event)) continue
    if (event.type === 'user/message') {
      const data = event.data
      if (!isPlainObject(data) || data.source?.kind !== 'user') continue
      const text = assistantText(data)
      if (text.trim() === '') continue
      turn += 1
      parts.push(`【第 ${turn} 轮 · 用户】\n${text.trim()}`)
      continue
    }
    if (event.type === 'assistant/message') {
      const message = event.data?.message
      if (!isPlainObject(message) || message.source?.kind !== 'model') continue
      const text = assistantText(message)
      if (text.trim() === '') continue
      parts.push(`【第 ${turn || 1} 轮 · 助手】\n${text.trim()}`)
    }
  }
  return parts.join('\n\n')
}

/**
 * Count human turns in a formatted source (used only for logging/metadata).
 * @param {string} text
 */
export function countTurns(text) {
  return (String(text ?? '').match(/【第 \d+ 轮 · 用户】/gu) ?? []).length
}

/**
 * Split over-budget material into per-call chunks.
 * @param {string} text
 * @param {{maxSourceChars?: number, chunkChars?: number, maxChunks?: number}} [options]
 * @returns {{chunks: string[], truncated: boolean, totalChunks: number}}
 */
export function splitSource(text, options = {}) {
  const maxSourceChars = positiveInt(options.maxSourceChars, SOURCE_CHAR_BUDGET)
  const chunkChars = positiveInt(options.chunkChars, CHUNK_CHAR_BUDGET)
  const maxChunks = positiveInt(options.maxChunks, MAX_CHUNKS)
  const source = String(text ?? '').trim()
  if (source === '') return { chunks: [], truncated: false, totalChunks: 0 }
  if (source.length <= maxSourceChars) return { chunks: [source], truncated: false, totalChunks: 1 }

  const paragraphs = source.split(/\n{2,}/u).filter((paragraph) => paragraph.trim() !== '')
  const chunks = []
  let current = ''
  for (const paragraph of paragraphs) {
    if (paragraph.length > chunkChars) {
      if (current !== '') {
        chunks.push(current)
        current = ''
      }
      for (let offset = 0; offset < paragraph.length; offset += chunkChars) {
        chunks.push(paragraph.slice(offset, offset + chunkChars))
      }
      continue
    }
    if (current !== '' && current.length + paragraph.length + 2 > chunkChars) {
      chunks.push(current)
      current = paragraph
    } else {
      current = current === '' ? paragraph : `${current}\n\n${paragraph}`
    }
  }
  if (current !== '') chunks.push(current)
  const totalChunks = chunks.length
  if (chunks.length <= maxChunks) return { chunks, truncated: false, totalChunks }
  const head = Math.ceil(maxChunks / 2)
  const tail = maxChunks - head
  return {
    chunks: [...chunks.slice(0, head), ...chunks.slice(totalChunks - tail)],
    truncated: true,
    totalChunks,
  }
}

function positiveInt(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

/**
 * Resolve the model to use:
 *   Config provider/model → `agentDefaultModel.currentSelection()` →
 *   first provider with a first model from `llm.listProviders/listModels`.
 * @param {object} ctx - host context
 * @param {{provider?: string, model?: string}} [config]
 * @returns {Promise<{provider: string, model: string}>}
 */
export async function resolveModel(ctx, config = {}) {
  if (typeof config.provider === 'string' && config.provider !== '' && typeof config.model === 'string' && config.model !== '') {
    return { provider: config.provider, model: config.model }
  }
  try {
    const selection = ctx?.get?.('agentDefaultModel')?.currentSelection?.()
    if (isPlainObject(selection) && selection.provider && selection.model) {
      return { provider: String(selection.provider), model: String(selection.model) }
    }
  } catch (error) {
    console.warn('[dsh-session-mapper] agentDefaultModel selection failed:', error instanceof Error ? error.message : error)
  }
  const llm = ctx?.get?.('llm')
  if (llm === undefined || typeof llm?.listProviders !== 'function') {
    throw new AppError(ERROR_CODES.LLM_UNAVAILABLE, 'llm service is unavailable on this host')
  }
  try {
    const providers = llm.listProviders() ?? []
    for (const provider of Array.isArray(providers) ? providers : []) {
      const providerId = provider?.id
      if (typeof providerId !== 'string' || providerId === '') continue
      try {
        const models = await llm.listModels(providerId)
        const first = Array.isArray(models) ? models[0] : undefined
        if (typeof first?.id === 'string' && first.id !== '') return { provider: providerId, model: first.id }
      } catch (error) {
        console.warn(`[dsh-session-mapper] listModels("${providerId}") failed:`, error instanceof Error ? error.message : error)
      }
    }
  } catch (error) {
    console.warn('[dsh-session-mapper] llm.listProviders failed:', error instanceof Error ? error.message : error)
  }
  throw new AppError(
    ERROR_CODES.LLM_UNAVAILABLE,
    '没有可用的默认模型：请先在设置中选择默认模型（当前实例未提供 agentDefaultModel/llm 路由）',
  )
}

/** Build the single-shot generation prompt. */
function singlePrompt({ sourceTitle, kindLabel, topic, instructions, chunk, truncated, totalChunks }) {
  const lines = [`请把下面这份${kindLabel}整理成一篇独立可读的中文知识文档。`]
  if (topic) lines.push(`文档标题（一级标题必须原样使用，不要改写）：${topic}`)
  else lines.push(`主题：${sourceTitle}`)
  if (instructions) lines.push(`额外要求：${instructions}`)
  if (truncated) {
    lines.push(`说明：材料较长，已从 ${totalChunks} 段中截取开头与结尾片段进行总结，请在「来源与限制」中说明这一限制。`)
  }
  lines.push('', '=== 材料开始 ===', chunk, '=== 材料结束 ===', '', '直接输出 Markdown 文档（以 "# " 标题开头）。')
  return lines.join('\n')
}

/** Build the per-chunk extraction prompt (multi-call path). */
function chunkPrompt({ index, total, kindLabel, chunk }) {
  return [
    `下面是一份${kindLabel}的第 ${index + 1}/${total} 段材料。`,
    '请提取其中的关键事实、数字、决定、结论与待办，用简洁的中文要点列出；保留原始细节，不要编造，不要写标题。',
    '', '=== 材料开始 ===', chunk, '=== 材料结束 ===',
  ].join('\n')
}

/** Build the final aggregation prompt (multi-call path). */
function finalPrompt({ sourceTitle, kindLabel, topic, instructions, summaries, truncated, totalChunks }) {
  const lines = [
    `下面是对同一份${kindLabel}分段提取的要点（共 ${summaries.length} 段）。`,
    '请汇总成一篇结构完整的中文知识文档：合并重复、按主题组织，不要逐段罗列。',
  ]
  if (topic) lines.push(`文档标题（一级标题必须原样使用，不要改写）：${topic}`)
  else lines.push(`主题：${sourceTitle}`)
  if (instructions) lines.push(`额外要求：${instructions}`)
  if (truncated) {
    lines.push(`说明：材料较长，仅覆盖了 ${totalChunks} 段中的开头与结尾部分，请在「来源与限制」中说明这一限制。`)
  }
  lines.push('', '=== 分段要点开始 ===', summaries.map((summary, index) => `## 片段 ${index + 1}\n${summary}`).join('\n\n'), '=== 分段要点结束 ===', '', '直接输出完整的 Markdown 文档（以 "# " 标题开头）。')
  return lines.join('\n')
}

/**
 * Force the document's leading H1 to a caller-provided title, preserving the
 * generated body. Used when the user typed an explicit title in the dialog.
 * @param {string} markdown
 * @param {string} title
 * @returns {string}
 */
function titledMarkdown(markdown, title) {
  const body = String(markdown ?? '').trim()
  if (body === '') return `# ${title}`
  if (/^#\s+\S/u.test(body)) return body.replace(/^#\s+[^\n]*/u, `# ${title}`)
  return `# ${title}\n\n${body}`
}

/**
 * Provider-neutral "no output text" classification.
 * @param {unknown} reason
 * @returns {boolean}
 */
function isNonRetryableFailureCode(code) {
  return (
    code === 'AUTH' ||
    code === 'MISSING_CREDENTIAL' ||
    code === 'INVALID_CREDENTIAL' ||
    code === 'QUOTA' ||
    code === 'ACCOUNT_QUOTA' ||
    code === 'CONTEXT_WINDOW_EXCEEDED' ||
    code === 'UNSUPPORTED_REASONING_EFFORT'
  )
}

/**
 * One streamed model call; accumulates visible text deltas.
 *
 * Thinking deltas are accumulated separately (never part of the document) but
 * their size is reported when the call produces no text: the typical failure is
 * an output budget consumed by reasoning, and that detail is what makes the
 * error actionable.
 *
 * @returns {Promise<string>} the visible text
 */
async function streamOnce(ctx, selection, { system, user, maxTokens, reasoningEffort, signal }) {
  const llm = ctx?.get?.('llm')
  if (llm === undefined || typeof llm?.stream !== 'function') {
    throw new AppError(ERROR_CODES.LLM_UNAVAILABLE, 'llm service is unavailable on this host')
  }
  if (signal?.aborted) throw new AppError(ERROR_CODES.CANCELLED, '生成已取消')
  let text = ''
  let reasoning = ''
  let finish
  try {
    const options = {
      provider: selection.provider,
      model: selection.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      signal,
    }
    if (maxTokens !== undefined) options.maxTokens = maxTokens
    if (reasoningEffort !== undefined) options.reasoningEffort = reasoningEffort
    const stream = llm.stream(options)
    for await (const chunk of stream) {
      if (signal?.aborted) throw new AppError(ERROR_CODES.CANCELLED, '生成已取消')
      if (!isPlainObject(chunk)) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
        continue
      }
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        reasoning += chunk.text
        continue
      }
      if (chunk.type === 'finish') finish = chunk
    }
  } catch (error) {
    if (error instanceof AppError) throw error
    if (signal?.aborted) throw new AppError(ERROR_CODES.CANCELLED, '生成已取消')
    const failureCode = typeof error?.code === 'string' ? error.code : null
    const wrapped = new AppError(
      ERROR_CODES.LLM_UNAVAILABLE,
      `模型调用失败${failureCode ? `（${failureCode}）` : ''}: ${error instanceof Error ? error.message : String(error)}`,
      { code: failureCode },
    )
    if (failureCode === 'UNSUPPORTED_REASONING_EFFORT') wrapped.unsupportedReasoningEffort = true
    else wrapped.retryable = !isNonRetryableFailureCode(failureCode)
    throw wrapped
  }
  const reason = finish?.reason
  if (reason?.kind === 'aborted' || signal?.aborted) {
    throw new AppError(ERROR_CODES.CANCELLED, '生成已取消')
  }
  if (reason?.kind === 'error') {
    const failure = reason.failure
    const failureCode = typeof failure?.code === 'string' ? failure.code : null
    const error = new AppError(
      ERROR_CODES.LLM_UNAVAILABLE,
      `模型调用失败${failureCode ? `（${failureCode}）` : ''}: ${failure?.message ?? 'unknown error'}`,
      { code: failureCode, status: failure?.status ?? null },
    )
    if (failureCode === 'UNSUPPORTED_REASONING_EFFORT') error.unsupportedReasoningEffort = true
    else error.retryable = !isNonRetryableFailureCode(failureCode)
    throw error
  }
  if (text.trim() === '') {
    const finishKind = typeof reason?.kind === 'string' ? reason.kind : 'unknown'
    const error = new AppError(
      ERROR_CODES.LLM_UNAVAILABLE,
      `模型没有返回任何文本内容（finish=${finishKind}，推理 ${reasoning.length} 字）`,
      {
        finish: finishKind,
        reasoningChars: reasoning.length,
        textChars: text.length,
        maxTokens: maxTokens ?? null,
        reasoningEffort: reasoningEffort ?? null,
      },
    )
    // Empty completions are worth one adaptive retry (lower effort / default
    // output cap); repeated emptiness is reported to the caller.
    error.retryable = true
    error.emptyResponse = true
    error.finishReason = finishKind
    throw error
  }
  return text
}

/**
 * Call the model with bounded retries.
 *
 * Retry ladder:
 *  - generic retryable failures (network/provider) repeat with backoff;
 *  - an empty completion retries once with a lower reasoning effort and then
 *    with the model's own output cap (no explicit `maxTokens`);
 *  - `UNSUPPORTED_REASONING_EFFORT` retries once without the option.
 */
async function complete(ctx, selection, request, signal) {
  let reasoningEffort = request.reasoningEffort
  let maxTokens = request.maxTokens
  let lastError
  const attempts = Math.max(MAX_LLM_ATTEMPTS, REASONING_EFFORT_FALLBACKS.length + 2)
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal?.aborted) throw new AppError(ERROR_CODES.CANCELLED, '生成已取消')
    try {
      return await streamOnce(ctx, selection, { ...request, maxTokens, reasoningEffort, signal })
    } catch (error) {
      lastError = error
      if (error instanceof AppError && error.code === ERROR_CODES.CANCELLED) throw error
      if (error?.unsupportedReasoningEffort) {
        if (reasoningEffort !== undefined) {
          reasoningEffort = undefined
          continue
        }
        throw error
      }
      if (error?.emptyResponse) {
        if (reasoningEffort !== undefined && reasoningEffort !== 'off') {
          reasoningEffort = reasoningEffort === 'high' || reasoningEffort === 'max' ? 'low' : 'off'
          continue
        }
        if (maxTokens !== undefined) {
          maxTokens = undefined
          continue
        }
      }
      if (error?.retryable === false) throw error
      if (attempt < attempts - 1) await sleep(400 * (attempt + 1))
      else throw error
    }
  }
  throw lastError
}

/** In-memory drafts with 5-minute TTL + save idempotency table. */
export class DraftStore {
  constructor({ ttlMs = DRAFT_TTL_MS } = {}) {
    this.ttlMs = ttlMs
    /** @type {Map<string, {title: string, markdown: string, source: object | null, createdAt: number}>} */
    this.drafts = new Map()
    /** @type {Map<string, {knowledgeId: string, savedAt: number}>} */
    this.saved = new Map()
  }

  static key(workspaceKey, draftId) {
    return `${workspaceKey}:${draftId}`
  }

  put(workspaceKey, draftId, draft) {
    this.sweep()
    this.drafts.set(DraftStore.key(workspaceKey, draftId), { ...draft, createdAt: Date.now() })
  }

  get(workspaceKey, draftId) {
    this.sweep()
    return this.drafts.get(DraftStore.key(workspaceKey, draftId))
  }

  markSaved(workspaceKey, draftId, knowledgeId) {
    this.sweep()
    this.saved.set(DraftStore.key(workspaceKey, draftId), { knowledgeId, savedAt: Date.now() })
  }

  savedKnowledgeId(workspaceKey, draftId) {
    this.sweep()
    return this.saved.get(DraftStore.key(workspaceKey, draftId))?.knowledgeId
  }

  sweep() {
    const now = Date.now()
    for (const [key, value] of this.drafts) if (now - value.createdAt > this.ttlMs) this.drafts.delete(key)
    for (const [key, value] of this.saved) if (now - value.savedAt > this.ttlMs) this.saved.delete(key)
  }

  clear() {
    this.drafts.clear()
    this.saved.clear()
  }
}

/** The summarizer service (one per plugin instance, state keyed by workspace). */
export class KnowledgeSummarizer {
  /**
   * @param {object} runtime - SessionMapRuntime
   * @param {{provider?: string, model?: string, maxSourceChars?: number, chunkChars?: number, maxChunks?: number, maxTokens?: number}} [config]
   */
  constructor(runtime, config = {}) {
    this.runtime = runtime
    this.ctx = runtime.ctx
    this.config = config ?? {}
    this.drafts = new DraftStore()
    /** @type {Map<string, {draftId: string, controller: AbortController}>} */
    this.active = new Map()
  }

  /**
   * Read the generation source.
   * @param {object} workspace
   * @param {{sourceKind: string, sourceId: string}} payload
   * @param {AbortSignal} [signal]
   */
  async readSource(workspace, payload, signal) {
    const sourceKind = payload?.sourceKind
    const sourceId = payload?.sourceId
    if (sourceKind !== 'session' && sourceKind !== 'knowledge') {
      throw new AppError(ERROR_CODES.INVALID, 'sourceKind must be "session" or "knowledge"')
    }
    if (typeof sourceId !== 'string' || sourceId.trim() === '' || sourceId.length > 200) {
      throw new AppError(ERROR_CODES.INVALID, 'sourceId must be a non-empty string')
    }
    if (sourceKind === 'knowledge') {
      try {
        const record = await workspace.kstore.read(sourceId)
        return { text: record.markdown, title: record.title, kindLabel: '知识文档' }
      } catch (error) {
        if (error instanceof AppError && error.code === ERROR_CODES.NOT_FOUND) {
          throw new AppError(ERROR_CODES.SOURCE, `知识文档不存在：${sourceId}`, { sourceId })
        }
        throw error
      }
    }
    const sessionQuery = this.ctx?.get?.('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery.readSession !== 'function') {
      throw new AppError(ERROR_CODES.LLM_UNAVAILABLE, 'sessionQuery service is unavailable on this host')
    }
    let result
    try {
      result = await sessionQuery.readSession(sourceId)
    } catch (error) {
      throw new AppError(ERROR_CODES.SOURCE, `无法读取会话 ${sourceId}：${error instanceof Error ? error.message : error}`, { sourceId })
    }
    if (signal?.aborted) throw new AppError(ERROR_CODES.CANCELLED, '生成已取消')
    // Cross-workspace isolation (review P2-20): the source session must belong
    // to the workspace that will own the new knowledge file.
    const sessionCwd = result?.session?.cwd
    const sourceHeader = { ...(isPlainObject(result?.session) ? result.session : {}), id: sourceId, cwd: sessionCwd }
    if (
      typeof sessionCwd === 'string' &&
      sessionCwd !== '' &&
      !headerInWorkspace(this.ctx, sourceHeader, workspace.info.root)
    ) {
      throw new AppError(
        ERROR_CODES.SOURCE,
        `源会话不属于当前工作区：${sourceId}`,
        { sourceId, sessionCwd, workspaceRoot: workspace.info.root },
      )
    }
    // A forked session's `events` start with the inherited parent log; that
    // context is exactly what the user wants summarized, so unlike the
    // reference indexer we keep inherited events here.
    let events = Array.isArray(result?.events) ? result.events : []
    let truncatedEvents = false
    if (events.length > MAX_SUMMARY_EVENTS) {
      events = events.slice(events.length - MAX_SUMMARY_EVENTS)
      truncatedEvents = true
    }
    let text = buildSessionSource(events)
    if (truncatedEvents) {
      text = `（说明：该会话事件过多，仅总结最近 ${MAX_SUMMARY_EVENTS} 条事件。）\n\n${text}`
    }
    let title = sourceId
    try {
      const snapshot = await sessionQuery.readTitleSnapshot?.(sourceId)
      if (typeof snapshot?.title === 'string' && snapshot.title.trim() !== '') title = snapshot.title.trim()
    } catch {
      // title is cosmetic; keep the session id
    }
    return { text, title, kindLabel: '会话记录' }
  }

  /**
   * Generate a draft (never writes a file).
   * @param {object} workspace - runtime workspace entry
   * @param {{sourceKind: string, sourceId: string, topic?: string, instructions?: string, draftId?: string}} payload
   * @param {{signal?: AbortSignal}} [context]
   * @returns {Promise<{value: {draft: {title: string, markdown: string}, usage: {provider: string, model: string, calls: number, chars: number}}}>}
   */
  async generate(workspace, payload, context = {}) {
    const workspaceKey = workspace.info.key
    const draftId = typeof payload?.draftId === 'string' && payload.draftId.trim() !== ''
      ? payload.draftId.trim()
      : randomUUID()
    if (this.active.has(workspaceKey)) {
      throw new AppError(ERROR_CODES.BUSY, '该工作区已有知识生成任务在运行，请稍后重试')
    }
    const requestSignal = context.signal
    if (requestSignal?.aborted) throw new AppError(ERROR_CODES.CANCELLED, '生成已取消')
    const controller = new AbortController()
    const forwardAbort = () => controller.abort()
    requestSignal?.addEventListener?.('abort', forwardAbort)
    this.active.set(workspaceKey, { draftId, controller })
    try {
      const topic = typeof payload?.topic === 'string' ? payload.topic.trim().slice(0, 4000) : ''
      const instructions = typeof payload?.instructions === 'string' ? payload.instructions.trim().slice(0, 8000) : ''
      const source = await this.readSource(workspace, payload, controller.signal)
      if (source.text.trim() === '') {
        throw new AppError(ERROR_CODES.SOURCE, '源内容为空，没有可总结的材料')
      }
      const selection = await resolveModel(this.ctx, this.config)
      const split = splitSource(source.text, {
        maxSourceChars: this.config.maxSourceChars,
        chunkChars: this.config.chunkChars,
        maxChunks: this.config.maxChunks,
      })
      // By default no explicit cap: the provider applies the model's own, larger
      // output budget (see MAX_OUTPUT_TOKENS above). A `Config.knowledge.maxTokens`
      // value is honoured as an explicit override.
      const maxTokens = positiveInt(this.config.maxTokens, undefined)
      const reasoningEffort =
        typeof this.config.reasoningEffort === 'string' && this.config.reasoningEffort !== ''
          ? this.config.reasoningEffort
          : DEFAULT_REASONING_EFFORT
      let calls = 0
      let markdown
      if (split.chunks.length <= 1) {
        markdown = await complete(this.ctx, selection, {
          system: SYSTEM_PROMPT,
          user: singlePrompt({
            sourceTitle: source.title,
            kindLabel: source.kindLabel,
            topic,
            instructions,
            chunk: split.chunks[0] ?? source.text,
            truncated: split.truncated,
            totalChunks: split.totalChunks,
          }),
          maxTokens,
          reasoningEffort,
        }, controller.signal)
        calls += 1
      } else {
        const summaries = []
        for (let index = 0; index < split.chunks.length; index += 1) {
          const summary = await complete(this.ctx, selection, {
            system: SYSTEM_PROMPT,
            user: chunkPrompt({
              index,
              total: split.chunks.length,
              kindLabel: source.kindLabel,
              chunk: split.chunks[index],
            }),
            maxTokens,
            reasoningEffort,
          }, controller.signal)
          summaries.push(summary.trim())
          calls += 1
        }
        markdown = await complete(this.ctx, selection, {
          system: SYSTEM_PROMPT,
          user: finalPrompt({
            sourceTitle: source.title,
            kindLabel: source.kindLabel,
            topic,
            instructions,
            summaries,
            truncated: split.truncated,
            totalChunks: split.totalChunks,
          }),
          maxTokens,
          reasoningEffort,
        }, controller.signal)
        calls += 1
      }
      const generated = String(markdown ?? '').trim()
      if (generated === '') throw new AppError(ERROR_CODES.INTERNAL, '模型返回了空草稿')
      const heading = extractFirstH1(generated)
      // A title typed into the dialog is authoritative: the document's H1 and the
      // draft title must both use it verbatim (the prompt asks the model for the
      // same, but we do not rely on the model to obey it).
      const title = (topic || heading || `${source.title} · 知识总结`).slice(0, 300)
      const finalMarkdown = topic ? titledMarkdown(generated, title) : startsWithH1(generated) ? generated : `# ${title}\n\n${generated}`
      const draft = { title, markdown: finalMarkdown }
      this.drafts.put(workspaceKey, draftId, {
        ...draft,
        source: { kind: payload.sourceKind, id: payload.sourceId, title: source.title },
      })
      return {
        value: {
          draft,
          usage: {
            provider: selection.provider,
            model: selection.model,
            calls,
            chars: finalMarkdown.length,
          },
        },
      }
    } catch (error) {
      if (controller.signal.aborted && !(error instanceof AppError && error.code === ERROR_CODES.CANCELLED)) {
        throw new AppError(ERROR_CODES.CANCELLED, '生成已取消')
      }
      throw error
    } finally {
      this.active.delete(workspaceKey)
      requestSignal?.removeEventListener?.('abort', forwardAbort)
    }
  }

  /** Abort the active generation for a workspace (plugin unload). */
  cancelAll() {
    for (const entry of this.active.values()) {
      try {
        entry.controller.abort()
      } catch {
        // ignore
      }
    }
    this.active.clear()
  }

  /** Forget drafts (plugin unload). */
  dispose() {
    this.cancelAll()
    this.drafts.clear()
  }
}
