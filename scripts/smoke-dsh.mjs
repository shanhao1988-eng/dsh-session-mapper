#!/usr/bin/env node
/**
 * Optional real-DSH smoke test for Session Mapper.
 *
 * It creates a throwaway DSH_HOME, initializes a fresh web profile, installs the
 * package under test, boots DSH Web on an ephemeral loopback port, and checks
 * both halves of the plugin through the local HTTP interface:
 *
 *   - the Host route answers /session-map/ping with a valid RPC envelope;
 *   - the boot payload includes the dsh-session-mapper Client module.
 *
 * No browser, model credentials, real DSH profile, or real session data are
 * used. Requires a local DSH installation (override the launcher with
 * `--cli <path>` or `DSH_CLI`). This is intentionally not part of CI.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_NAME = 'dsh-session-mapper'

const HELP = `Usage: node scripts/smoke-dsh.mjs [options]

Install and boot Session Mapper in a throwaway DSH home and verify:
  - DSH boots a fresh profile from the installed package;
  - Host RPC /session-map/ping returns a valid success envelope;
  - the Client module for ${PLUGIN_NAME} appears in the boot payload.

Options:
  --package <path>   Package directory or .tgz to install (default: repository root)
  --cli <path>       DSH launcher (default: $DSH_CLI, then dsh on PATH)
  --timeout <ms>     Startup timeout (default: 120000)
  --keep             Keep the temporary DSH_HOME on success/failure (for debugging)
  --verbose          Stream DSH stdout/stderr while starting
  --help             Show this help

The test never reads your real DSH_HOME or credentials. Set DSH_CLI when DSH is
installed outside PATH, for example the DeepSeek Harness desktop CLI.`

/** Parse one launch line / output text into the tokenized local URL. */
export function parseLaunchUrl(text) {
  const match = String(text ?? '').match(/https?:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/u)
  return match ? match[0] : undefined
}

/** Parse command-line options. Exported for tests; main() validates paths. */
export function parseArgs(argv) {
  const options = {
    packageTarget: ROOT,
    cli: process.env.DSH_CLI || undefined,
    timeoutMs: 120000,
    keep: false,
    verbose: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--package') {
      options.packageTarget = argv[++index]
      if (!options.packageTarget) throw new Error('--package needs a path')
    } else if (arg === '--cli') {
      options.cli = argv[++index]
      if (!options.cli) throw new Error('--cli needs a path')
    } else if (arg === '--timeout') {
      options.timeoutMs = Number(argv[++index])
      if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new Error('--timeout must be a positive number of milliseconds')
    } else if (arg === '--keep') options.keep = true
    else if (arg === '--verbose') options.verbose = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function findCli(explicit) {
  if (explicit) {
    const resolved = path.resolve(explicit)
    if (!fs.existsSync(resolved)) throw new Error(`DSH launcher not found: ${resolved}`)
    return resolved
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['dsh'], { encoding: 'utf8' })
  const lines = String(probe.stdout ?? '').split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
  const candidate = lines.find((line) => process.platform !== 'win32' || /\.cmd$/iu.test(line)) ?? lines[0]
  if (candidate) return candidate
  throw new Error('Could not find the dsh launcher on PATH. Pass --cli <path> or set DSH_CLI.')
}

/** Quote one argument for a cmd.exe /c command line. */
function quoteForCmd(value) {
  return `"${String(value).replaceAll('"', '\\"')}"`
}

/**
 * Build a platform-specific launcher invocation. Windows .cmd launchers need
 * cmd.exe and an outer quote around the complete command line; POSIX launchers
 * are executed directly.
 */
function launcher(cli, args) {
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `""${cli}" ${args.map(quoteForCmd).join(' ')}"`],
      windowsVerbatimArguments: true,
    }
  }
  return { command: cli, args, windowsVerbatimArguments: false }
}

function runSync(cli, args, { env, timeout = 180000, cwd = ROOT, label = 'dsh' } = {}) {
  const invocation = launcher(cli, args)
  const result = spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8',
    env: env ?? process.env,
    cwd,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  })
  if (result.error) throw new Error(`${label}: ${result.error.message}`)
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/u).slice(-8).join('\n')
    throw new Error(`${label} failed (exit ${String(result.status)})${detail ? `\n${detail}` : ''}`)
  }
  return result.stdout ?? ''
}

function waitForLaunch(child, getLog, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    let settled = false
    let exitCode
    const onExit = (code) => { exitCode = code }
    child.once('exit', onExit)
    const timer = setInterval(() => {
      if (settled) return
      const url = parseLaunchUrl(getLog())
      if (url) {
        settled = true
        clearInterval(timer)
        child.off('exit', onExit)
        resolve(url)
      } else if (exitCode !== undefined || Date.now() - started > timeoutMs) {
        settled = true
        clearInterval(timer)
        child.off('exit', onExit)
        const tail = getLog().trim().split(/\r?\n/u).slice(-12).join('\n')
        reject(new Error(`DSH did not print a tokenized URL${exitCode !== undefined ? ` (exit ${String(exitCode)})` : ' before the timeout'}${tail ? `\n${tail}` : ''}`))
      }
    }, 250)
  })
}

async function authCookie(tokenUrl) {
  const response = await fetch(tokenUrl, { redirect: 'manual' })
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean)
  const cookie = setCookies.map((value) => value.split(';', 1)[0]).filter(Boolean).join('; ')
  if (!cookie) throw new Error(`DSH token URL did not set a browser-session cookie (HTTP ${response.status})`)
  return cookie
}

