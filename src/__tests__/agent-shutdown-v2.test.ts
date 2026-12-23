import { afterEach, describe, expect, it, vi } from 'vitest'
import * as acp from '@agentclientprotocol/sdk'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import type { Agent } from '@strands-agents/sdk'
import { createProtocolRouter } from '../acp-agent-v2.js'
import { createHttpHandler, type AcpHttpHandler } from '../http.js'
import { SessionRegistry } from '../session-registry.js'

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

const isIdle = (u: v2.SessionUpdate) => u.sessionUpdate === 'state_update' && (u as { state: string }).state === 'idle'

async function connect(factory: (sessionId: string) => Agent) {
  const clientToAgent = new TransformStream()
  const agentToClient = new TransformStream()
  createProtocolRouter(factory).connect(acp.ndJsonStream(agentToClient.writable, clientToAgent.readable))
  const updates: v2.SessionUpdate[] = []
  const conn = v2
    .client({ name: 'test-client' })
    .onNotification('session/update', ({ params }) => {
      updates.push(params.update)
    })
    .connect(acp.ndJsonStream(clientToAgent.writable, agentToClient.readable))
  await conn.agent.request('initialize', {
    protocolVersion: v2.PROTOCOL_VERSION,
    info: { name: 'test-client', version: '0.0.0' },
    capabilities: {},
  })
  const newSession = async () => (await conn.agent.request('session/new', { cwd: '/p' })).sessionId
  const prompt = (sessionId: string) =>
    conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] })
  const close = (sessionId: string) => conn.agent.request('session/close', { sessionId })
  return { conn, updates, newSession, prompt, close }
}

describe('v2 agent shutdown', () => {
  it('shuts the agent down once when its session closes, and leaves live sessions alone', async () => {
    const agents: MockAgent[] = []
    const c = await connect(() => agents[agents.push(mockAgent()) - 1]!)
    const closing = await c.newSession()
    const live = await c.newSession()
    await c.prompt(closing)
    await vi.waitFor(() => expect(c.updates.filter(isIdle)).toHaveLength(1))

    await c.close(closing)

    await vi.waitFor(() => expect(agents[0]!.shutdown).toHaveBeenCalledOnce())
    expect(agents[1]!.shutdown).not.toHaveBeenCalled()
    await c.prompt(live)
    await vi.waitFor(() => expect(c.updates.filter(isIdle)).toHaveLength(2))
    expect(c.updates.filter(isIdle)[1]).toMatchObject({ stopReason: 'end_turn' })
  })

  it('waits for a running turn to end before shutting the agent down', async () => {
    let open!: () => void
    const agent = mockAgent({ gate: new Promise<void>((resolve) => (open = resolve)) })
    const c = await connect(() => agent)
    const sessionId = await c.newSession()

    await c.prompt(sessionId)
    await vi.waitFor(() => expect(agent.started).toHaveBeenCalled())
    const closed = c.close(sessionId)
    await vi.waitFor(() => expect(agent.cancel).toHaveBeenCalled())
    expect(agent.shutdown).not.toHaveBeenCalled()

    open()
    await expect(closed).resolves.toEqual({})
    await vi.waitFor(() => expect(agent.shutdown).toHaveBeenCalledOnce())
    expect(c.updates.filter(isIdle)).toEqual([expect.objectContaining({ stopReason: 'cancelled' })])
  })

  it('keeps the agent across a resume, which never replaces it', async () => {
    const agents: MockAgent[] = []
    const c = await connect(() => agents[agents.push(mockAgent()) - 1]!)
    const sessionId = await c.newSession()

    await c.conn.agent.request('session/resume', { sessionId, cwd: '/p' })

    expect(agents).toHaveLength(1)
    expect(agents[0]!.shutdown).not.toHaveBeenCalled()
  })

  it('works with agents that predate shutdown()', async () => {
    const c = await connect(() => mockAgent({ shutdown: false }))
    const sessionId = await c.newSession()
    await c.prompt(sessionId)
    await vi.waitFor(() => expect(c.updates.some(isIdle)).toBe(true))

    await expect(c.close(sessionId)).resolves.toEqual({})
  })

  it('logs a failed shutdown to stderr and still closes the session', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const agent = mockAgent()
    agent.shutdown.mockRejectedValue(new Error('mcp gone'))
    const c = await connect(() => agent)
    const sessionId = await c.newSession()

    await expect(c.close(sessionId)).resolves.toEqual({})

    expect(error).toHaveBeenCalledWith(expect.stringContaining('mcp gone'))
    await expect(c.prompt(sessionId)).rejects.toThrow()
    error.mockRestore()
  })
})

describe('HTTP handler v2 agent shutdown', () => {
  let handler: AcpHttpHandler | undefined

  afterEach(async () => {
    await handler?.close()
    handler = undefined
  })

  async function post(body: unknown, connectionId?: string, sessionId?: string): Promise<Response> {
    return handler!.fetch(
      new Request('http://localhost/acp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'alice',
          ...(connectionId ? { 'acp-connection-id': connectionId } : {}),
          ...(sessionId ? { 'acp-session-id': sessionId } : {}),
        },
        body: JSON.stringify(body),
      }),
    )
  }

  async function openV2Session(): Promise<string> {
    const init = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: v2.PROTOCOL_VERSION, info: { name: 'raw', version: '0' }, capabilities: {} },
    })
    const connectionId = init.headers.get('acp-connection-id')!
    expect(connectionId).toBeTruthy()
    await post({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/p' } }, connectionId)
    return connectionId
  }

  const authenticate = (request: Request) => ({ id: request.headers.get('authorization')! })

  it('shuts down v2 session agents on close()', async () => {
    const agents: MockAgent[] = []
    handler = createHttpHandler(() => agents[agents.push(mockAgent()) - 1]!, { authenticate })
    await openV2Session()
    await vi.waitFor(() => expect(agents).toHaveLength(1))
    expect(agents[0]!.shutdown).not.toHaveBeenCalled()

    await handler.close()
    handler = undefined

    expect(agents[0]!.shutdown).toHaveBeenCalledOnce()
  })

  it('shuts down v2 session agents on close() even when the caller supplied the v1 registry', async () => {
    const agents: MockAgent[] = []
    const sessions = new SessionRegistry()
    handler = createHttpHandler({ agentFactory: () => agents[agents.push(mockAgent()) - 1]!, sessions }, { authenticate })
    await openV2Session()
    await vi.waitFor(() => expect(agents).toHaveLength(1))

    await handler.close()
    handler = undefined

    expect(sessions.size).toBe(0)
    expect(agents[0]!.shutdown).toHaveBeenCalledOnce()
  })

  it('shuts down a v2 agent on close() only after its running turn ends', async () => {
    // The turn cannot report idle once the connection is gone.
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    let open!: () => void
    const agent = mockAgent({ gate: new Promise<void>((resolve) => (open = resolve)) })
    let sessionId: string | undefined
    handler = createHttpHandler((id) => ((sessionId = id), agent), { authenticate })
    const connectionId = await openV2Session()
    await vi.waitFor(() => expect(sessionId).toBeDefined())
    const prompt = { sessionId, prompt: [{ type: 'text', text: 'hi' }] }
    await post({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: prompt }, connectionId, sessionId)
    await vi.waitFor(() => expect(agent.started).toHaveBeenCalled())

    await handler.close()
    handler = undefined
    expect(agent.cancel).toHaveBeenCalled()
    expect(agent.shutdown).not.toHaveBeenCalled()

    open()
    await vi.waitFor(() => expect(agent.shutdown).toHaveBeenCalledOnce())
    stderr.mockRestore()
  })
})
