import * as acp from '@agentclientprotocol/sdk'
import { Readable, Writable } from 'node:stream'
import type { Agent } from '@strands-agents/sdk'
import { endSessions, type AcpBridgeConfig } from './acp-agent.js'
import { createProtocolRouter } from './acp-agent-v2.js'
import { SessionRegistry } from './session-registry.js'

/**
 * Creates an ACP stdio server that bridges any Strands Agent to the
 * Agent Client Protocol over stdin/stdout (newline-delimited JSON-RPC).
 * A v1 `initialize` is served by the v1 app; a v2 one by the experimental v2 app.
 *
 * When stdin closes, the connection's sessions end and their agents are shut
 * down. v1 sessions in a `config.sessions` registry stay in place; v2 sessions
 * always end.
 *
 * @param config - Either a simple factory function that returns a new Strands Agent
 *                 instance for each ACP session, or an AcpBridgeConfig object with
 *                 additional options like custom capabilities.
 *
 * @example
 * ```ts
 * import { createStdioServer } from 'strands-acp'
 * import { createAgent } from './my-agent.js'
 *
 * // Simple factory
 * createStdioServer(createAgent)
 *
 * // Config-based
 * createStdioServer({
 *   agentFactory: (sessionId, sessionParams) => createAgent(sessionId, sessionParams),
 *   capabilities: { promptCapabilities: { image: true } },
 * })
 * ```
 */
export function createStdioServer(config: ((sessionId: string) => Agent) | AcpBridgeConfig) {
  const input = Writable.toWeb(process.stdout)
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
  const stream = acp.ndJsonStream(input, output)
  const ownsSessions = typeof config === 'function' || !config.sessions
  const sessions = (typeof config === 'function' ? undefined : config.sessions) ?? new SessionRegistry()
  const bridge: AcpBridgeConfig =
    typeof config === 'function' ? { agentFactory: (sessionId) => config(sessionId), sessions } : { ...config, sessions }
  const v2Sessions = new SessionRegistry()
  const connection = createProtocolRouter(bridge, { v2Sessions }).connect(stream)
  // The router's `closed` resolves once stdin ends, whichever version was negotiated.
  const ended = () => Promise.all([ownsSessions ? endSessions(sessions) : undefined, endSessions(v2Sessions)])
  void connection.closed
    .then(ended, ended)
    .catch((err: unknown) => console.error(`strands-acp: ending stdio sessions failed: ${String(err)}`))
  return connection
}
