/**
 * Typed business errors. The RPC layer converts these to the frozen
 * `{ok:false,error:{code,message,details:{}}}` envelope; anything else becomes
 * `E_INTERNAL` (design §4.3 error-code table).
 */

/** Error codes allowed by the frozen contract (plus a couple internal ones). */
export const ERROR_CODES = Object.freeze({
  WORKSPACE: 'E_WORKSPACE',
  INVALID: 'E_INVALID',
  NOT_FOUND: 'E_NOT_FOUND',
  SOURCE: 'E_SOURCE',
  LLM_UNAVAILABLE: 'E_LLM_UNAVAILABLE',
  BUSY: 'E_BUSY',
  CANCELLED: 'E_CANCELLED',
  FORBIDDEN: 'E_FORBIDDEN',
  INTERNAL: 'E_INTERNAL',
})

export class AppError extends Error {
  /**
   * @param {string} code - one of {@link ERROR_CODES}.
   * @param {string} message - human readable, safe to surface in the UI.
   * @param {Record<string, unknown>} [details] - extra JSON details.
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.details = details
  }
}

/** Throw an `E_INVALID` business error. */
export function invalid(message, details = {}) {
  return new AppError(ERROR_CODES.INVALID, message, details)
}

/** Throw an `E_NOT_FOUND` business error. */
export function notFound(message, details = {}) {
  return new AppError(ERROR_CODES.NOT_FOUND, message, details)
}

/** Throw an `E_WORKSPACE` business error. */
export function workspaceError(message, details = {}) {
  return new AppError(ERROR_CODES.WORKSPACE, message, details)
}

/** Turn any thrown value into an `AppError` (used at module boundaries). */
export function toAppError(error, fallbackCode = ERROR_CODES.INTERNAL) {
  if (error instanceof AppError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new AppError(fallbackCode, message)
}
