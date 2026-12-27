import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { parseArgs, parseLaunchUrl } from '../scripts/smoke-dsh.mjs'

test('smoke-dsh: parseLaunchUrl finds the tokenized loopback URL in launcher output', () => {
  const output = [
    '[dsh-session-mapper] host runtime ready',
    'dsh web: http://127.0.0.1:58848/?token=abc_DEF-123',
    'later log lines',
  ].join('\n')
  assert.equal(parseLaunchUrl(output), 'http://127.0.0.1:58848/?token=abc_DEF-123')
  assert.equal(parseLaunchUrl('no url here'), undefined)
  assert.equal(parseLaunchUrl('http://127.0.0.1:58848/'), undefined)
})

test('smoke-dsh: parseArgs defaults and overrides', () => {
  const defaults = parseArgs([])
  assert.equal(defaults.timeoutMs, 120000)
  assert.equal(defaults.keep, false)
  assert.equal(defaults.verbose, false)
  assert.equal(defaults.help, false)
  assert.ok(path.isAbsolute(defaults.packageTarget))
  const parsed = parseArgs(['--package', 'candidate.tgz', '--cli', '/opt/dsh', '--timeout', '45000', '--keep', '--verbose'])
  assert.equal(parsed.packageTarget, 'candidate.tgz')
  assert.equal(parsed.cli, '/opt/dsh')
  assert.equal(parsed.timeoutMs, 45000)
  assert.equal(parsed.keep, true)
  assert.equal(parsed.verbose, true)
  assert.equal(parseArgs(['--help']).help, true)
})

test('smoke-dsh: parseArgs rejects unknown or incomplete options', () => {
  assert.throws(() => parseArgs(['--package']), /--package needs a path/u)
  assert.throws(() => parseArgs(['--cli']), /--cli needs a path/u)
  assert.throws(() => parseArgs(['--timeout', 'nope']), /--timeout must be/u)
  assert.throws(() => parseArgs(['--mystery']), /Unknown argument/u)
})
