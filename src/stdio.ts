import * as acp from '@agentclientprotocol/sdk'
import { Readable, Writable } from 'node:stream'
import type { Agent } from '@strands-agents/sdk'
import { createAgentApp, endSessions, type AcpBridgeConfig } from './acp-agent.js'
import { SessionRegistry } from './session-registry.js'

/**
 * Creates an ACP stdio server that bridges any Strands Agent to the
 * Agent Client Protocol over stdin/stdout (newline-delimited JSON-RPC).
 *
 * When the connection ends (stdin closes or `close()` is called), its sessions
 * end and their agents are shut down. Sessions in a `config.sessions` registry
 * stay in place.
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
export function createStdioServer(
  config: ((sessionId: string) => Agent) | AcpBridgeConfig,
): acp.AgentConnection {
  const input = Writable.toWeb(process.stdout)
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
  const stream = acp.ndJsonStream(input, output)
  const ownsSessions = typeof config === 'function' || !config.sessions
  const sessions = (typeof config === 'function' ? undefined : config.sessions) ?? new SessionRegistry()
  const bridge: AcpBridgeConfig =
    typeof config === 'function' ? { agentFactory: (sessionId) => config(sessionId), sessions } : { ...config, sessions }
  const connection = createAgentApp(bridge).connect(stream)
  if (ownsSessions) {
    const ended = () => endSessions(sessions)
    void connection.closed
      .then(ended, ended)
      .catch((err: unknown) => console.error(`strands-acp: ending stdio sessions failed: ${String(err)}`))
  }
  return connection
}
