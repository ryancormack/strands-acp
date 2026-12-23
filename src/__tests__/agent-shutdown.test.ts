import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk'
import type { Agent } from '@strands-agents/sdk'
import { connectClient, type Client } from './support/client.js'
import { createAgentApp, type AcpBridgeConfig } from '../acp-agent.js'
import { createHttpHandler, type AcpHttpHandler } from '../http.js'
import { SessionRegistry } from '../session-registry.js'

const client: Client = {
  async requestPermission() {
    return { outcome: { outcome: 'selected' as const, optionId: 'allow' } }
  },
  async sessionUpdate() {},
}

type MockAgent = Agent & { shutdown: ReturnType<typeof vi.fn>; started: ReturnType<typeof vi.fn> }

function mockAgent(options: { shutdown?: boolean; gate?: Promise<void> } = {}): MockAgent {
  const started = vi.fn()
  const agent = {
    messages: [],
    started,
    stream: async function* () {
      started()
      if (options.gate) await options.gate
      yield {
        type: 'modelStreamUpdateEvent',
        event: { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'hi' } },
      }
      return { stopReason: 'endTurn' }
    },
    cancel: vi.fn(),
  } as Record<string, unknown>
  if (options.shutdown !== false) agent.shutdown = vi.fn(async () => {})
  return agent as unknown as MockAgent
}

async function connect(config: ((sessionId: string) => Agent) | AcpBridgeConfig) {
  const clientToAgent = new TransformStream()
  const agentToClient = new TransformStream()
  const conn = connectClient(client, ndJsonStream(clientToAgent.writable, agentToClient.readable))
  createAgentApp(config).connect(ndJsonStream(agentToClient.writable, clientToAgent.readable))
  await conn.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
  return conn
}

const prompt = (sessionId: string) => ({ sessionId, prompt: [{ type: 'text' as const, text: 'hi' }] })

