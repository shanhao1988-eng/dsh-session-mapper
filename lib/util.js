/**
 * dsh-session-mapper · tiny shared helpers (pure Node, no DSH imports).
 *
 * Kept dependency-free so every other lib module stays unit-testable without
 * booting the harness.
 */

import { createHash, randomBytes } from 'node:crypto'

/** Host half version reported by `ping`. Keep in sync with package.json. */
export const PLUGIN_VERSION = '0.10.10'

/** Sidecar / knowledge frontmatter schema version. */
export const SCHEMA_VERSION = 1

/** Success envelope understood by the Connection RPC client. */
export function ok(value) {
  return { ok: true, value }
}

/**
 * Failure envelope. `details` is part of the wire contract and must always be
 * a plain object (never undefined) or the client schema rejects the response.
 */
export function fail(code, message, details = {}) {
  return { ok: false, error: { code, message, details } }
}

/** Hex sha1 of a string. */
export function sha1(input) {
  return createHash('sha1').update(String(input), 'utf8').digest('hex')
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** Crypto-random base32-style token of `length` characters. */
export function randomBase32(length) {
  const size = Math.max(1, length | 0)
  const bytes = randomBytes(size)
  let out = ''
  for (let i = 0; i < size; i += 1) out += BASE32[bytes[i] & 31]
  return out
}

/** New knowledge document id: `kn_` + 26 random base32 characters. */
export function newKnowledgeId() {
  return `kn_${randomBase32(26)}`
}

/** ISO-8601 timestamp for "now". */
export function nowIso() {
  return new Date().toISOString()
}

/** Promise-based sleep. */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Yield to the event loop so long index batches never starve RPC/UI. */
export function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Plain-object guard (arrays excluded). */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Coerce a value to a finite number, returning `undefined` when impossible.
 * `null`, `''`, and non-numerics are rejected (layout coordinates must be real).
 */
export function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/**
 * Small trailing debouncer with `flush()`/`cancel()` for the layout/reference
 * sidecar (design §3.4: 300 ms debounce, flush on unload).
 */
export class Debouncer {
  /**
   * @param {(args: unknown[]) => unknown} task - invoked with the latest args.
   * @param {number} waitMs - coalescing window.
   * @param {(error: unknown) => void} [onError] - error sink (never throws).
   */
  constructor(task, waitMs, onError = (error) => console.warn('[dsh-session-mapper] debounced task failed:', error)) {
    this.task = task
    this.waitMs = waitMs
    this.onError = onError
    this.timer = undefined
    this.pendingArgs = undefined
    this.running = undefined
  }

  /** Schedule the task, replacing any pending invocation. */
  schedule(...args) {
    this.pendingArgs = args
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.#run()
    }, this.waitMs)
    this.timer.unref?.()
  }

  /** Drop a pending invocation. */
  cancel() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.pendingArgs = undefined
  }

  /** Run the pending invocation immediately (if any) and await completion. */
  async flush() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    await this.#run()
  }

  async #run() {
    if (this.running !== undefined) {
      await this.running
      if (this.pendingArgs === undefined) return
    }
    const args = this.pendingArgs
    if (args === undefined) return
    this.pendingArgs = undefined
    const run = Promise.resolve()
      .then(() => this.task(args))
      .catch((error) => this.onError(error))
    this.running = run
    try {
      await run
    } finally {
      if (this.running === run) this.running = undefined
    }
    // A call made while the task was running gets one more pass, mirroring the
    // design's "latest state wins" debounce semantics.
    if (this.pendingArgs !== undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        void this.#run()
      }, this.waitMs)
      this.timer.unref?.()
    }
  }
}
