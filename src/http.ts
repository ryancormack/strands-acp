import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Agent } from '@strands-agents/sdk'
import type { AgentConnectionLifecycle, AgentConnector } from '@agentclientprotocol/sdk'
import { AcpServer, type ConnectionLimits } from '@agentclientprotocol/sdk/experimental/server'
import {
  createNodeHttpHandler,
  type NodeHttpHandlerOptions,
} from '@agentclientprotocol/sdk/experimental/node'
import { releaseAgent, type AcpBridgeConfig, type Principal } from './acp-agent.js'
import { createProtocolRouter } from './acp-agent-v2.js'
import { SessionRegistry } from './session-registry.js'

export type { Principal } from './acp-agent.js'

export interface HttpHandlerOptions extends ConnectionLimits, NodeHttpHandlerOptions {
  /**
   * Identifies the caller. Runs on every request, including the SSE `GET` and
   * the `DELETE` that ends a connection. Return `null` to answer 401.
   *
   * Callers only reach sessions and connections created under the same
   * `Principal.id`.
   */
  authenticate: (request: Request) => Principal | null | undefined | Promise<Principal | null | undefined>
}

export interface AcpHttpHandler {
  /** Fetch-style handler, for runtimes and frameworks built on `Request`/`Response`. */
  fetch(request: Request): Promise<Response>
  /** Handler for `node:http` / `node:http2` compat servers. */
  node(req: IncomingMessage, res: ServerResponse): void
  /**
   * Closes every open ACP connection. Sessions in a registry passed as
   * `config.sessions` stay there; v1 sessions otherwise, and v2 sessions
   * always, end and their agents are shut down.
   */
  close(): Promise<void>
}

/** Every request supplies its own agent, so the server-level default never runs. */
const NO_DEFAULT_AGENT = { createAgent: (): never => { throw new Error('strands-acp: no default agent') } }

/**
 * Routes each request to the `AcpServer` of the caller it authenticates as.
 * Connection ids live in each server's own registry, so one caller's id is
 * unknown (404) on another's. A caller's server is dropped once it has no open
 * connection and no request in flight, so the map tracks active callers only.
 */
class PrincipalRouter extends AcpServer {
  private readonly servers = new Map<string, { server: AcpServer; connections: number; requests: number }>()

  constructor(
    private readonly authenticate: HttpHandlerOptions['authenticate'],
    private readonly limits: ConnectionLimits,
    private readonly appFor: (principal: Principal) => ReturnType<typeof createProtocolRouter>,
  ) {
    // Never serves a request itself; it exists so the SDK's node adapter accepts it.
    super(NO_DEFAULT_AGENT)
  }

  override async handleRequest(request: Request): Promise<Response> {
    const principal = await this.authenticate(request)
    if (!principal) return new Response('Unauthorized', { status: 401 })
    if (typeof principal.id !== 'string' || principal.id === '') {
      throw new TypeError('authenticate must return a Principal with a non-empty string id')
    }

    const id = principal.id
    let entry = this.servers.get(id)
    if (!entry) {
      entry = { server: new AcpServer({ ...this.limits, ...NO_DEFAULT_AGENT }), connections: 0, requests: 0 }
      this.servers.set(id, entry)
    }
    const caller = entry
    const release = () => {
      if (caller.connections === 0 && caller.requests === 0 && this.servers.get(id) === caller) this.servers.delete(id)
    }

    // Only called when this request is an initialize, so each connection gets the claims it opened with.
    const createAgent = (): AgentConnector => ({
      connect: (stream, options) => {
        // The app's type omits `options`, but the server's `deferConnectHandlers` must still reach it.
        const app: AgentConnector = this.appFor(principal)
        const connection = app.connect(stream, options) as AgentConnectionLifecycle
        if (connection.closed) {
          caller.connections++
          const closed = () => {
            caller.connections--
            release()
          }
          void connection.closed.then(closed, closed)
        }
        return connection
      },
    })

    caller.requests++
    try {
      return await caller.server.handleRequest(request, { createAgent })
    } finally {
      caller.requests--
      release()
    }
  }

  override async close(): Promise<void> {
    await Promise.all([...this.servers.values()].map(({ server }) => server.close()))
    this.servers.clear()
    await super.close()
  }
}

/**
 * Serves a Strands agent over ACP Streamable HTTP. Mount the returned handler
 * on your own server at the path clients connect to; TLS, binding and routing
 * stay with you.
 *
 * @example
 * ```ts
 * import { createServer } from 'node:http'
 * import { createHttpHandler } from '@ryancormack/strands-acp/http'
 *
 * const acp = createHttpHandler(createAgent, {
 *   authenticate: (req) => verifyBearer(req.headers.get('authorization')), // { id } or null
 * })
 * createServer((req, res) => (req.url === '/acp' ? acp.node(req, res) : res.writeHead(404).end()))
 *   .listen(8080, '127.0.0.1')
 * ```
 */
export function createHttpHandler(
  config: ((sessionId: string) => Agent) | AcpBridgeConfig,
  options: HttpHandlerOptions,
): AcpHttpHandler {
  if (typeof options?.authenticate !== 'function') {
    throw new TypeError('createHttpHandler requires an authenticate function')
  }
  const { authenticate, maxRequestBodyBytes, ...limits } = options

  const ownsSessions = typeof config === 'function' || !config.sessions
  const sessions = (typeof config === 'function' ? undefined : config.sessions) ?? new SessionRegistry()
  const bridge: AcpBridgeConfig =
    typeof config === 'function' ? { agentFactory: (sessionId) => config(sessionId), sessions } : { ...config, sessions }

  const v2Sessions = new SessionRegistry()
  const router = new PrincipalRouter(authenticate, limits, (principal) =>
    createProtocolRouter(bridge, { principal, v2Sessions }),
  )
  const node = createNodeHttpHandler(router, { maxRequestBodyBytes })

  return {
    fetch: (request) => router.handleRequest(request),
    node,
    close: async () => {
      await router.close()
      // The v2 registry is always the handler's own.
      const registries = ownsSessions ? [sessions, v2Sessions] : [v2Sessions]
      const ended = registries.flatMap((registry) => [...registry.entries()].map(([id, session]) => ({ registry, id, session })))
      for (const { registry, id, session } of ended) {
        session.agent.cancel()
        session.abortController?.abort()
        registry.delete(id)
      }
      await Promise.all(ended.map(({ session }) => releaseAgent(session.agent)))
    },
  }
}
