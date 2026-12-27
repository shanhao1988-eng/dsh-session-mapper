#!/usr/bin/env node
/**
 * manifest-integrity.mjs — pre-flight checks for the plugin package.
 *
 * Why this exists: a UTF-8 BOM written into package.json made the DSH Plugin
 * Manager treat the linked package as unreadable ("包不可用") after a restart,
 * because its manifest reader JSON.parses the file as-is. The DSH loader also
 * rejects mismatched/duplicated version strings only softly, so the plugin could
 * advertise a stale version. Run this before `npm pack` / after hand edits:
 *
 *   node scripts/manifest-integrity.mjs
 *
 * Checks (all fail the process with exit 1):
 *   - no UTF-8 BOM on any shipped text file (JS/JSON/YAML/MD/locale);
 *   - every JSON file parses with a plain `JSON.parse` of the raw UTF-8 text;
 *   - package.json `version` matches client.js `version: '…'` and
 *     lib/util.js PLUGIN_VERSION (no silent version drift);
 *   - `engines.dsh` is a lower-bound-only range (no upper bound);
 *   - cordis.patch.yml inserts the `dsh-session-mapper` row;
 *   - index.js / client.js pass `node --check`;
 *   - the bundle exports the files the manifest promises (index/client/locale/icon).
 *
 * Read-only; no DSH instance required.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const notes = []

const fail = (message) => failures.push(message)
const read = (rel) => fs.readFileSync(path.join(ROOT, rel))
const readText = (rel) => read(rel).toString('utf8')

/** Every text file the package ships or that participates in loading. */
function shippedTextFiles() {
  const files = ['package.json', 'client.js', 'index.js', 'cordis.patch.yml', 'icon.svg', 'README.md']
  for (const dir of ['lib', 'locale']) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      if (entry.isFile()) files.push(path.posix.join(dir, entry.name))
    }
  }
  return files
}

// 1) BOM check -----------------------------------------------------------------
for (const rel of shippedTextFiles()) {
  const bytes = read(rel)
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    fail(`${rel}: starts with a UTF-8 BOM (DSH JSON/manifest readers parse raw text)`)
  }
}

// 2) JSON strict parse ---------------------------------------------------------
for (const rel of ['package.json', 'locale/en.json', 'locale/zh.json']) {
  try {
    JSON.parse(readText(rel))
  } catch (error) {
    fail(`${rel}: JSON.parse failed — ${error.message}`)
  }
}

// 3) version consistency -------------------------------------------------------
const pkg = JSON.parse(readText('package.json'))
const version = String(pkg.version ?? '')
const clientVersion = (readText('client.js').match(/version: '([^']+)'/g) ?? []).map((m) => m.split("'")[1])
const hostVersion = (readText('lib/util.js').match(/PLUGIN_VERSION = '([^']+)'/) ?? [])[1]
if (!version) fail('package.json: missing version')
if (clientVersion.length === 0) fail("client.js: no `version: '…'` found")
for (const value of clientVersion) {
  if (value !== version) fail(`client.js reports version ${value}, package.json is ${version}`)
}
if (hostVersion !== version) fail(`lib/util.js PLUGIN_VERSION is ${hostVersion}, package.json is ${version}`)
notes.push(`version ${version}`)
if (typeof pkg.name !== 'string' || pkg.name === '') {
  fail('package.json: missing name')
} else {
  const clientId = readText('client.js').match(/__ModuleLoader__\.load\(\{\s*id:\s*'([^']+)'/u)?.[1]
  if (clientId !== pkg.name) fail(`client.js ModuleLoader id is ${String(clientId)}, package.json name is ${pkg.name}`)
  const patch = readText('cordis.patch.yml')
  if (!patch.includes(`name: ${pkg.name}`)) fail(`cordis.patch.yml does not name ${pkg.name}`)
}

// 3b) version-range policy: lower bound only, never an upper bound ------------
// An upper bound blocks DSH releases that may need zero plugin changes. Only a
// confirmed incompatible adaptation may raise the lower bound; keep it open.
const dshRange = typeof pkg.engines?.dsh === 'string' ? pkg.engines.dsh.trim() : ''
if (dshRange === '') fail('package.json: engines.dsh is missing')
else if (!dshRange.startsWith('>=')) fail(`package.json engines.dsh must start with ">=" (docs/version-policy.md), got ${JSON.stringify(dshRange)}`)
else if (/</u.test(dshRange)) fail(`package.json engines.dsh must not declare an upper bound (docs/version-policy.md), got ${JSON.stringify(dshRange)}`)
notes.push(`engines.dsh ${dshRange}`)

// 4) bundle patch --------------------------------------------------------------
const patch = readText('cordis.patch.yml')
if (!/insert:/u.test(patch) || !patch.includes(pkg.name)) {
  fail(`cordis.patch.yml: missing the insert row for ${pkg.name}`)
}

// 5) syntax -------------------------------------------------------------------
for (const rel of ['index.js', 'client.js']) {
  const result = spawnSync(process.execPath, ['--check', path.join(ROOT, rel)], { encoding: 'utf8' })
  if (result.status !== 0) fail(`${rel}: node --check failed — ${(result.stderr || '').trim().split('\n')[0]}`)
}

// 6) declared exports exist ----------------------------------------------------
const exports = pkg.exports ?? {}
const declared = [
  ['.', exports['.']],
  ['./client', exports['./client']],
  ['./icon', exports['./icon']],
]
for (const [key, target] of declared) {
  if (typeof target !== 'string') {
    fail(`package.json exports["${key}"] missing`)
    continue
  }
  if (!fs.existsSync(path.join(ROOT, target))) fail(`package.json exports["${key}"] -> ${target} does not exist`)
}
for (const rel of ['locale/en.json', 'locale/zh.json']) {
  if (!fs.existsSync(path.join(ROOT, rel))) fail(`missing ${rel}`)
}
for (const rel of ['LICENSE', 'README.md', 'CHANGELOG.md']) {
  if (!fs.existsSync(path.join(ROOT, rel))) fail(`missing ${rel}`)
}

// 7) the manifest promises the bundle patch file -------------------------------
const bundlePatch = pkg.dsh?.bundle?.patch
if (typeof bundlePatch !== 'string' || !fs.existsSync(path.join(ROOT, bundlePatch))) {
  fail(`package.json dsh.bundle.patch -> ${String(bundlePatch)} does not exist`)
}
const clientEntry = pkg.dsh?.client
if (!clientEntry || clientEntry.platform !== 'web') fail('package.json dsh.client.platform must be "web"')

if (failures.length > 0) {
  console.error(`manifest-integrity: FAIL (${failures.length})`)
  for (const message of failures) console.error(`  - ${message}`)
  process.exit(1)
}
console.log(`manifest-integrity: PASS (${notes.join(', ')}) — no BOM, JSON valid, versions consistent, syntax OK`)
