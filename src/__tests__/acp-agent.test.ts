import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import {
  PROTOCOL_VERSION,
  ndJsonStream,
  type AgentConnection,
  type SessionNotification,
  type NewSessionRequest,
  type SessionInfo,
} from '@agentclientprotocol/sdk'
import { connectClient, type Client, type ClientConnection } from './support/client.js'
import { createAgentApp, type AcpBridgeConfig } from '../acp-agent.js'
import { STRANDS_SESSION_ID_PATTERN, type SessionStore } from '../session-store.js'
import { SessionRegistry } from '../session-registry.js'
import { TextBlock, ImageBlock, InjectedBlock, Message, type Agent } from '@strands-agents/sdk'
import packageJson from '../../package.json' with { type: 'json' }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

class TestClient implements Client {
  updates: SessionNotification[] = []

  async requestPermission() {
    return { outcome: { outcome: 'selected' as const, optionId: 'allow' } }
  }
  async sessionUpdate(params: SessionNotification) {
    this.updates.push(params)
  }
  async writeTextFile() {
    return {}
  }
  async readTextFile() {
    return { content: '' }
  }
}

function createMockAgent(
  events: Array<Record<string, unknown>> = [],
  result: Record<string, unknown> = { stopReason: 'endTurn' },
): Agent {
  return {
    stream: async function* (_text: string) {
      for (const event of events) {
        yield event as any
      }
      return result as any
    },
    cancel: vi.fn(),
  } as unknown as Agent
}

/**
 * Minimal in-memory {@link SessionStore}. Deliberately ignores the `cwd` filter
 * hint, so the bridge's own re-filtering is what has to be correct.
 */
function createMemoryStore(): SessionStore {
  const rows = new Map<string, SessionInfo>()
  return {
    async list() {
      return [...rows.values()]
    },
    async save(info: SessionInfo) {
      rows.set(info.sessionId, info)
    },
  }
}

/**
 * Creates a pair of connected client/agent connections using in-process
 * TransformStream pairs, matching the pattern from the ACP SDK test suite.
 */
