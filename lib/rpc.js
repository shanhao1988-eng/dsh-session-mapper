/**
 * `/session-map` RPC plumbing for the Host half.
 *
 * Why not `ctx.connection.rpc.handle`? That helper registers its route from the
 * Connection service's own fiber, which does not carry the `webServer` inject in
 * this DSH build, so it throws `cannot get property "webServer" without inject`.
 * The supported equivalent is to register the prefix route ourselves on
 * `webServer`, let WebServer admit it (routes default to `auth: 'required'` and the
 * handler receives the admitted Peer), then answer with the standard
 * `{type:'server-response', rpcId, result}` envelope that
 * `ctx.connection.rpc.call` validates.
 *
 * DSH >= 0.2.2-rc.2 performs admission before dispatch and passes the Peer as the
 * handler's third argument (`docs/architecture.md#compatibility`).
 * On those builds a second `connection.admit(req)` call is a duplicate admission and
 * is refused (HTTP 403) — so the handler must use the Peer it was given. Older
 * builds pass nothing and keep the `connection.admit(req)` fallback.
 *
 * `dispatch` receives `(endpoint, payload, context)` where context has
 * `{ signal, peer }`, and must return a `{ok:true,value}` / `{ok:false,error}`
 * envelope. Throwing is answered with `E_INTERNAL`, never a transport 500.
 */

export const CHANNEL = '/session-map'
const MAX_BODY_BYTES = 8 * 1024 * 1024

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { code: 'E_INVALID' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text === '' ? undefined : JSON.parse(text))
      } catch {
        reject(Object.assign(new Error('body is not JSON'), { code: 'E_INVALID' }))
      }
    })
    req.on('error', reject)
  })
}

function writeJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function failEnvelope(code, message, details = {}) {
  return { ok: false, error: { code, message, details } }
}

/**
 * Register the plugin RPC channel.
 * @param ctx - plugin context that can inject `connection` + `webServer`.
 * @param {(endpoint: string, payload: unknown, context: {signal?: AbortSignal, peer?: unknown}) => Promise<{ok:boolean}>} dispatch
 * @returns the route disposer (also owned by the plugin fiber via ctx.effect).
 */
export function registerSessionMapRpc(ctx, dispatch) {
  return ctx.inject(['connection', 'webServer'], (rpcCtx) => {
    const connection = rpcCtx.connection
    const webServer = rpcCtx.webServer
    const route = {
      kind: 'prefix',
      path: CHANNEL,
      /**
       * @param {import('node:http').IncomingMessage} req
       * @param {import('node:http').ServerResponse} res
       * @param {unknown} [admittedPeer] Peer WebServer admitted for this route
       *   (DSH >= 0.2.2-rc.2); absent on older builds.
       */
      handler: async (req, res, admittedPeer) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { 'content-type': 'text/plain', allow: 'POST' })
          res.end('method not allowed')
          return
        }
        let peer = admittedPeer
        if (peer === undefined) {
          // Pre-0.2.2-rc.2 fallback: the route was dispatched without admission.
          let admission
          try {
            admission = connection.admit(req)
          } catch {
            res.writeHead(403, { 'content-type': 'text/plain' })
            res.end('forbidden')
            return
          }
          if (!admission || admission.peer === undefined) {
            res.writeHead(admission?.rejection ?? 401, { 'content-type': 'text/plain' })
            res.end(String(admission?.rejection ?? 401))
            return
          }
          peer = admission.peer
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const endpoint = url.pathname.slice(CHANNEL.length + 1)
        const controller = new AbortController()
        res.on('close', () => controller.abort())
        let body
        try {
          body = await readJsonBody(req)
        } catch (error) {
          writeJson(res, 400, {
            type: 'server-response',
            rpcId: 'invalid',
            result: failEnvelope('E_INVALID', error instanceof Error ? error.message : String(error)),
          })
          return
        }
        if (
          body === null ||
          typeof body !== 'object' ||
          body.type !== 'client-request' ||
          typeof body.rpcId !== 'string' ||
          typeof body.method !== 'string'
        ) {
          writeJson(res, 400, {
            type: 'server-response',
            rpcId: typeof body?.rpcId === 'string' ? body.rpcId : 'invalid',
            result: failEnvelope('E_INVALID', 'invalid client-request envelope'),
          })
          return
        }
        if (body.method !== endpoint) {
          writeJson(res, 200, {
            type: 'server-response',
            rpcId: body.rpcId,
            result: failEnvelope('E_INVALID', `method ${JSON.stringify(body.method)} does not match endpoint ${JSON.stringify(endpoint)}`),
          })
          return
        }
        let result
        try {
          result = await dispatch(endpoint, body.payload, { signal: controller.signal, peer })
        } catch (error) {
          console.warn(`[dsh-session-mapper] rpc ${endpoint} failed:`, error)
          result = failEnvelope('E_INTERNAL', error instanceof Error ? error.message : String(error))
        }
        if (result === undefined) result = failEnvelope('E_INTERNAL', `no result for ${endpoint}`)
        writeJson(res, 200, { type: 'server-response', rpcId: body.rpcId, result })
        return undefined
      },
    }
    return rpcCtx.effect(() => webServer.register(route), 'dsh-session-mapper: /session-map rpc route')
  })
}
