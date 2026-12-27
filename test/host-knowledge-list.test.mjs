/**
 * Host unit tests · `knowledge.list` (docs/mention-knowledge-source.md §2).
 *
 * The endpoint feeds the `@` mention menu: a read-only metadata listing of the
 * current workspace's knowledge documents, newest `updatedAt` first, with
 * workspace-relative POSIX paths. Invalid workspaces still fail `E_WORKSPACE`.
 *
 * Pure Node + the real plugin `apply()` booted with a fake Cordis context
 * (same fixture style as host-knowledge-adopt.test.mjs).
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'

const KNOWLEDGE_DIR = 'session-map-knowledge'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
async function harness(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'dsm-klist-'))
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

  return { rpc, runtime, home, ws }
}

const resultOf = (response) => response.result

/** Write one knowledge `.md` document; optional `mtime` pins the file mtime. */
async function writeKnowledge(ws, name, text, mtime) {
  const dir = path.join(ws, KNOWLEDGE_DIR)
  await mkdir(dir, { recursive: true })
  const abs = path.join(dir, name)
  await writeFile(abs, text, 'utf8')
  if (mtime !== undefined) await utimes(abs, mtime, mtime)
  return abs
}

/** Frontmatter + body for one knowledge document. */
function document({ id, title, createdAt, updatedAt, tags, source }) {
  const lines = ['---']
  if (id !== undefined) lines.push(`id: ${id}`)
  lines.push(`title: ${title}`)
  if (createdAt !== undefined) lines.push(`createdAt: ${createdAt}`)
  if (updatedAt !== undefined) lines.push(`updatedAt: ${updatedAt}`)
  if (tags !== undefined) lines.push(`tags: [${tags.join(', ')}]`)
  if (source !== undefined) {
    lines.push('source:', `  kind: ${source.kind}`, `  id: ${source.id}`)
    if (source.title !== undefined) lines.push(`  title: ${source.title}`)
  }
  lines.push('---', '', `# ${title}`, '', '正文内容不应被 knowledge.list 读取。', '')
  return lines.join('\n')
}

/* ------------------------------------------------------------------------- *
 * Tests
 * ------------------------------------------------------------------------- */

test('knowledge.list: newest updatedAt first, invalid/missing timestamp falls back to createdAt', async (t) => {
  const { rpc, ws } = await harness(t)
  const oldMtime = new Date('2022-01-01T00:00:00.000Z')

  // Newest → oldest: beta (2024) > alpha (2023) > no-updated (file mtime 2022)
  // > legacy (invalid updatedAt → createdAt 2021).
  await writeKnowledge(ws, 'beta.md', document({
    id: 'kn_BETA0001',
    title: 'Beta 知识',
    createdAt: '2024-06-01T00:00:00.000Z',
    updatedAt: '2024-06-02T00:00:00.000Z',
    tags: ['beta', '设计'],
    source: { kind: 'session', id: 'session-1', title: '主会话标题' },
  }))
  await writeKnowledge(ws, 'alpha.md', document({
    title: 'Alpha 知识',
    createdAt: '2020-01-01T00:00:00.000Z',
    updatedAt: '2023-05-01T00:00:00.000Z',
    tags: ['设计'],
  }))
  // Frontmatter without `updatedAt`: the store projects the file mtime.
  await writeKnowledge(ws, 'no-updated.md', document({
    title: '未标注修改时间',
    createdAt: '2020-06-01T00:00:00.000Z',
    tags: ['无更新时间'],
  }), oldMtime)
  // `updatedAt` present but unparseable: ordering falls back to `createdAt`.
  await writeKnowledge(ws, 'legacy.md', document({
    title: '旧知识',
    createdAt: '2021-02-02T00:00:00.000Z',
    updatedAt: 'not-a-date',
    tags: ['旧'],
  }))

  const response = resultOf(await rpc('knowledge.list', { workspaceRoot: ws }))
  assert.equal(response.ok, true, JSON.stringify(response))
  const value = response.value
  assert.equal(value.count, 4)
  assert.equal(value.items.length, 4)

  // Order: updatedAt desc, invalid → createdAt, missing → mtime.
  assert.deepEqual(value.items.map((item) => item.title), ['Beta 知识', 'Alpha 知识', '未标注修改时间', '旧知识'])

  for (const item of value.items) {
    // Field shape is exactly the frozen projection.
    assert.deepEqual(
      Object.keys(item).sort(),
      ['createdAt', 'id', 'path', 'source', 'tags', 'title', 'updatedAt'],
    )
    // Workspace-relative POSIX path (never native separators / absolute).
    assert.equal(typeof item.path, 'string')
    assert.ok(item.path.startsWith(`${KNOWLEDGE_DIR}/`), item.path)
    assert.equal(item.path.includes('\\'), false, item.path)
    assert.equal(path.isAbsolute(item.path), false, item.path)
    assert.match(item.path, /\.md$/u)
    assert.equal(typeof item.id, 'string')
    assert.equal(typeof item.title, 'string')
    assert.ok(Array.isArray(item.tags))
    assert.equal(typeof item.createdAt, 'string')
    assert.equal(typeof item.updatedAt, 'string')
  }

  const [beta, alpha, noUpdated, legacy] = value.items
  assert.equal(beta.id, 'kn_BETA0001')
  assert.deepEqual(beta.tags, ['beta', '设计'])
  assert.deepEqual(beta.source, { kind: 'session', id: 'session-1', title: '主会话标题' })
  assert.equal(beta.updatedAt, '2024-06-02T00:00:00.000Z')

  assert.deepEqual(alpha.tags, ['设计'])
  assert.equal(alpha.source, null)
  assert.equal(alpha.path, `${KNOWLEDGE_DIR}/alpha.md`)
  assert.equal(alpha.updatedAt, '2023-05-01T00:00:00.000Z')

  // No frontmatter `updatedAt` → the file mtime is projected by the store.
  assert.equal(noUpdated.updatedAt, oldMtime.toISOString())
  assert.equal(noUpdated.createdAt, '2020-06-01T00:00:00.000Z')

  // Unparseable `updatedAt` survives in the payload; the order proves the
  // createdAt fallback (otherwise it would sort ahead of 2022/2023 entries).
  assert.equal(legacy.updatedAt, 'not-a-date')
  assert.equal(legacy.createdAt, '2021-02-02T00:00:00.000Z')
})

test('knowledge.list: empty workspace returns {items: [], count: 0} without creating the knowledge dir', async (t) => {
  const { rpc, ws } = await harness(t)
  const knowledgeDir = path.join(ws, KNOWLEDGE_DIR)

  const response = resultOf(await rpc('knowledge.list', { workspaceRoot: ws }))
  assert.equal(response.ok, true, JSON.stringify(response))
  assert.deepEqual(response.value, { items: [], count: 0 })

  // Read-only: listing must not create the knowledge directory (no ensure()).
  await assert.rejects(readdir(knowledgeDir), { code: 'ENOENT' })
})

test('knowledge.list: rejects an invalid workspaceRoot with E_WORKSPACE', async (t) => {
  const { rpc, home } = await harness(t)

  const missing = resultOf(await rpc('knowledge.list', { workspaceRoot: path.join(home, 'not-a-workspace') }))
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'E_WORKSPACE')

  const noRoot = resultOf(await rpc('knowledge.list', {}))
  assert.equal(noRoot.ok, false)
  assert.equal(noRoot.error.code, 'E_INVALID')
})