function createConnectionPair(
  config: ((sessionId: string) => Agent) | AcpBridgeConfig,
  testClient?: TestClient,
): {
  clientConn: ClientConnection
  agentConn: AgentConnection
  client: TestClient
} {
  const clientToAgent = new TransformStream()
  const agentToClient = new TransformStream()
  const client = testClient ?? new TestClient()

  const clientConn = connectClient(client, ndJsonStream(clientToAgent.writable, agentToClient.readable))
  const agentConn = createAgentApp(config).connect(ndJsonStream(agentToClient.writable, clientToAgent.readable))

  return { clientConn, agentConn, client }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AcpAgent', () => {
  let mockAgent: Agent
  let agentFactory: (sessionId: string) => Agent

  beforeEach(() => {
    mockAgent = createMockAgent()
    agentFactory = (_sessionId: string) => mockAgent
  })

  // -----------------------------------------------------------------------
  // Initialization
  // -----------------------------------------------------------------------

  it('initialization returns protocol version and capabilities', async () => {
    const { clientConn } = createConnectionPair(agentFactory)

    const response = await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    expect(response.protocolVersion).toBe(PROTOCOL_VERSION)
    expect(response.agentCapabilities?.loadSession).toBe(true)
    expect(response.agentCapabilities?.sessionCapabilities?.close).toEqual({})
    expect(response.agentCapabilities?.sessionCapabilities?.list).toEqual({})
    expect(response.agentCapabilities?.sessionCapabilities?.resume).toEqual({})
    expect(response.agentInfo?.name).toBe('strands-acp-agent')
    expect(response.agentInfo?.version).toBe(packageJson.version)
  })

  it('authenticate fails closed because no auth methods are advertised', async () => {
    const { clientConn } = createConnectionPair(agentFactory)
    const response = await clientConn.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    expect(response.authMethods ?? []).toEqual([])

    await expect(clientConn.authenticate({ methodId: 'anything' })).rejects.toMatchObject({ code: -32602 })
  })

  // -----------------------------------------------------------------------
  // Session creation
  // -----------------------------------------------------------------------

  it('newSession creates a session with valid sessionId', async () => {
    const { clientConn } = createConnectionPair(agentFactory)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    expect(session.sessionId).toBeDefined()
    expect(session.sessionId).toMatch(/^[0-9a-f]{32}$/)
  })

  // -----------------------------------------------------------------------
  // Prompt - text streaming
  // -----------------------------------------------------------------------

  it('prompt streams text responses via session updates', async () => {
    const textEvents = [
      {
        type: 'modelStreamUpdateEvent',
        event: {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'textDelta', text: 'Hello' },
        },
      },
      {
        type: 'modelStreamUpdateEvent',
        event: {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'textDelta', text: ' World' },
        },
      },
    ]

    const agent = createMockAgent(textEvents)
    const client = new TestClient()
    const { clientConn } = createConnectionPair((_sessionId: string) => agent, client)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    const result = await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Say hello' }],
    })

    expect(result.stopReason).toBe('end_turn')

    // Wait briefly for async notifications to arrive
    await vi.waitFor(() => {
      const textUpdates = client.updates.filter(
        (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'agent_message_chunk',
      )
      expect(textUpdates).toHaveLength(2)
    })

    const textUpdates = client.updates.filter(
      (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'agent_message_chunk',
    )
    expect((textUpdates[0].update as any).content.text).toBe('Hello')
    expect((textUpdates[1].update as any).content.text).toBe(' World')
  })

  // -----------------------------------------------------------------------
  // Prompt - tool calls
  // -----------------------------------------------------------------------

  it('prompt handles tool call events', async () => {
    const toolEvents = [
      {
        type: 'beforeToolCallEvent',
        toolUse: { toolUseId: 'tool-1', name: 'myTool', input: {} },
      },
      {
        type: 'afterToolCallEvent',
        toolUse: { toolUseId: 'tool-1', name: 'myTool', input: {} },
      },
    ]

    const agent = createMockAgent(toolEvents)
    const client = new TestClient()
    const { clientConn } = createConnectionPair((_sessionId: string) => agent, client)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Use a tool' }],
    })

    await vi.waitFor(() => {
      const toolCalls = client.updates.filter(
        (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call',
      )
      const toolUpdates = client.updates.filter(
        (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call_update',
      )
      expect(toolCalls).toHaveLength(1)
      expect(toolUpdates).toHaveLength(1)
    })

    const toolCall = client.updates.find(
      (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call',
    )
    expect((toolCall!.update as any).toolCallId).toBe('tool-1')
    expect((toolCall!.update as any).title).toBe('myTool')
    expect((toolCall!.update as any).name).toBe('myTool')
    expect((toolCall!.update as any).status).toBe('in_progress')

    const toolUpdate = client.updates.find(
      (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call_update',
    )
    expect((toolUpdate!.update as any).toolCallId).toBe('tool-1')
    expect((toolUpdate!.update as any).status).toBe('completed')
  })

  // -----------------------------------------------------------------------
  // Cancel
  // -----------------------------------------------------------------------

  it('cancel aborts in-progress prompt', async () => {
    let resolveBlock: (() => void) | undefined
    const blockPromise = new Promise<void>((r) => {
      resolveBlock = r
    })

    const slowAgent = {
      stream: async function* (_text: string) {
        yield {
          type: 'modelStreamUpdateEvent',
          event: {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'partial' },
          },
        } as any
        // Block until cancelled or resolved
        await blockPromise
        yield {
          type: 'modelStreamUpdateEvent',
          event: {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'more' },
          },
        } as any
        return { stopReason: 'endTurn' } as any
      },
      cancel: vi.fn(),
    } as unknown as Agent

    const client = new TestClient()
    const { clientConn } = createConnectionPair((_sessionId: string) => slowAgent, client)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    // Start prompt but don't await - we need to cancel it
    const promptPromise = clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Be slow' }],
    })

    // Give time for the stream to start and yield the first event
    await new Promise((r) => setTimeout(r, 100))

    // Cancel the session
    await clientConn.cancel({ sessionId: session.sessionId })

    // Unblock the stream so the generator can finish
    resolveBlock!()

    const result = await promptPromise
    expect(result.stopReason).toBe('cancelled')
  })

  // -----------------------------------------------------------------------
  // Close session
  // -----------------------------------------------------------------------

  it('closeSession removes session and rejects further prompts', async () => {
    const { clientConn } = createConnectionPair(agentFactory)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    await clientConn.closeSession({ sessionId: session.sessionId })

    // Prompting the closed session should throw
    await expect(
      clientConn.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'Hello' }],
      }),
    ).rejects.toThrow()
  })

  // -----------------------------------------------------------------------
  // List sessions
  // -----------------------------------------------------------------------

  it('listSessions returns all sessions with metadata', async () => {
    const { clientConn } = createConnectionPair(agentFactory)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const s1 = await clientConn.newSession({ cwd: '/project-a', mcpServers: [] })
    const s2 = await clientConn.newSession({ cwd: '/project-b', mcpServers: [] })
    const s3 = await clientConn.newSession({ cwd: '/project-a', mcpServers: [] })

    // List all sessions
    const allSessions = await clientConn.listSessions({})
    expect(allSessions.sessions).toHaveLength(3)

    const sessionIds = allSessions.sessions.map((s: { sessionId: string }) => s.sessionId)
    expect(sessionIds).toContain(s1.sessionId)
    expect(sessionIds).toContain(s2.sessionId)
    expect(sessionIds).toContain(s3.sessionId)

    // Filter by cwd
    const filteredSessions = await clientConn.listSessions({ cwd: '/project-a' })
    expect(filteredSessions.sessions).toHaveLength(2)

    const filteredIds = filteredSessions.sessions.map((s: { sessionId: string }) => s.sessionId)
    expect(filteredIds).toContain(s1.sessionId)
    expect(filteredIds).toContain(s3.sessionId)
    expect(filteredIds).not.toContain(s2.sessionId)
  })

  // -----------------------------------------------------------------------
  // Resume session
  // -----------------------------------------------------------------------

  it('resumeSession reconnects to existing session', async () => {
    const { clientConn } = createConnectionPair(agentFactory)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    // Resume should succeed for an existing session
    const result = await clientConn.resumeSession({ sessionId: session.sessionId, cwd: '/test' })
    expect(result).toBeDefined()

    // Resume with a non-existent session should throw
    await expect(
      clientConn.resumeSession({ sessionId: 'nonexistent-session-id', cwd: '/test' }),
    ).rejects.toThrow()
  })

  // -----------------------------------------------------------------------
  // Error handling - unknown session
  // -----------------------------------------------------------------------

  it('prompt to unknown session returns error', async () => {
    const { clientConn } = createConnectionPair(agentFactory)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    await expect(
      clientConn.prompt({
        sessionId: 'does-not-exist',
        prompt: [{ type: 'text', text: 'Hello' }],
      }),
    ).rejects.toThrow()
  })

  // -----------------------------------------------------------------------
  // Multiple sessions - independent contexts
  // -----------------------------------------------------------------------

  it('multiple sessions maintain independent contexts', async () => {
    const streamCallTexts: string[] = []

    const factory = (_sessionId: string) => {
      return {
        stream: async function* (text: string) {
          streamCallTexts.push(text)
          yield {
            type: 'modelStreamUpdateEvent',
            event: {
              type: 'modelContentBlockDeltaEvent',
              delta: { type: 'textDelta', text: `echo: ${text}` },
            },
          } as any
          return { stopReason: 'endTurn' } as any
        },
        cancel: vi.fn(),
      } as unknown as Agent
    }

    const client = new TestClient()
    const { clientConn } = createConnectionPair(factory, client)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const s1 = await clientConn.newSession({ cwd: '/a', mcpServers: [] })
    const s2 = await clientConn.newSession({ cwd: '/b', mcpServers: [] })

    await clientConn.prompt({
      sessionId: s1.sessionId,
      prompt: [{ type: 'text', text: 'message-for-session-1' }],
    })

    await clientConn.prompt({
      sessionId: s2.sessionId,
      prompt: [{ type: 'text', text: 'message-for-session-2' }],
    })

    expect(streamCallTexts).toContain('message-for-session-1')
    expect(streamCallTexts).toContain('message-for-session-2')

    // Verify both sessions are still active
    const sessions = await clientConn.listSessions({})
    expect(sessions.sessions).toHaveLength(2)
  })

  // -----------------------------------------------------------------------
  // Tool call via modelStreamUpdateEvent (toolUseStart)
  // -----------------------------------------------------------------------

  it('prompt handles tool start via model stream event', async () => {
    const toolStreamEvents = [
      {
        type: 'modelStreamUpdateEvent',
        event: {
          type: 'modelContentBlockStartEvent',
          start: { type: 'toolUseStart', toolUseId: 'stream-tool-1', name: 'streamTool' },
        },
      },
    ]

    const agent = createMockAgent(toolStreamEvents)
    const client = new TestClient()
    const { clientConn } = createConnectionPair((_sessionId: string) => agent, client)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Use stream tool' }],
    })

    await vi.waitFor(() => {
      const toolCalls = client.updates.filter(
        (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call',
      )
      expect(toolCalls).toHaveLength(1)
    })

    const toolCall = client.updates.find(
      (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call',
    )
    expect((toolCall!.update as any).toolCallId).toBe('stream-tool-1')
    expect((toolCall!.update as any).title).toBe('streamTool')
  })

  // -----------------------------------------------------------------------
  // Duplicate tool_call deduplication
  // -----------------------------------------------------------------------

  it('deduplicates tool_call when both modelContentBlockStartEvent and beforeToolCallEvent fire', async () => {
    const duplicateToolEvents = [
      {
        type: 'modelStreamUpdateEvent',
        event: {
          type: 'modelContentBlockStartEvent',
          start: { type: 'toolUseStart', toolUseId: 'dup-tool-1', name: 'dupTool' },
        },
      },
      {
        type: 'beforeToolCallEvent',
        toolUse: { toolUseId: 'dup-tool-1', name: 'dupTool', input: { key: 'value' } },
      },
      {
        type: 'afterToolCallEvent',
        toolUse: { toolUseId: 'dup-tool-1', name: 'dupTool', input: { key: 'value' } },
      },
    ]

    const agent = createMockAgent(duplicateToolEvents)
    const client = new TestClient()
    const { clientConn } = createConnectionPair((_sessionId: string) => agent, client)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Trigger duplicate' }],
    })

    await vi.waitFor(() => {
      const toolUpdates = client.updates.filter(
        (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call_update',
      )
      expect(toolUpdates).toHaveLength(2)
    })

    // Only one tool_call notification should be emitted, not two
    const toolCalls = client.updates.filter(
      (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call',
    )
    expect(toolCalls).toHaveLength(1)
    expect((toolCalls[0].update as any).toolCallId).toBe('dup-tool-1')

    const toolUpdates = client.updates.filter(
      (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call_update',
    )
    expect((toolUpdates[0].update as any).rawInput).toEqual({ key: 'value' })
    expect((toolUpdates[1].update as any).status).toBe('completed')
  })

  // -----------------------------------------------------------------------
  // cwd filter with trailing slash normalization
  // -----------------------------------------------------------------------

  it('listSessions matches cwd with trailing slash normalization', async () => {
    const { clientConn } = createConnectionPair(agentFactory)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    await clientConn.newSession({ cwd: '/project-a', mcpServers: [] })
    await clientConn.newSession({ cwd: '/project-b/', mcpServers: [] })

    // Filter with trailing slash should match session without trailing slash
    const filtered1 = await clientConn.listSessions({ cwd: '/project-a/' })
    expect(filtered1.sessions).toHaveLength(1)

    // Filter without trailing slash should match session with trailing slash
    const filtered2 = await clientConn.listSessions({ cwd: '/project-b' })
    expect(filtered2.sessions).toHaveLength(1)
  })

  // -----------------------------------------------------------------------
  // updatedAt advances after prompt
  // -----------------------------------------------------------------------

  it('listSessions updatedAt advances after a prompt', async () => {
    const textEvents = [
      {
        type: 'modelStreamUpdateEvent',
        event: {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'textDelta', text: 'hi' },
        },
      },
    ]

    const agent = createMockAgent(textEvents)
    const client = new TestClient()
    const { clientConn } = createConnectionPair((_sessionId: string) => agent, client)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    const beforePrompt = await clientConn.listSessions({})
    const updatedAtBefore = beforePrompt.sessions[0].updatedAt

    // Small delay so timestamps differ
    await new Promise((r) => setTimeout(r, 10))

    await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    })

    const afterPrompt = await clientConn.listSessions({})
    const updatedAtAfter = afterPrompt.sessions[0].updatedAt

    expect(new Date(updatedAtAfter!).getTime()).toBeGreaterThan(new Date(updatedAtBefore!).getTime())
  })

  // -----------------------------------------------------------------------
  // stopReason mapping
  // -----------------------------------------------------------------------

  it('prompt maps Strands maxTokens to ACP max_tokens', async () => {
    const agent = createMockAgent([], { stopReason: 'maxTokens' })
    const { clientConn } = createConnectionPair((_sessionId: string) => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    const result = await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Hello' }],
    })

    expect(result.stopReason).toBe('max_tokens')
  })

  it('prompt maps Strands contentFiltered to ACP refusal', async () => {
    const agent = createMockAgent([], { stopReason: 'contentFiltered' })
    const { clientConn } = createConnectionPair((_sessionId: string) => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    const result = await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Hello' }],
    })

    expect(result.stopReason).toBe('refusal')
  })

  // -----------------------------------------------------------------------
  // resumeSession creates new agent with same sessionId
  // -----------------------------------------------------------------------

  it('resumeSession creates a new agent with the same session ID', async () => {
    const factory = vi.fn((_sessionId: string) => createMockAgent())
    const { clientConn } = createConnectionPair(factory)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    await clientConn.resumeSession({ sessionId: session.sessionId, cwd: '/test' })

    // Factory should be called twice: once for newSession, once for resumeSession
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory).toHaveBeenNthCalledWith(1, session.sessionId)
    expect(factory).toHaveBeenNthCalledWith(2, session.sessionId)
  })

  // -----------------------------------------------------------------------
  // loadSession restores session and streams history
  // -----------------------------------------------------------------------

  it('loadSession restores session and streams history back', async () => {
    const config: AcpBridgeConfig = {
      agentFactory: (_sessionId, _params) => {
        const agent = createMockAgent()
        ;(agent as any).messages = [
          { role: 'user', content: [{ type: 'textBlock', text: 'Hello' }] },
          { role: 'assistant', content: [{ type: 'textBlock', text: 'Hi there!' }] },
        ]
        return agent
      },
    }

    const client = new TestClient()
    const { clientConn } = createConnectionPair(config, client)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    await clientConn.loadSession({
      sessionId: 'existing-session-123',
      cwd: '/test',
      mcpServers: [],
    })

    await vi.waitFor(() => {
      expect(client.updates).toHaveLength(2)
    })

    expect((client.updates[0].update as any).sessionUpdate).toBe('user_message_chunk')
    expect((client.updates[0].update as any).content.text).toBe('Hello')
    expect((client.updates[1].update as any).sessionUpdate).toBe('agent_message_chunk')
    expect((client.updates[1].update as any).content.text).toBe('Hi there!')
  })

  // -----------------------------------------------------------------------
  // rawInput forwarding
  // -----------------------------------------------------------------------

  it('prompt forwards structured tool input as rawInput', async () => {
    const toolInput = { file_path: '/src/main.ts', content: 'hello' }
    const toolEvents = [
      {
        type: 'beforeToolCallEvent',
        toolUse: { toolUseId: 'tool-input-1', name: 'writeFile', input: toolInput },
      },
      {
        type: 'afterToolCallEvent',
        toolUse: { toolUseId: 'tool-input-1', name: 'writeFile', input: toolInput },
      },
    ]

    const agent = createMockAgent(toolEvents)
    const client = new TestClient()
    const { clientConn } = createConnectionPair((_sessionId: string) => agent, client)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Write a file' }],
    })

    await vi.waitFor(() => {
      const toolCalls = client.updates.filter(
        (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call',
      )
      expect(toolCalls).toHaveLength(1)
    })

    const toolCall = client.updates.find(
      (u) => u.update && 'sessionUpdate' in u.update && u.update.sessionUpdate === 'tool_call',
    )
    expect((toolCall!.update as any).rawInput).toEqual(toolInput)
  })

  // -----------------------------------------------------------------------
  // Config-based initialization with custom capabilities
  // -----------------------------------------------------------------------

  it('config-based initialization merges custom capabilities with defaults', async () => {
    const config: AcpBridgeConfig = {
      agentFactory: (_sessionId, _params) => createMockAgent(),
      capabilities: {
        loadSession: true,
        promptCapabilities: { image: false },
      },
    }
    const { clientConn } = createConnectionPair(config)

    const response = await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    expect(response.agentCapabilities?.loadSession).toBe(true)
    expect(response.agentCapabilities?.promptCapabilities?.image).toBe(false)
  })

  // -----------------------------------------------------------------------
  // Backwards compatibility - old factory signature still works
  // -----------------------------------------------------------------------

  it('old factory signature still works for backwards compatibility', async () => {
    const factory = vi.fn((_sessionId: string) => createMockAgent())
    const { clientConn } = createConnectionPair(factory)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({
      cwd: '/test',
      mcpServers: [],
    })

    const result = await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Hello' }],
    })

    expect(result.stopReason).toBe('end_turn')
    expect(factory).toHaveBeenCalledWith(session.sessionId)
  })

  // -----------------------------------------------------------------------
  // Session params passed to factory in newSession
  // -----------------------------------------------------------------------

  it('newSession passes full params to the agent factory', async () => {
    const factory = vi.fn((_sessionId: string, _params: any) => createMockAgent())
    const config: AcpBridgeConfig = {
      agentFactory: factory,
    }
    const { clientConn } = createConnectionPair(config)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const sessionParams = {
      cwd: '/my-project',
      mcpServers: [{ type: 'http' as const, name: 'test-server', url: 'http://localhost:3000', headers: [] }],
    }

    const session = await clientConn.newSession(sessionParams as any)

    expect(factory).toHaveBeenCalledWith(session.sessionId, sessionParams, {})
  })

  // -----------------------------------------------------------------------
  // resumeSession passes stored session params to factory
  // -----------------------------------------------------------------------

  it('resumeSession passes stored session params to the factory', async () => {
    const factory = vi.fn((_sessionId: string, _params: any) => createMockAgent())
    const config: AcpBridgeConfig = {
      agentFactory: factory,
    }
    const { clientConn } = createConnectionPair(config)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const sessionParams = {
      cwd: '/my-project',
      mcpServers: [],
    }

    const session = await clientConn.newSession(sessionParams)

    await clientConn.resumeSession({ sessionId: session.sessionId, cwd: '/my-project' })

    // Both calls should receive the same session params
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory).toHaveBeenNthCalledWith(1, session.sessionId, sessionParams, {})
    expect(factory).toHaveBeenNthCalledWith(2, session.sessionId, sessionParams, {})
  })

  // -----------------------------------------------------------------------
  // Image content block mapping
  // -----------------------------------------------------------------------

  it('prompt with image content maps to Strands ImageBlock', async () => {
    let receivedArgs: any
    const agent = {
      stream: async function* (args: any) {
        receivedArgs = args
        return { stopReason: 'endTurn' } as any
      },
      cancel: vi.fn(),
    } as unknown as Agent

    const config: AcpBridgeConfig = {
      agentFactory: (_sessionId, _params) => agent,
    }
    const { clientConn } = createConnectionPair(config)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({ cwd: '/test', mcpServers: [] })

    // Create a simple 1x1 PNG as base64
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=='

    await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
      ],
    })

    // agent.stream should receive a ContentBlock array
    expect(Array.isArray(receivedArgs)).toBe(true)
    expect(receivedArgs).toHaveLength(1)
    expect(receivedArgs[0]).toBeInstanceOf(ImageBlock)
    expect(receivedArgs[0].format).toBe('png')
    expect(receivedArgs[0].source.bytes).toBeInstanceOf(Uint8Array)
  })

  // -----------------------------------------------------------------------
  // Mixed content (text + image) mapping
  // -----------------------------------------------------------------------

  it('prompt with mixed text and image content maps correctly', async () => {
    let receivedArgs: any
    const agent = {
      stream: async function* (args: any) {
        receivedArgs = args
        return { stopReason: 'endTurn' } as any
      },
      cancel: vi.fn(),
    } as unknown as Agent

    const config: AcpBridgeConfig = {
      agentFactory: (_sessionId, _params) => agent,
    }
    const { clientConn } = createConnectionPair(config)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({ cwd: '/test', mcpServers: [] })

    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=='

    await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [
        { type: 'text', text: 'Describe this image:' },
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
      ],
    })

    // agent.stream should receive a ContentBlock array with both types
    expect(Array.isArray(receivedArgs)).toBe(true)
    expect(receivedArgs).toHaveLength(2)
    expect(receivedArgs[0]).toBeInstanceOf(TextBlock)
    expect(receivedArgs[0].text).toBe('Describe this image:')
    expect(receivedArgs[1]).toBeInstanceOf(ImageBlock)
    expect(receivedArgs[1].format).toBe('png')
  })

  // -----------------------------------------------------------------------
  // Text-only prompt still passes plain string
  // -----------------------------------------------------------------------

  it('text-only prompt still passes a plain string to agent.stream', async () => {
    let receivedArgs: any
    const agent = {
      stream: async function* (args: any) {
        receivedArgs = args
        return { stopReason: 'endTurn' } as any
      },
      cancel: vi.fn(),
    } as unknown as Agent

    const { clientConn } = createConnectionPair((_sessionId: string) => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({ cwd: '/test', mcpServers: [] })

    await clientConn.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Hello world' }],
    })

    expect(typeof receivedArgs).toBe('string')
    expect(receivedArgs).toBe('Hello world')
  })

  // -----------------------------------------------------------------------
  // Default capabilities include promptCapabilities.image=true
  // -----------------------------------------------------------------------

  it('initialize includes promptCapabilities.image=true by default', async () => {
    const { clientConn } = createConnectionPair(agentFactory)

    const response = await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    expect(response.agentCapabilities?.promptCapabilities?.image).toBe(true)
  })

  // -----------------------------------------------------------------------
  // Deep merge of nested capabilities
  // -----------------------------------------------------------------------

  it('config capabilities deep-merges sessionCapabilities without losing defaults', async () => {
    const config: AcpBridgeConfig = {
      agentFactory: (_sessionId, _params) => createMockAgent(),
      capabilities: {
        sessionCapabilities: { close: {} },
      },
    }
    const { clientConn } = createConnectionPair(config)

    const response = await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    // The user only provided close, but list and resume should still be present from defaults
    expect(response.agentCapabilities?.sessionCapabilities?.close).toEqual({})
    expect(response.agentCapabilities?.sessionCapabilities?.list).toEqual({})
    expect(response.agentCapabilities?.sessionCapabilities?.resume).toEqual({})
    // promptCapabilities should also be preserved from defaults
    expect(response.agentCapabilities?.promptCapabilities?.image).toBe(true)
  })

  // -----------------------------------------------------------------------
  // Invalid image format throws
  // -----------------------------------------------------------------------

  it('prompt with unsupported image format throws an error', async () => {
    const agent = {
      stream: async function* (_args: any) {
        return { stopReason: 'endTurn' } as any
      },
      cancel: vi.fn(),
    } as unknown as Agent

    const config: AcpBridgeConfig = {
      agentFactory: (_sessionId, _params) => agent,
    }
    const { clientConn } = createConnectionPair(config)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({ cwd: '/test', mcpServers: [] })

    await expect(
      clientConn.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: 'image', data: 'abc123', mimeType: 'image/svg+xml' }],
      }),
    ).rejects.toThrow()
  })

  // -----------------------------------------------------------------------
  // Prompt with only unknown block types throws
  // -----------------------------------------------------------------------

  it('prompt with only unknown block types throws an error', async () => {
    const agent = {
      stream: async function* (_args: any) {
        return { stopReason: 'endTurn' } as any
      },
      cancel: vi.fn(),
    } as unknown as Agent

    const config: AcpBridgeConfig = {
      agentFactory: (_sessionId, _params) => agent,
    }
    const { clientConn } = createConnectionPair(config)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({ cwd: '/test', mcpServers: [] })

    await expect(
      clientConn.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: 'audio', data: 'abc123', mimeType: 'audio/mp3' } as any],
      }),
    ).rejects.toThrow()
  })

  // -----------------------------------------------------------------------
  // Resume session updates cwd from request
  // -----------------------------------------------------------------------

  it('resumeSession updates cwd and params when resume provides a new cwd', async () => {
    const factory = vi.fn((_sessionId: string, _params: any) => createMockAgent())
    const config: AcpBridgeConfig = {
      agentFactory: factory,
    }
    const { clientConn } = createConnectionPair(config)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    })

    const session = await clientConn.newSession({ cwd: '/original', mcpServers: [] })

    // Resume with a different cwd
    await clientConn.resumeSession({ sessionId: session.sessionId, cwd: '/updated' })

    // The factory should be called with updated params on resume
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory).toHaveBeenNthCalledWith(2, session.sessionId, { cwd: '/updated', mcpServers: [] }, {})

    // Verify the session's cwd was updated (listSessions should find it by new cwd)
    const filtered = await clientConn.listSessions({ cwd: '/updated' })
    expect(filtered.sessions).toHaveLength(1)
    expect(filtered.sessions[0].sessionId).toBe(session.sessionId)

    // Should not be found under original cwd
    const oldFiltered = await clientConn.listSessions({ cwd: '/original' })
    expect(oldFiltered.sessions).toHaveLength(0)
  })

  // -----------------------------------------------------------------------
  // Tool kinds, locations, failures, and reasoning
  // -----------------------------------------------------------------------

  it('prompt reports an inferred tool kind rather than always execute', async () => {
    const input = { path: '/src/main.ts' }
    const agent = createMockAgent([
      { type: 'beforeToolCallEvent', toolUse: { toolUseId: 't1', name: 'file_read', input } },
    ])
    const { clientConn, client } = createConnectionPair(() => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })
    const { sessionId } = await clientConn.newSession({ cwd: '/p', mcpServers: [] })
    await clientConn.prompt({ sessionId, prompt: [{ type: 'text', text: 'go' }] })

    const call = client.updates.find((u) => (u.update as any).sessionUpdate === 'tool_call')
    expect((call!.update as any).kind).toBe('read')
    expect((call!.update as any).locations).toEqual([{ path: '/src/main.ts' }])
  })

  it('prompt reports a failed tool call as failed, not completed', async () => {
    const toolUse = { toolUseId: 't1', name: 'file_write', input: { path: '/a' } }
    const agent = createMockAgent([
      { type: 'beforeToolCallEvent', toolUse },
      {
        type: 'afterToolCallEvent',
        toolUse,
        error: new Error('permission denied'),
        result: { content: [{ type: 'textBlock', text: 'permission denied' }] },
      },
    ])
    const { clientConn, client } = createConnectionPair(() => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })
    const { sessionId } = await clientConn.newSession({ cwd: '/p', mcpServers: [] })
    await clientConn.prompt({ sessionId, prompt: [{ type: 'text', text: 'go' }] })

    const updates = client.updates.filter(
      (u) => (u.update as any).sessionUpdate === 'tool_call_update',
    )
    const final = updates[updates.length - 1]
    expect((final.update as any).status).toBe('failed')
    expect((final.update as any).content).toEqual([
      { type: 'content', content: { type: 'text', text: 'permission denied' } },
    ])
  })

  it('prompt forwards a successful tool result as content', async () => {
    const toolUse = { toolUseId: 't1', name: 'file_read', input: { path: '/a' } }
    const agent = createMockAgent([
      { type: 'beforeToolCallEvent', toolUse },
      {
        type: 'afterToolCallEvent',
        toolUse,
        result: { content: [{ type: 'textBlock', text: 'file contents' }] },
      },
    ])
    const { clientConn, client } = createConnectionPair(() => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })
    const { sessionId } = await clientConn.newSession({ cwd: '/p', mcpServers: [] })
    await clientConn.prompt({ sessionId, prompt: [{ type: 'text', text: 'go' }] })

    const updates = client.updates.filter(
      (u) => (u.update as any).sessionUpdate === 'tool_call_update',
    )
    const final = updates[updates.length - 1]
    expect((final.update as any).status).toBe('completed')
    expect((final.update as any).content).toEqual([
      { type: 'content', content: { type: 'text', text: 'file contents' } },
    ])
  })

  it('prompt maps reasoning deltas to agent_thought_chunk', async () => {
    const agent = createMockAgent([
      {
        type: 'modelStreamUpdateEvent',
        event: {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'reasoningContentDelta', text: 'thinking about it' },
        },
      },
      {
        type: 'modelStreamUpdateEvent',
        event: {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'textDelta', text: 'the answer' },
        },
      },
    ])
    const { clientConn, client } = createConnectionPair(() => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })
    const { sessionId } = await clientConn.newSession({ cwd: '/p', mcpServers: [] })
    await clientConn.prompt({ sessionId, prompt: [{ type: 'text', text: 'go' }] })

    const thoughts = client.updates.filter(
      (u) => (u.update as any).sessionUpdate === 'agent_thought_chunk',
    )
    const messages = client.updates.filter(
      (u) => (u.update as any).sessionUpdate === 'agent_message_chunk',
    )
    expect((thoughts[0].update as any).content.text).toBe('thinking about it')
    expect((messages[0].update as any).content.text).toBe('the answer')
  })

  it('prompt does not report an interrupt as a completed turn', async () => {
    const agent = createMockAgent([], { stopReason: 'interrupt' })
    const { clientConn } = createConnectionPair(() => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })
    const { sessionId } = await clientConn.newSession({ cwd: '/p', mcpServers: [] })
    const response = await clientConn.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'go' }],
    })

    expect(response.stopReason).not.toBe('end_turn')
  })

  it('loadSession replays images and tool calls, not only text', async () => {
    const agent = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'textBlock', text: 'look at this' },
            { type: 'imageBlock', format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'toolUseBlock', toolUseId: 'h1', name: 'file_read', input: { path: '/a.ts' } },
          ],
        },
      ],
      stream: async function* () {
        return { stopReason: 'endTurn' } as any
      },
      cancel: vi.fn(),
    } as unknown as Agent

    const { clientConn, client } = createConnectionPair(() => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })
    await clientConn.loadSession({ sessionId: 'restored', cwd: '/p', mcpServers: [] })

    const kinds = client.updates.map((u) => (u.update as any).sessionUpdate)
    expect(kinds).toContain('user_message_chunk')
    expect(kinds).toContain('tool_call')

    const image = client.updates.find((u) => (u.update as any).content?.type === 'image')
    expect((image!.update as any).content.mimeType).toBe('image/png')

    const toolCall = client.updates.find((u) => (u.update as any).sessionUpdate === 'tool_call')
    expect((toolCall!.update as any).kind).toBe('read')
    expect((toolCall!.update as any).name).toBe('file_read')
    expect((toolCall!.update as any).status).toBe('completed')
  })

  it('loadSession does not replay injected context as a user message', async () => {
    const agent = {
      messages: [
        new Message({
          role: 'user',
          content: [new TextBlock('Refactor the tokenizer.'), new InjectedBlock({ text: 'cwd: /repo', source: 'env' })],
        }),
        new Message({ role: 'assistant', content: [new TextBlock('Done.')] }),
      ],
      stream: async function* () {
        return { stopReason: 'endTurn' } as any
      },
      cancel: vi.fn(),
    } as unknown as Agent

    const { clientConn, client } = createConnectionPair(() => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })
    await clientConn.loadSession({ sessionId: 'restored', cwd: '/p', mcpServers: [] })

    expect(client.updates.map((u) => u.update)).toEqual([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Refactor the tokenizer.' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
    ])
  })

  it('cancel releases the agent stream so its cleanup runs', async () => {
    let cleanedUp = false
    const agent = {
      messages: [],
      stream: async function* () {
        try {
          // Bounded so the test terminates even if cancellation never lands,
          // with a delay so the cancel notification arrives while suspended
          // at a yield rather than mid-await.
          for (let i = 0; i < 50; i++) {
            yield {
              type: 'modelStreamUpdateEvent',
              event: {
                type: 'modelContentBlockDeltaEvent',
                delta: { type: 'textDelta', text: 'tick' },
              },
            } as any
            await new Promise((resolve) => setTimeout(resolve, 5))
          }
          return { stopReason: 'endTurn' } as any
        } finally {
          cleanedUp = true
        }
      },
      cancel: vi.fn(),
    } as unknown as Agent

    const { clientConn } = createConnectionPair(() => agent)

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })
    const { sessionId } = await clientConn.newSession({ cwd: '/p', mcpServers: [] })

    const pending = clientConn.prompt({ sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await clientConn.cancel({ sessionId })
    const response = await pending

    expect(response.stopReason).toBe('cancelled')
    // Without releasing the generator, this stays false: breaking out of the
    // consumer loop alone never runs the agent's own cleanup.
    expect(cleanedUp).toBe(true)
  })

  describe('abort controller cleanup', () => {
    /** Each stream call parks until released, then throws or returns as told. */
    function createParkedAgent() {
      const calls: Array<{ release: (outcome: 'throw' | 'return') => void }> = []
      const agent = {
        messages: [],
        stream: async function* () {
          const outcome = await new Promise<'throw' | 'return'>((release) => calls.push({ release }))
          if (outcome === 'throw') throw new Error('stream torn down')
          return { stopReason: 'endTurn' } as any
        },
        cancel: vi.fn(),
      } as unknown as Agent
      return { agent, calls }
    }

    async function start(registry: SessionRegistry, agent: Agent) {
      const { clientConn } = createConnectionPair({ agentFactory: () => agent, sessions: registry })
      await clientConn.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      })
      const { sessionId } = await clientConn.newSession({ cwd: '/p', mcpServers: [] })
      return { clientConn, sessionId }
    }

    it('clears the controller when an aborted turn ends', async () => {
      const registry = new SessionRegistry()
      const { agent, calls } = createParkedAgent()
      const { clientConn, sessionId } = await start(registry, agent)

      const pending = clientConn.prompt({ sessionId, prompt: [{ type: 'text', text: 'go' }] })
      await vi.waitFor(() => expect(calls).toHaveLength(1))
      await clientConn.cancel({ sessionId })
      await vi.waitFor(() => expect(registry.get(sessionId)!.abortController!.signal.aborted).toBe(true))
      calls[0].release('throw')

      expect((await pending).stopReason).toBe('cancelled')
      expect(registry.get(sessionId)!.abortController).toBeNull()
    })

    it('leaves a newer turn controller in place when an older turn ends', async () => {
      const registry = new SessionRegistry()
      const { agent, calls } = createParkedAgent()
      const { clientConn, sessionId } = await start(registry, agent)

      const first = clientConn.prompt({ sessionId, prompt: [{ type: 'text', text: 'one' }] })
      await vi.waitFor(() => expect(calls).toHaveLength(1))
      const second = clientConn.prompt({ sessionId, prompt: [{ type: 'text', text: 'two' }] })
      await vi.waitFor(() => expect(calls).toHaveLength(2))
      const secondController = registry.get(sessionId)!.abortController

      // The second prompt aborted the first, so its stream now tears down.
      calls[0].release('throw')
      expect((await first).stopReason).toBe('cancelled')
      expect(registry.get(sessionId)!.abortController).toBe(secondController)
      expect(secondController!.signal.aborted).toBe(false)

      calls[1].release('return')
      expect((await second).stopReason).toBe('end_turn')
      expect(registry.get(sessionId)!.abortController).toBeNull()
    })
  })

  it('hands agentFactory the same session id it returns to the client', async () => {
    const seen: string[] = []
    const { clientConn } = createConnectionPair((sessionId: string) => {
      seen.push(sessionId)
      return createMockAgent()
    })

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })
    const { sessionId } = await clientConn.newSession({ cwd: '/p', mcpServers: [] })

    // The factory is where a SessionManager gets built, so if these two ever
    // diverge the snapshot is keyed to an id the client can never load.
    expect(seen).toEqual([sessionId])
  })

  it('generates session ids Strands will accept as storage keys', async () => {
    const { clientConn } = createConnectionPair(() => createMockAgent())

    await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })

    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const { sessionId } = await clientConn.newSession({ cwd: '/p', mcpServers: [] })
      ids.push(sessionId)
    }

    for (const id of ids) {
      // SessionManager throws on anything outside this set, and it throws from
      // inside the caller's factory where the cause is not obvious.
      expect(id).toMatch(STRANDS_SESSION_ID_PATTERN)
    }
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('round-trips a stored session id back through loadSession', async () => {
    const store = createMemoryStore()

    // First bridge creates the session, which is what populates the store.
    const first = createConnectionPair({
      agentFactory: () => createMockAgent(),
      sessionStore: store,
    })
    await first.clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })
    const created = await first.clientConn.newSession({ cwd: '/p', mcpServers: [] })

    // A second bridge shares the store but has no live session, so its listing
    // can only come from the store. That is the path a client hits after a
    // restart, and the only one where the store's id actually matters.
    const seen: string[] = []
    const second = createConnectionPair({
      agentFactory: (sessionId: string) => {
        seen.push(sessionId)
        const agent = createMockAgent()
        // A real Agent always has this; the bare mock does not, and
        // replayHistory walks it on load.
        ;(agent as any).messages = []
        return agent
      },
      sessionStore: store,
    })
    await second.clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })

    const listed = await second.clientConn.listSessions({ cwd: '/p' })
    expect(listed.sessions.map((s) => s.sessionId)).toEqual([created.sessionId])

    // What session/list reports has to be loadable as-is, and the id that
    // reaches the factory has to be that same string. A store that mapped
    // between an ACP id space and a Strands one fails here.
    await second.clientConn.loadSession({
      sessionId: listed.sessions[0]!.sessionId,
      cwd: '/p',
      mcpServers: [],
    })
    expect(seen).toEqual([created.sessionId])
  })

  it('loadSession keeps the stored updatedAt rather than the load time', async () => {
    const store = createMemoryStore()
    const updatedAt = '2020-01-02T03:04:05.000Z'
    await store.save({ sessionId: 'a'.repeat(32), cwd: '/p', title: 'old', updatedAt })

    const { clientConn } = createConnectionPair({
      agentFactory: () => Object.assign(createMockAgent(), { messages: [] }),
      sessionStore: store,
    })
    await clientConn.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    await clientConn.loadSession({ sessionId: 'a'.repeat(32), cwd: '/p', mcpServers: [] })

    const listed = await clientConn.listSessions({})
    expect(listed.sessions).toEqual([{ sessionId: 'a'.repeat(32), cwd: '/p', title: 'old', updatedAt }])
    expect((await store.list({}))[0]!.updatedAt).toBe(updatedAt)
  })

  it('loadSession of a live session keeps its timestamps', async () => {
    const { clientConn } = createConnectionPair(() => Object.assign(createMockAgent(), { messages: [] }))
    await clientConn.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await clientConn.newSession({ cwd: '/p', mcpServers: [] })
    const before = (await clientConn.listSessions({})).sessions[0]!.updatedAt

    await new Promise((r) => setTimeout(r, 10))
    await clientConn.loadSession({ sessionId, cwd: '/p', mcpServers: [] })

    expect((await clientConn.listSessions({})).sessions[0]!.updatedAt).toBe(before)
  })

})