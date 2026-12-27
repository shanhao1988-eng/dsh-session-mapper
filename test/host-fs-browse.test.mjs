/**
 * Host unit tests · `fs.browse` (canvas-add-existing-knowledge v2 §2.1): the
 * explorer-style picker behind「增加已有知识」now browses the whole machine
 * (roots → folders → `.md` files) instead of searching the workspace.
 *
 * Pure Node + the real plugin `apply()` booted with a fake Cordis context.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'
import { MAX_BROWSE_ENTRIES } from '../lib/runtime.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Shortcut ids in their fixed spec order (docs §2.1). */
const SHORTCUT_ORDER = ['workspace', 'knowledge', 'home', 'desktop', 'documents', 'downloads']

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
  const home = await mkdtemp(path.join(tmpdir(), 'dsm-browse-'))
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

  return { rpc, home, ws, runtime }
}

const resultOf = (response) => response.result

/** `fs.browse` value for a payload (asserting the success envelope). */
async function browse(rpc, payload = {}) {
  const response = resultOf(await rpc('fs.browse', payload))
  assert.equal(response.ok, true, JSON.stringify(response))
  return response.value
}

/** `fs.browse` error for a payload (asserting the failure envelope). */
async function browseError(rpc, payload) {
  const response = resultOf(await rpc('fs.browse', payload))
  assert.equal(response.ok, false, JSON.stringify(response))
  return response.error
}

/** Write one source file (creating parent directories). */
async function writeSource(root, relPath, text) {
  const abs = path.join(root, relPath)
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, text, 'utf8')
  return abs
}

/** Assert the fixed shortcut order and uniqueness of one `shortcuts` array. */
function assertShortcutShape(shortcuts) {
  const ids = shortcuts.map((item) => item.id)
  const ranks = ids.map((id) => SHORTCUT_ORDER.indexOf(id))
  assert.ok(ranks.every((rank) => rank >= 0), `unexpected shortcut ids: ${ids.join(',')}`)
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), 'shortcuts keep the fixed spec order')
  assert.deepEqual([...new Set(ids)], ids, 'shortcuts are de-duplicated')
  for (const item of shortcuts) {
    assert.equal(typeof item.label, 'string')
    assert.match(item.label, /^[\u4e00-\u9fff]+$/u, `label must be fixed Chinese text: ${item.label}`)
    assert.equal(path.isAbsolute(item.path), true, item.path)
  }
}

/* ------------------------------------------------------------------------- *
 * roots mode
 * ------------------------------------------------------------------------- */

test('fs.browse roots: existing drive letters, roots-mode shape and Chinese shortcuts', async (t) => {
  const { rpc, ws } = await harness(t)
  // The knowledge shortcut only shows up when the workspace has that directory.
  await mkdir(path.join(ws, 'session-map-knowledge'), { recursive: true })

  const value = await browse(rpc, { workspaceRoot: ws })
  assert.equal(value.mode, 'roots')
  assert.equal(value.path, '')
  assert.equal(value.parent, null)
  assert.deepEqual(value.entries, [])
  assert.equal(value.truncated, false)
  assert.equal(value.scanned, 0)

  // Roots: real drives on Windows, `/` elsewhere, ascending.
  assert.ok(Array.isArray(value.roots) && value.roots.length > 0)
  assert.deepEqual(value.roots.map((root) => root.name), value.roots.map((root) => root.name).sort())
  if (process.platform === 'win32') {
    const systemRoot = path.parse(ws).root // e.g. `C:\`
    assert.ok(
      value.roots.some((root) => root.name === systemRoot.slice(0, 2) && root.path === systemRoot),
      `system drive ${systemRoot} is listed (${JSON.stringify(value.roots)})`,
    )
    for (const root of value.roots) {
      assert.match(root.name, /^[A-Z]:$/u)
      assert.match(root.path, /^[A-Z]:\\$/u)
      assert.equal((await stat(root.path)).isDirectory(), true)
    }
  } else {
    assert.deepEqual(value.roots, [{ name: '/', path: '/' }])
  }

  // Shortcuts: workspace + knowledge + home are present with fixed Chinese labels.
  assertShortcutShape(value.shortcuts)
  const byId = new Map(value.shortcuts.map((item) => [item.id, item]))
  assert.equal(byId.has('workspace'), true)
  assert.equal(byId.has('knowledge'), true)
  assert.equal(byId.has('home'), true)
  assert.equal(byId.get('workspace').label, '工作区')
  assert.equal(byId.get('workspace').path, path.resolve(ws))
  assert.equal(byId.get('knowledge').label, '知识目录')
  assert.equal(byId.get('knowledge').path, path.join(path.resolve(ws), 'session-map-knowledge'))
  assert.equal(byId.get('home').label, '主目录')
  assert.equal(byId.get('home').path, path.resolve(homedir()))
  for (const item of value.shortcuts) {
    assert.equal((await stat(item.path)).isDirectory(), true, item.path)
  }
})

