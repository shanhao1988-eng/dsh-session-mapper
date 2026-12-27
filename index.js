/**
 * dsh-session-mapper · Host half entry.
 *
 * Exposes the RPC surface: an endpoint table delegating to
 * `SessionMapRuntime`, the admitted-peer trust gate, and the business-error
 * envelope mapping. Transport plumbing lives in `lib/rpc.js`, the actual
 * feature modules in `lib/{paths,sidecar,settings,knowledge,indexer,summarizer,map,runtime}.js`.
 *
 * RPC registration goes through `registerSessionMapRpc`: `connection.rpc.handle`
 * needs a webServer injection that is not present on this plugin fiber.
 */

import { registerSessionMapRpc } from './lib/rpc.js'
import { SessionMapRuntime } from './lib/runtime.js'
import { AppError } from './lib/errors.js'

export const inject = ['connection']

/** Success envelope understood by the Connection RPC client. */
function ok(value) {
  return { ok: true, value }
}

/** Failure envelope; `details` is mandatory and always a plain object. */
function fail(code, message, details = {}) {
  return { ok: false, error: { code, message, details } }
}

/**
 * Trust gate for plugin RPC.
 *
 * `lib/rpc.js` admits every request through `connection.admit(req)`, which
 * enforces the Host/Origin fence plus either the browser-session cookie or a
 * valid API operator credential. That admission IS the trust boundary.
 *
 * Principal labels are not portable across DSH builds/deployments:
 *  - 0.2.1-rc.x browser peers: `{ kind: 'owner' }`
 *  - older web deployments (seen on 0.2.0-rc.2, accessed from a browser):
 *    the admitted peer carries another label — v0.6.1's allow-list then
 *    rejected the whole channel with `E_FORBIDDEN`, and v0.6.0 rejected
 *    anything that was not `owner`.
 *
 * v0.6.2 therefore accepts any admitted peer. The transport layer still answers
 * 401/403 for requests that fail admission, so unauthenticated callers never
 * reach this point.
 */
function isTrustedPeer(peer) {
  return peer !== undefined && peer !== null
}

export function apply(ctx, config = {}) {
  const runtime = new SessionMapRuntime(ctx, config ?? {})

  /** endpoint -> implementation returning `{ok:true,value}` (throws AppError). */
  const handlers = {
    ping(_payload, context) {
      const value = runtime.pingValue()
      // Expose the admitted peer label: deployments differ (see isTrustedPeer).
      const peerKind = context?.peer?.principal?.kind
      if (peerKind !== undefined) value.peerKind = peerKind
      return ok(value)
    },
    'map.load': async (payload) => ok(await runtime.mapLoad(payload)),
    'map.delta': async (payload) => ok(await runtime.mapDelta(payload)),
    'map.saveLayout': async (payload) => ok(await runtime.mapSaveLayout(payload)),
    'map.resetLayout': async (payload) => ok(await runtime.mapResetLayout(payload)),
    // Recorded fork lineage for plugin-performed forks (platform 0.2.2 dropped
    // the native `parentSession`; docs/architecture.md#compatibility).
    'map.recordForkParent': async (payload) => ok(await runtime.mapRecordForkParent(payload)),
    'map.forgetForkParent': async (payload) => ok(await runtime.mapForgetForkParent(payload)),
    // Unread sessions (docs/reference.md§8A.2, docs/usage.md#status-waiting-and-unread).
    'map.markRead': async (payload) => ok(await runtime.mapMarkRead(payload)),
    'map.markUnread': async (payload) => ok(await runtime.mapMarkUnread(payload)),
    'map.markAllRead': async (payload) => ok(await runtime.mapMarkAllRead(payload)),
    // Read-only per-workspace unread snapshots for the toolbar workspace dropdown.
    'map.unreadStates': async (payload) => ok(await runtime.mapUnreadStates(payload)),
    'index.refresh': async (payload) => ok(await runtime.indexRefresh(payload)),
    'index.status': async (payload) => ok(await runtime.indexStatus(payload)),
    'knowledge.generate': async (payload, context) => ok(await runtime.knowledgeGenerate(payload, context)),
    'knowledge.save': async (payload) => ok(await runtime.knowledgeSave(payload)),
    // UX v2 spec §2: adopt a workspace Markdown file as a knowledge document.
    'knowledge.adopt': async (payload) => ok(await runtime.knowledgeAdopt(payload)),
    // Canvas v2 §2.1: explorer-style picker (roots or one absolute directory).
    'fs.browse': async (payload) => ok(await runtime.fsBrowse(payload)),
    'knowledge.read': async (payload) => ok(await runtime.knowledgeRead(payload)),
    'knowledge.update': async (payload) => ok(await runtime.knowledgeUpdate(payload)),
    'knowledge.delete': async (payload) => ok(await runtime.knowledgeDelete(payload)),
    'knowledge.search': async (payload) => ok(await runtime.knowledgeSearch(payload)),
    // Read-only metadata listing for the `@` mention menu (docs/usage.md#mention-knowledge-in-chat).
    'knowledge.list': async (payload) => ok(await runtime.knowledgeList(payload)),
    'settings.get': async () => ok(await runtime.settingsGet()),
    'settings.set': async (payload) => ok(await runtime.settingsSet(payload)),
    // Child-title design (docs/usage.md#fork-titles-and-lineage): phase-A registration
    // and the pending-title debug/acceptance surface. The phase-B auto title is
    // driven by the native `session/event` listener, not by an RPC.
    'fork.childCreated': async (payload) => ok(await runtime.forkChildCreated(payload)),
    'title.pending': async (payload) => ok(await runtime.titlePending(payload)),
  }

  let reportedPeerKind = false
  const dispatch = async (endpoint, payload, context = {}) => {
    if (!isTrustedPeer(context.peer)) {
      const principalKind = context.peer?.principal?.kind ?? null
      console.warn(`[dsh-session-mapper] rpc rejected: no admitted peer (principal=${String(principalKind)})`)
      return fail('E_FORBIDDEN', 'admitted peer required', { principalKind })
    }
    // One diagnostic line per process: what does this DSH build call the peer?
    if (!reportedPeerKind) {
      reportedPeerKind = true
      const kind = context.peer?.principal?.kind
      console.info(`[dsh-session-mapper] rpc peer principal kind=${String(kind)} version=${runtime.pingValue().version} (accepted)`)
    }
    const handler = handlers[endpoint]
    if (handler === undefined) return fail('E_NOT_FOUND', `unknown endpoint: ${endpoint}`)
    try {
      return await handler(payload ?? {}, context)
    } catch (error) {
      if (error instanceof AppError) return fail(error.code, error.message, error.details ?? {})
      // Never let a handler failure escape as a transport 500: return a business envelope.
      console.warn(`[dsh-session-mapper] rpc ${endpoint} failed:`, error)
      return fail('E_INTERNAL', error instanceof Error ? error.message : String(error))
    }
  }

  registerSessionMapRpc(ctx, dispatch)
  runtime.attach()

  try {
  ctx.effect(() => () => runtime.dispose(), 'dsh-session-mapper: dispose host runtime')
  } catch (error) {
    console.warn('[dsh-session-mapper] could not register dispose effect:', error instanceof Error ? error.message : error)
  }
  // Exposed for tests/verification: lets a harness await the runtime teardown
  // (flush pending sidecar writes) before removing its temp HOME.
  return runtime
}
