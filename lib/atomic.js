/**
 * Atomic file replacement with a dependency-free fallback.
 *
 * Prefers `@deepseek-ai/dsh-atomic-write` when the host can resolve it (it is
 * part of the shipped runtime), otherwise uses the same "random temp file in
 * the target directory + rename" recipe. The dynamic import keeps the unit
 * tests runnable with plain Node.
 */

import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'

let resolved = null

/** Resolve the official helper once; `null` when unavailable. */
async function officialAtomicWrite() {
  if (resolved !== null) return resolved
  try {
    const mod = await import('@deepseek-ai/dsh-atomic-write')
    resolved = typeof mod?.writeFileAtomic === 'function' ? mod.writeFileAtomic : false
  } catch {
    resolved = false
  }
  return resolved
}

/** Windows may briefly hold the destination open; retry the rename a bit. */
async function renameWithRetry(temp, target) {
  let delay = 20
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temp, target)
      return
    } catch (error) {
      const code = error?.code
      const transient = process.platform === 'win32' && (code === 'EACCES' || code === 'EBUSY' || code === 'EPERM')
      if (!transient || attempt >= 8) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
      delay = Math.min(delay * 2, 200)
    }
  }
}

/**
 * Replace `target` with `content` in one atomic rename.
 * @param {string} target - final absolute path.
 * @param {string|Uint8Array} content - complete new file content.
 * @param {{mode?: number}} [options] - permission bits for the new inode.
 */
export async function writeFileAtomicCompat(target, content, options = {}) {
  const official = await officialAtomicWrite()
  if (official) return official(target, content, { mode: options.mode ?? 0o644 })
  await mkdir(dirname(target), { recursive: true })
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`
  try {
    // Exclusive create refuses to follow a symlink planted at the temp path.
    const handle = await open(temp, 'wx', options.mode ?? 0o644)
    try {
      await handle.writeFile(content)
    } finally {
      await handle.close()
    }
    await renameWithRetry(temp, target)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Best-effort plain write used for fixtures in tests / for the `.bak` copy
 * where atomicity is not required.
 */
export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
  return dir
}

/** Write a file only when it does not exist yet (used for `.gitignore`). */
export async function writeIfMissing(target, content) {
  await mkdir(dirname(target), { recursive: true })
  try {
    const handle = await open(target, 'wx', 0o644)
    try {
      await handle.writeFile(content)
    } finally {
      await handle.close()
    }
    return true
  } catch (error) {
    if (error?.code === 'EEXIST') return false
    throw error
  }
}

export { writeFile as writeFilePlain }