test('fs.browse roots: omitted/blank path, missing workspace and missing shortcut targets', async (t) => {
  const { rpc, home } = await harness(t)

  for (const payload of [{}, { path: '' }, { path: '   ' }, { path: null }]) {
    const value = await browse(rpc, payload)
    assert.equal(value.mode, 'roots', `payload ${JSON.stringify(payload)} opens the roots page`)
    assert.equal(value.path, '')
    assert.deepEqual(value.entries, [])
  }

  // No workspaceRoot → no workspace/knowledge shortcuts; home still exists.
  const withoutWorkspace = await browse(rpc, {})
  assertShortcutShape(withoutWorkspace.shortcuts)
  const plainIds = withoutWorkspace.shortcuts.map((item) => item.id)
  assert.equal(plainIds.includes('workspace'), false)
  assert.equal(plainIds.includes('knowledge'), false)
  assert.equal(plainIds.includes('home'), true)

  // A blank workspaceRoot behaves like none (never derived from the process cwd).
  const blankRoot = await browse(rpc, { workspaceRoot: '   ' })
  assert.equal(blankRoot.shortcuts.some((item) => item.id === 'workspace'), false)
  assert.equal(blankRoot.shortcuts.some((item) => item.id === 'knowledge'), false)

  // An existing root without a knowledge directory → workspace only.
  const withoutKnowledge = await browse(rpc, { workspaceRoot: home })
  const byId = new Map(withoutKnowledge.shortcuts.map((item) => [item.id, item]))
  assert.equal(byId.get('workspace').path, path.resolve(home))
  assert.equal(byId.has('knowledge'), false)

  // A non-existent workspace root is simply not offered.
  const missing = await browse(rpc, { workspaceRoot: path.join(home, 'no-such-workspace') })
  assert.equal(missing.shortcuts.some((item) => item.id === 'workspace'), false)
  assert.equal(missing.shortcuts.some((item) => item.id === 'knowledge'), false)
})

