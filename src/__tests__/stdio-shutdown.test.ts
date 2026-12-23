import { afterEach, describe, expect, it, vi } from 'vitest'
import { Readable, Writable } from 'node:stream'
import { PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import type { Agent } from '@strands-agents/sdk'
import { connectClient, type Client } from './support/client.js'
import { createStdioServer } from '../stdio.js'
import type { AcpBridgeConfig } from '../acp-agent.js'
import { SessionRegistry } from '../session-registry.js'

const client: Client = {
  async requestPermission() {
    return { outcome: { outcome: 'selected' as const, optionId: 'allow' } }
  },
  async sessionUpdate() {},
}

type MockAgent = Agent & { shutdown: ReturnType<typeof vi.fn>; started: ReturnType<typeof vi.fn> }

function mockAgent(gate?: Promise<void>): MockAgent {
  const started = vi.fn()
  return {
    messages: [],
    started,
    stream: async function* () {
      started()
      if (gate) await gate
      yield {
        type: 'modelStreamUpdateEvent',
        event: { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'hi' } },
      }
      return { stopReason: 'endTurn' }
    },
    cancel: vi.fn(),
    shutdown: vi.fn(async () => {}),
  } as unknown as MockAgent
}

/** Starts createStdioServer over in-memory streams standing in for stdin/stdout. */
function start(config: ((sessionId: string) => Agent) | AcpBridgeConfig) {
  let stdinController!: ReadableStreamDefaultController<Uint8Array>
  const stdin = new ReadableStream<Uint8Array>({ start: (controller) => void (stdinController = controller) })
  const toStdin = new WritableStream<Uint8Array>({ write: (chunk) => stdinController.enqueue(chunk) })
  const stdout = new TransformStream<Uint8Array, Uint8Array>()
  vi.spyOn(Readable, 'toWeb').mockReturnValue(stdin as never)
  vi.spyOn(Writable, 'toWeb').mockReturnValue(stdout.writable as never)
  const connection = createStdioServer(config)
  return { connection, clientStream: ndJsonStream(toStdin, stdout.readable), endStdin: () => stdinController.close() }
}

/** A v1 client over the stdio router. */
async function serve(config: ((sessionId: string) => Agent) | AcpBridgeConfig) {
  const { connection, clientStream, endStdin } = start(config)
  const conn = connectClient(client, clientStream)
  await conn.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
  return { conn, connection, endStdin }
}

/** A v2 client over the stdio router. */
async function serveV2(config: ((sessionId: string) => Agent) | AcpBridgeConfig) {
  const { connection, clientStream, endStdin } = start(config)
  const conn = v2.client({ name: 'test-client' }).connect(clientStream)
  await conn.agent.request('initialize', {
    protocolVersion: v2.PROTOCOL_VERSION,
    info: { name: 'test-client', version: '0.0.0' },
    capabilities: {},
  })
  const newSession = async () => (await conn.agent.request('session/new', { cwd: '/p' })).sessionId
  const prompt = (sessionId: string) =>
    conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] })
  return { connection, endStdin, newSession, prompt }
}

const prompt = (sessionId: string) => ({ sessionId, prompt: [{ type: 'text' as const, text: 'hi' }] })

describe('stdio agent shutdown, v1 client', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shuts down every idle agent once when stdin ends', async () => {
    const agents: MockAgent[] = []
    const { conn, connection, endStdin } = await serve(() => agents[agents.push(mockAgent()) - 1]!)
    const first = await conn.newSession({ cwd: '/p', mcpServers: [] })
    await conn.newSession({ cwd: '/p', mcpServers: [] })
    await conn.prompt(prompt(first.sessionId))
    expect(agents[0]!.shutdown).not.toHaveBeenCalled()

    endStdin()
    await connection.closed

    await vi.waitFor(() => agents.forEach((agent) => expect(agent.shutdown).toHaveBeenCalledOnce()))
    await new Promise((resolve) => setTimeout(resolve, 10))
    agents.forEach((agent) => expect(agent.shutdown).toHaveBeenCalledOnce())
  })

  it('cancels a running turn and shuts its agent down after the turn ends', async () => {
    let open!: () => void
    const agent = mockAgent(new Promise<void>((resolve) => (open = resolve)))
    const { conn, connection, endStdin } = await serve({ agentFactory: () => agent })
    const { sessionId } = await conn.newSession({ cwd: '/p', mcpServers: [] })
    void conn.prompt(prompt(sessionId)).catch(() => {})
    await vi.waitFor(() => expect(agent.started).toHaveBeenCalled())

    endStdin()
    await connection.closed
    await vi.waitFor(() => expect(agent.cancel).toHaveBeenCalled())
    expect(agent.shutdown).not.toHaveBeenCalled()

    open()
    await vi.waitFor(() => expect(agent.shutdown).toHaveBeenCalledOnce())
  })

  it('leaves sessions in a supplied registry alone when stdin ends', async () => {
    const agent = mockAgent()
    const sessions = new SessionRegistry()
    const { conn, connection, endStdin } = await serve({ agentFactory: () => agent, sessions })
    const { sessionId } = await conn.newSession({ cwd: '/p', mcpServers: [] })

    endStdin()
    await connection.closed
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(sessions.has(sessionId)).toBe(true)
    expect(agent.cancel).not.toHaveBeenCalled()
    expect(agent.shutdown).not.toHaveBeenCalled()
  })
})

describe('stdio agent shutdown, v2 client', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shuts down every idle agent once when stdin ends', async () => {
    const agents: MockAgent[] = []
    const c = await serveV2(() => agents[agents.push(mockAgent()) - 1]!)
    const first = await c.newSession()
    await c.newSession()
    await c.prompt(first)
    await vi.waitFor(() => expect(agents[0]!.started).toHaveBeenCalled())
    expect(agents[0]!.shutdown).not.toHaveBeenCalled()

    c.endStdin()
    await c.connection.closed

    await vi.waitFor(() => agents.forEach((agent) => expect(agent.shutdown).toHaveBeenCalledOnce()))
    await new Promise((resolve) => setTimeout(resolve, 10))
    agents.forEach((agent) => expect(agent.shutdown).toHaveBeenCalledOnce())
  })

  it('cancels a running turn and shuts its agent down after the turn ends', async () => {
    let open!: () => void
    const agent = mockAgent(new Promise<void>((resolve) => (open = resolve)))
    const c = await serveV2({ agentFactory: () => agent })
    const sessionId = await c.newSession()
    await c.prompt(sessionId)
    await vi.waitFor(() => expect(agent.started).toHaveBeenCalled())

    c.endStdin()
    await c.connection.closed
    await vi.waitFor(() => expect(agent.cancel).toHaveBeenCalled())
    expect(agent.shutdown).not.toHaveBeenCalled()

    open()
    await vi.waitFor(() => expect(agent.shutdown).toHaveBeenCalledOnce())
  })

  it('ends v2 sessions even when a v1 registry is supplied', async () => {
    const agent = mockAgent()
    const sessions = new SessionRegistry()
    const c = await serveV2({ agentFactory: () => agent, sessions })
    await c.newSession()

    c.endStdin()
    await c.connection.closed

    await vi.waitFor(() => expect(agent.shutdown).toHaveBeenCalledOnce())
    expect(agent.cancel).toHaveBeenCalled()
    expect(sessions.size).toBe(0)
  })
})
