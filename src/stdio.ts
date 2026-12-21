import * as acp from '@agentclientprotocol/sdk'
import { Readable, Writable } from 'node:stream'
import type { Agent } from '@strands-agents/sdk'
import type { AcpBridgeConfig } from './acp-agent.js'
import { createProtocolRouter } from './acp-agent-v2.js'

/**
 * Creates an ACP stdio server that bridges any Strands Agent to the
 * Agent Client Protocol over stdin/stdout (newline-delimited JSON-RPC).
 * A v1 `initialize` is served by the v1 app; a v2 one by the experimental v2 app.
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
  return createProtocolRouter(config).connect(stream)
}