test('fs.browse roots: knowledge shortcut follows the effective knowledge directory', async (t) => {
  const { rpc, home, ws, runtime } = await harness(t)
  const workspace = await runtime.openWorkspace(ws)
  assert.equal(path.resolve(workspace.kstore.dir), path.join(path.resolve(ws), 'session-map-knowledge'))

  // Default knowledge directory: the shortcut IS the real store directory.
  await mkdir(workspace.kstore.dir, { recursive: true })
  let value = await browse(rpc, { workspaceRoot: ws })
  let knowledge = value.shortcuts.find((item) => item.id === 'knowledge')
  assert.equal(knowledge.label, '知识目录')
  assert.equal(knowledge.path, path.resolve(workspace.kstore.dir))

  // A renamed knowledge directory re-points the real store; the shortcut follows.
  const saved = resultOf(await rpc('settings.set', { patch: { knowledgeDir: '我的知识' } }))
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const renamed = path.join(path.resolve(ws), '我的知识')
  assert.equal(path.resolve(workspace.kstore.dir), renamed)
  await mkdir(renamed, { recursive: true })
  value = await browse(rpc, { workspaceRoot: ws })
  knowledge = value.shortcuts.find((item) => item.id === 'knowledge')
  assert.equal(knowledge.path, path.resolve(workspace.kstore.dir))
  assert.equal(knowledge.path, renamed)

  // A workspace the runtime never opened (and that is not allowlisted) still
  // uses the configured directory name instead of the hard-coded default.
  const otherRoot = path.join(home, 'other-workspace')
  await mkdir(path.join(otherRoot, '我的知识'), { recursive: true })
  const other = await browse(rpc, { workspaceRoot: otherRoot })
  const otherKnowledge = other.shortcuts.find((item) => item.id === 'knowledge')
  assert.equal(otherKnowledge.path, path.join(otherRoot, '我的知识'))
})

/* ------------------------------------------------------------------------- *
 * dir mode
 * ------------------------------------------------------------------------- */

test('fs.browse dir: folders first, then .md files (case-insensitive), sizes and parent', async (t) => {
  const { rpc, home } = await harness(t)
  const target = path.join(home, 'browse-fixture')
  for (const name of ['alpha', 'Beta', 'gamma']) await mkdir(path.join(target, name), { recursive: true })
  const bodies = {
    'README.md': '# readme\n',
    'a.md': '# a\n\n正文。\n',
    'Z.MD': '# zed\n',
    'notes.markdown': 'not markdown\n',
    'plain.txt': 'plain\n',
    'sub.MD': '# sub\n',
  }
  for (const [name, text] of Object.entries(bodies)) {
    await writeFile(path.join(target, name), text, 'utf8')
  }

  const value = await browse(rpc, { path: target })
  assert.equal(value.mode, 'dir')
  assert.equal(value.path, path.resolve(target))
  assert.equal(value.parent, path.dirname(path.resolve(target)))
  assert.deepEqual(value.roots, [])
  assert.equal(value.truncated, false)
  // 3 folders + 6 files were traversed as Dirents; non-md files stay unlisted.
  assert.equal(value.scanned, 9)

  assert.deepEqual(value.entries.map((entry) => entry.name), [
    'alpha',
    'Beta',
    'gamma',
    'a.md',
    'README.md',
    'sub.MD',
    'Z.MD',
  ])
  assert.deepEqual(value.entries.map((entry) => entry.kind), [
    'dir',
    'dir',
    'dir',
    'file',
    'file',
    'file',
    'file',
  ])

  for (const entry of value.entries.slice(0, 3)) {
    assert.deepEqual(Object.keys(entry).sort(), ['kind', 'name', 'path'])
    assert.equal(entry.path, path.join(path.resolve(target), entry.name))
  }
  for (const entry of value.entries.slice(3)) {
    assert.deepEqual(Object.keys(entry).sort(), ['kind', 'mtimeMs', 'name', 'path', 'size'])
    assert.equal(entry.path, path.join(path.resolve(target), entry.name))
    assert.equal(entry.size, Buffer.byteLength(bodies[entry.name]))
    assert.ok(Number.isFinite(entry.mtimeMs) && entry.mtimeMs > 0)
    assert.match(entry.name, /\.md$/iu)
  }
  // Only folders and Markdown: `.markdown`/`.txt` never leak through.
  for (const entry of value.entries) {
    assert.equal(entry.kind === 'dir' || /\.md$/iu.test(entry.name), true, entry.name)
  }
  assert.equal(value.entries.some((entry) => entry.name === 'notes.markdown'), false)
  assert.equal(value.entries.some((entry) => entry.name === 'plain.txt'), false)

  // `/`-separated input is accepted and normalizes to the same absolute path.
  const slashSpelling = path.resolve(target).replaceAll('\\', '/')
  const viaSlashes = await browse(rpc, { path: slashSpelling })
  assert.equal(viaSlashes.path, path.resolve(target))
  assert.deepEqual(viaSlashes.entries, value.entries)
})