describe('agent shutdown', () => {
  it('shuts the agent down once when its session closes, and leaves live sessions alone', async () => {
    const agents: MockAgent[] = []
    const conn = await connect(() => agents[agents.push(mockAgent()) - 1]!)
    const closing = await conn.newSession({ cwd: '/p', mcpServers: [] })
    const live = await conn.newSession({ cwd: '/p', mcpServers: [] })
    await conn.prompt(prompt(closing.sessionId))

    await conn.closeSession({ sessionId: closing.sessionId })

    expect(agents[0]!.shutdown).toHaveBeenCalledOnce()
    expect(agents[1]!.shutdown).not.toHaveBeenCalled()
    await expect(conn.prompt(prompt(live.sessionId))).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('waits for a running turn to end before shutting the agent down', async () => {
    let open!: () => void
    const agent = mockAgent({ gate: new Promise<void>((resolve) => (open = resolve)) })
    const conn = await connect(() => agent)
    const { sessionId } = await conn.newSession({ cwd: '/p', mcpServers: [] })

    const turn = conn.prompt(prompt(sessionId))
    await vi.waitFor(() => expect(agent.started).toHaveBeenCalled())
    await conn.closeSession({ sessionId })
    expect(agent.cancel).toHaveBeenCalled()
    expect(agent.shutdown).not.toHaveBeenCalled()

    open()
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
    await vi.waitFor(() => expect(agent.shutdown).toHaveBeenCalledOnce())
  })

  it('shuts down the agent a resume replaces', async () => {
    const agents: MockAgent[] = []
    const conn = await connect(() => agents[agents.push(mockAgent()) - 1]!)
    const { sessionId } = await conn.newSession({ cwd: '/p', mcpServers: [] })

    await conn.resumeSession({ sessionId, cwd: '/p' })

    expect(agents).toHaveLength(2)
    expect(agents[0]!.shutdown).toHaveBeenCalledOnce()
    expect(agents[1]!.shutdown).not.toHaveBeenCalled()
  })

  it('shuts down the live agent a load replaces', async () => {
    const agents: MockAgent[] = []
    const conn = await connect(() => agents[agents.push(mockAgent()) - 1]!)
    const { sessionId } = await conn.newSession({ cwd: '/p', mcpServers: [] })

    await conn.loadSession({ sessionId, cwd: '/p', mcpServers: [] })

    expect(agents[0]!.shutdown).toHaveBeenCalledOnce()
    expect(agents[1]!.shutdown).not.toHaveBeenCalled()
  })

  it('does not shut down an agent the factory hands back again', async () => {
    const agent = mockAgent()
    const conn = await connect(() => agent)
    const { sessionId } = await conn.newSession({ cwd: '/p', mcpServers: [] })

    await conn.resumeSession({ sessionId, cwd: '/p' })

    expect(agent.shutdown).not.toHaveBeenCalled()
  })

  it('works with agents that predate shutdown()', async () => {
    const conn = await connect(() => mockAgent({ shutdown: false }))
    const { sessionId } = await conn.newSession({ cwd: '/p', mcpServers: [] })
    await expect(conn.prompt(prompt(sessionId))).resolves.toMatchObject({ stopReason: 'end_turn' })
    await conn.resumeSession({ sessionId, cwd: '/p' })

    await expect(conn.closeSession({ sessionId })).resolves.toEqual({})
  })

  it('logs a failed shutdown to stderr and still closes the session', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const agent = mockAgent()
    agent.shutdown.mockRejectedValue(new Error('mcp gone'))
    const conn = await connect(() => agent)
    const { sessionId } = await conn.newSession({ cwd: '/p', mcpServers: [] })

    await expect(conn.closeSession({ sessionId })).resolves.toEqual({})

    expect(error).toHaveBeenCalledWith(expect.stringContaining('mcp gone'))
    await expect(conn.prompt(prompt(sessionId))).rejects.toThrow()
    error.mockRestore()
  })
})

describe('HTTP handler agent shutdown', () => {
  let handler: AcpHttpHandler | undefined

  afterEach(async () => {
    await handler?.close()
    handler = undefined
  })

  async function post(body: unknown, connectionId?: string): Promise<Response> {
    return handler!.fetch(
      new Request('http://localhost/acp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'alice',
          ...(connectionId ? { 'acp-connection-id': connectionId } : {}),
        },
        body: JSON.stringify(body),
      }),
    )
  }

  async function openSession(): Promise<string> {
    const init = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} },
    })
    const connectionId = init.headers.get('acp-connection-id')!
    await post({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/p', mcpServers: [] } }, connectionId)
    const response = await handler!.fetch(
      new Request('http://localhost/acp', {
        method: 'DELETE',
        headers: { authorization: 'alice', 'acp-connection-id': connectionId },
      }),
    )
    expect(response.ok).toBe(true)
    return connectionId
  }

  const authenticate = (request: Request) => ({ id: request.headers.get('authorization')! })

  it('keeps the agent of a session whose caller disconnected, then shuts it down on close()', async () => {
    const agents: MockAgent[] = []
    handler = createHttpHandler(() => agents[agents.push(mockAgent()) - 1]!, { authenticate })
    await openSession()
    await vi.waitFor(() => expect(agents).toHaveLength(1))
    expect(agents[0]!.shutdown).not.toHaveBeenCalled()

    await handler.close()
    handler = undefined

    expect(agents[0]!.shutdown).toHaveBeenCalledOnce()
  })

  it('leaves sessions in a registry the caller supplied running on close()', async () => {
    const agents: MockAgent[] = []
    const sessions = new SessionRegistry()
    handler = createHttpHandler(
      { agentFactory: () => agents[agents.push(mockAgent()) - 1]!, sessions },
      { authenticate },
    )
    await openSession()
    await vi.waitFor(() => expect(sessions.size).toBe(1))

    await handler.close()
    handler = undefined

    expect(sessions.size).toBe(1)
    expect(agents[0]!.shutdown).not.toHaveBeenCalled()
  })
})