async function verify(baseUrl, cookie, version) {
  const home = await fetch(`${baseUrl}/`, { headers: { cookie } })
  if (!home.ok) throw new Error(`GET / failed with HTTP ${home.status}`)
  const html = await home.text()
  if (!html.includes(PLUGIN_NAME)) throw new Error(`Boot payload does not include ${PLUGIN_NAME}`)

  const rpcId = randomUUID()
  const ping = await fetch(`${baseUrl}/session-map/ping`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ type: 'client-request', rpcId, method: 'ping', payload: {} }),
  })
  if (!ping.ok) throw new Error(`/session-map/ping failed with HTTP ${ping.status}`)
  const envelope = await ping.json()
  if (envelope.type !== 'server-response' || envelope.rpcId !== rpcId) throw new Error('Unexpected RPC response envelope')
  if (envelope.result?.ok !== true) throw new Error(`Host ping returned an error envelope: ${JSON.stringify(envelope.result?.error)}`)
  const value = envelope.result.value
  if (!value || typeof value.version !== 'string') throw new Error('Host ping returned no version')
  if (value.version !== version) throw new Error(`Installed package version ${version} differs from Host ping version ${value.version}`)
  assertCapabilities(value.capabilities)
  return { version: value.version, capabilities: value.capabilities }
}

function assertCapabilities(capabilities) {
  if (!capabilities || typeof capabilities !== 'object') throw new Error('Host ping returned no capabilities')
  for (const key of ['host', 'llm', 'sessionQuery', 'workspaceRegistry']) {
    if (typeof capabilities[key] !== 'boolean') throw new Error(`Host ping capability ${key} is not boolean`)
  }
}

async function readInstalledVersion(profileHome) {
  const manifest = path.join(profileHome, 'profiles', 'smoke', 'node_modules', PLUGIN_NAME, 'package.json')
  try {
    return JSON.parse(await fsp.readFile(manifest, 'utf8')).version
  } catch {
    // The package may be linked by another profile manager layout; fall back to
    // the source package version and let the Host ping compare it.
    return JSON.parse(await fsp.readFile(path.join(ROOT, 'package.json'), 'utf8')).version
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(HELP)
    return
  }
  const cli = findCli(options.cli)
  const pkgTarget = path.resolve(options.packageTarget)
  if (!fs.existsSync(pkgTarget)) throw new Error(`Package not found: ${pkgTarget}`)
  const dshVersion = (runSync(cli, ['--version'], { label: 'dsh --version' }) || '').trim().split(/\r?\n/u)[0]
  console.log(`DSH CLI: ${cli}`)
  console.log(`DSH version: ${dshVersion}`)
  console.log(`Package under test: ${pkgTarget}`)

  const tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsm-smoke-'))
  const workspace = path.join(tempHome, 'workspace')
  await fsp.mkdir(workspace, { recursive: true })
  const env = { ...process.env, DSH_HOME: tempHome, NO_COLOR: '1' }
  const profile = 'smoke'
  let child
  let serverOutput = ''
  try {
    runSync(cli, ['--profile', profile, '--from-default-profile', 'web', '--dump-config'], { env, label: 'DSH profile initialization' })
    console.log('✓ Fresh web profile initialized (DSH_HOME is temporary)')
    const installOutput = runSync(cli, ['plugin', '--profile', profile, 'add', pkgTarget], { env, label: 'DSH plugin install' })
    const installed = installOutput.split(/\r?\n/u).find((line) => line.includes(PLUGIN_NAME))?.trim()
    console.log(`✓ Package installed${installed ? ` (${installed})` : ''}`)

    const invocation = launcher(cli, ['--profile', profile, '--port', '0', '--no-open', '--host', '127.0.0.1'])
    child = spawn(invocation.command, invocation.args, {
      cwd: workspace,
      env,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const collect = (chunk) => {
      const text = chunk.toString()
      serverOutput = (serverOutput + text).slice(-200000)
      if (options.verbose) process.stderr.write(text)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const tokenUrl = await waitForLaunch(child, () => serverOutput, options.timeoutMs)
    const url = new URL(tokenUrl)
    const baseUrl = `${url.protocol}//${url.host}`
    console.log(`✓ DSH Web is listening at ${baseUrl}`)

    const cookie = await authCookie(tokenUrl)
    const version = await readInstalledVersion(tempHome)
    const result = await verify(baseUrl, cookie, version)
    console.log(`✓ Boot payload includes the ${PLUGIN_NAME} Client module`)
    console.log(`✓ Host /session-map/ping → version ${result.version}, capabilities ${JSON.stringify(result.capabilities)}`)
    console.log('Smoke passed.')
  } catch (error) {
    console.error(`Smoke failed: ${error instanceof Error ? error.message : String(error)}`)
    if (serverOutput.trim()) {
      console.error('--- DSH output (tail) ---')
      console.error(serverOutput.trim().split(/\r?\n/u).slice(-20).join('\n'))
    }
    process.exitCode = 1
  } finally {
    if (child && child.exitCode === null) {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      } else {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        await new Promise((resolve) => setTimeout(resolve, 500))
        if (child.exitCode === null) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
      }
    }
    if (options.keep) {
      console.log(`Kept temporary DSH_HOME: ${tempHome}`)
    } else {
      try {
        await fsp.rm(tempHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
      } catch {
        // A lingering process or Windows file lock should not hide the test result.
        console.log(`Note: could not remove temporary DSH_HOME: ${tempHome}`)
      }
    }
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`Smoke failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