test('fs.browse dir: skips VCS/build/dot directories, system and $-prefixed entries, symlinks', async (t) => {
  const { rpc, home } = await harness(t)
  const target = path.join(home, 'browse-skips')
  for (const name of [
    'node_modules',
    '.git',
    '.svn',
    '.hg',
    '.dsh',
    '.next',
    '.venv',
    '__pycache__',
    '.hidden',
    '$RECYCLE.BIN',
    'System Volume Information',
    'Config.Msi',
    'Recovery',
    'regular',
  ]) {
    await mkdir(path.join(target, name), { recursive: true })
  }
  for (const name of ['$temp.md', '.note.md', 'ok.md', 'ignored.txt']) {
    await writeFile(path.join(target, name), '# content\n', 'utf8')
  }

  // A junction/symlink to a directory that holds a Markdown file must not be
  // followed (Windows reports junctions as symlinks; creation can fail).
  const linkedTarget = path.join(home, 'linked-target')
  await mkdir(linkedTarget, { recursive: true })
  await writeFile(path.join(linkedTarget, 'inside.md'), '# inside\n', 'utf8')
  let junctionCreated = false
  try {
    await symlink(linkedTarget, path.join(target, 'linked'), 'junction')
    junctionCreated = true
  } catch {
    // No privilege for links/junctions in this environment: skip that assertion.
  }

  const value = await browse(rpc, { path: target })
  assert.deepEqual(value.entries.map((entry) => entry.name), ['regular', '.note.md', 'ok.md'])
  assert.deepEqual(value.entries.map((entry) => entry.kind), ['dir', 'file', 'file'])
  assert.equal(value.entries.some((entry) => entry.name === '$temp.md'), false)
  assert.equal(value.entries.some((entry) => entry.name === 'linked'), false)
  if (junctionCreated) {
    assert.equal(value.entries.some((entry) => entry.name === 'linked'), false, 'junction is skipped')
  }
  // A dot-prefixed *file* is not a dot directory: only dot directories are hidden.
  assert.equal(value.entries.some((entry) => entry.name === '.note.md'), true)
})

