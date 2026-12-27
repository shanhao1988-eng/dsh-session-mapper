/**
 * Plugin-wide settings stored in `$DSH_HOME/session-map/settings.json`
 * (design §3.1, §4.3). Settings are shared across workspaces and merged onto
 * this module's defaults; unknown keys are preserved but ignored.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeFileAtomicCompat, ensureDir } from './atomic.js'
import { AppError, ERROR_CODES } from './errors.js'
import { isPlainObject } from './util.js'
import { normalizeKnowledgeDirName } from './paths.js'

/** Frozen defaults from the frozen contract (§2, `settings.*`). */
export const DEFAULT_SETTINGS = Object.freeze({
  sidebarMode: 'tree',
  showArchived: true,
  showSubagent: false,
  knowledgeDir: 'session-map-knowledge',
  // Child-title design (docs/usage.md#fork-titles-and-lineage): phase-A template and
  // the phase-B toggle. `{time}` = local `YYYY-MM-DD HH:mm`.
  childTitleTemplate: '{parent}的子会话 {time}',
  autoTitleFromFirstMessage: true,
})

/** Settings accepted by `settings.set` (each entry validates one value). */
const VALIDATORS = {
  sidebarMode(value) {
    if (value !== 'tree' && value !== 'native') {
      throw new AppError(ERROR_CODES.INVALID, 'settings.sidebarMode must be "tree" or "native"')
    }
    return value
  },
  showArchived(value) {
    if (typeof value !== 'boolean') throw new AppError(ERROR_CODES.INVALID, 'settings.showArchived must be a boolean')
    return value
  },
  showSubagent(value) {
    if (typeof value !== 'boolean') throw new AppError(ERROR_CODES.INVALID, 'settings.showSubagent must be a boolean')
    return value
  },
  knowledgeDir(value) {
    return normalizeKnowledgeDirName(value)
  },
  childTitleTemplate(value) {
    // Stored verbatim (the titler validates on use and falls back to the
    // default for an illegal template, design §2 §3); only the shape and the
    // length are bounded here so a malformed payload cannot bloat the file.
    if (typeof value !== 'string') throw new AppError(ERROR_CODES.INVALID, 'settings.childTitleTemplate must be a string')
    if (value.length > 300) throw new AppError(ERROR_CODES.INVALID, 'settings.childTitleTemplate is too long (max 300)')
    return value
  },
  autoTitleFromFirstMessage(value) {
    if (typeof value !== 'boolean') {
      throw new AppError(ERROR_CODES.INVALID, 'settings.autoTitleFromFirstMessage must be a boolean')
    }
    return value
  },
}

/**
 * Merge a patch onto settings with validation.
 * @param {Record<string, unknown>} base
 * @param {Record<string, unknown>} patch
 * @returns {Record<string, unknown>} a new settings object
 */
export function mergeSettings(base, patch) {
  if (!isPlainObject(patch)) throw new AppError(ERROR_CODES.INVALID, 'settings patch must be an object')
  const next = { ...DEFAULT_SETTINGS, ...base }
  for (const [key, value] of Object.entries(patch)) {
    const validator = VALIDATORS[key]
    if (!validator) continue // forward-compatible: ignore unknown keys
    next[key] = validator(value)
  }
  return next
}

/** Validate a whole settings object read from disk (never throws). */
export function normalizeSettings(value) {
  const next = { ...DEFAULT_SETTINGS }
  if (!isPlainObject(value)) return next
  for (const [key, validator] of Object.entries(VALIDATORS)) {
    if (value[key] === undefined) continue
    try {
      next[key] = validator(value[key])
    } catch {
      // corrupted/legacy value: keep the default
    }
  }
  return next
}

/** Persisted, lazily loaded settings store. */
export class SettingsStore {
  /** @param {string} homeDir - resolved `$DSH_HOME` */
  constructor(homeDir) {
    this.file = path.join(homeDir, 'session-map', 'settings.json')
    this.settings = { ...DEFAULT_SETTINGS }
    this.loaded = undefined
    this.saving = Promise.resolve()
  }

  /** Read settings from disk once; missing/corrupt files fall back to defaults. */
  async load() {
    if (this.loaded !== undefined) return this.loaded
    this.loaded = (async () => {
      try {
        const raw = await readFile(this.file, 'utf8')
        this.settings = normalizeSettings(JSON.parse(raw))
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          console.warn('[dsh-session-mapper] settings.json unreadable, using defaults:', error instanceof Error ? error.message : error)
        }
        this.settings = { ...DEFAULT_SETTINGS }
      }
      return this.settings
    })()
    return this.loaded
  }

  /** Current settings snapshot (call `load` first). */
  get() {
    return { ...this.settings }
  }

  /**
   * Validate and persist a patch.
   * @param {Record<string, unknown>} patch
   * @returns {Promise<Record<string, unknown>>} the complete settings
   */
  async set(patch) {
    await this.load()
    const next = mergeSettings(this.settings, patch)
    const changed = JSON.stringify(next) !== JSON.stringify(this.settings)
    this.settings = next
    if (changed) {
      const write = async () => {
        await ensureDir(path.dirname(this.file))
        await writeFileAtomicCompat(this.file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o644 })
      }
      const nextSave = this.saving.then(write, write).catch((error) => {
        console.warn('[dsh-session-mapper] failed to persist settings.json:', error instanceof Error ? error.message : error)
      })
      this.saving = nextSave
      await nextSave
    }
    return this.get()
  }
}