test('fs.browse dir: caps one directory at MAX_BROWSE_ENTRIES (2000) and reports truncated/scanned', async (t) => {
  const { rpc, home } = await harness(t)
  assert.equal(MAX_BROWSE_ENTRIES, 2000, 'production cap is 2000 entries per directory')

  const target = path.join(home, 'browse-cap')
  await mkdir(target, { recursive: true })
  const names = Array.from(
    { length: MAX_BROWSE_ENTRIES + 1 },
    (_value, index) => `f${String(index).padStart(5, '0')}.md`,
  )
  for (let start = 0; start < names.length; start += 200) {
    await Promise.all(names.slice(start, start + 200).map((name) => writeFile(path.join(target, name), '# x\n', 'utf8')))
  }

  const value = await browse(rpc, { path: target })
  assert.equal(value.truncated, true)
  assert.equal(value.scanned, MAX_BROWSE_ENTRIES + 1)
  assert.equal(value.entries.length, MAX_BROWSE_ENTRIES)
  assert.equal(value.entries[0].name, 'f00000.md')
  assert.equal(value.entries.at(-1).name, 'f01999.md')
  const listed = value.entries.map((entry) => entry.name)
  assert.deepEqual(listed, [...listed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
  for (const entry of value.entries) {
    assert.equal(entry.kind, 'file')
    assert.equal(entry.size, Buffer.byteLength('# x\n'))
    assert.ok(Number.isFinite(entry.mtimeMs))
  }
})

test('fs.browse dir: nested navigation returns the child path and its parent', async (t) => {
  const { rpc, home } = await harness(t)
  const parent = path.join(home, 'browse-nav')
  const child = path.join(parent, 'child')
  await mkdir(child, { recursive: true })
  await writeFile(path.join(parent, 'top.md'), '# top\n', 'utf8')
  await writeFile(path.join(child, 'deep.md'), '# deep\n', 'utf8')

  const parentPage = await browse(rpc, { path: parent })
  assert.deepEqual(parentPage.entries.map((entry) => entry.name), ['child', 'top.md'])
  const childEntry = parentPage.entries.find((entry) => entry.kind === 'dir')
  assert.equal(childEntry.path, child)

  const childPage = await browse(rpc, { path: childEntry.path })
  assert.equal(childPage.mode, 'dir')
  assert.equal(childPage.path, path.resolve(child))
  assert.equal(childPage.parent, path.resolve(parent))
  assert.deepEqual(childPage.entries.map((entry) => entry.name), ['deep.md'])

  // A empty directory still answers with an empty page (the client shows 空).
  const empty = path.join(parent, 'empty')
  await mkdir(empty)
  const emptyPage = await browse(rpc, { path: empty })
  assert.deepEqual(emptyPage.entries, [])
  assert.equal(emptyPage.scanned, 0)
  assert.equal(emptyPage.truncated, false)

  // Drive/filesystem root: no parent above it when the root is readable.
  const rootPath = path.parse(path.resolve(parent)).root
  const rootResponse = resultOf(await rpc('fs.browse', { path: rootPath }))
  if (rootResponse.ok === true) {
    assert.equal(rootResponse.value.mode, 'dir')
    assert.equal(rootResponse.value.path, path.resolve(rootPath))
    assert.equal(rootResponse.value.parent, null)
    assert.deepEqual(rootResponse.value.roots, [])
  } else {
    // Unreadable system root (locked-down machine): only the parent rule is
    // unverifiable, the endpoint still answered with a business error.
    assert.equal(rootResponse.error.code, 'E_FORBIDDEN')
  }
})

/* ------------------------------------------------------------------------- *
 * errors
 * ------------------------------------------------------------------------- */

test('fs.browse: rejects relative/missing/not-a-directory paths', async (t) => {
  const { rpc, home } = await harness(t)
  const filePath = path.join(home, 'a-file.md')
  await writeFile(filePath, '# file\n', 'utf8')

  const relative = await browseError(rpc, { path: 'relative/dir' })
  assert.equal(relative.code, 'E_INVALID')

  const nul = await browseError(rpc, { path: '\u0000bad' })
  assert.equal(nul.code, 'E_INVALID')

  const notString = await browseError(rpc, { path: 42 })
  assert.equal(notString.code, 'E_INVALID')

  const missing = await browseError(rpc, { path: path.join(home, 'does-not-exist') })
  assert.equal(missing.code, 'E_NOT_FOUND')
  assert.equal(typeof missing.details, 'object')

  const file = await browseError(rpc, { path: filePath })
  assert.equal(file.code, 'E_INVALID')
  assert.match(file.message, /not a directory/iu)
})

/* ------------------------------------------------------------------------- *
 * removal of the v1 workspace-search endpoint
 * ------------------------------------------------------------------------- */

test('fs.browse replaces the removed knowledge.candidates endpoint', async (t) => {
  const { rpc, ws } = await harness(t)
  const gone = resultOf(await rpc('knowledge.candidates', { workspaceRoot: ws }))
  assert.equal(gone.ok, false)
  assert.equal(gone.error.code, 'E_NOT_FOUND')
  assert.match(gone.error.message, /unknown endpoint: knowledge\.candidates/u)

  // The replacement answers on the same transport.
  const value = await browse(rpc, { workspaceRoot: ws })
  assert.equal(value.mode, 'roots')
  assert.ok(value.roots.length > 0)
})
