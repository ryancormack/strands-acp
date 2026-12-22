import { describe, it, expect } from 'vitest'
import * as acp from '@agentclientprotocol/sdk'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import { Agent, tool, type Model } from '@strands-agents/sdk'
import { z } from 'zod'
import { createAgentAppV2, createProtocolRouter } from '../acp-agent-v2.js'
import { StubModel, type ScriptedTurn } from './support/stub-model.js'

// Tests named after the ACP v2 migration guide's agent checklist (protocol/v2/migration).

type Answer = (params: v2.RequestPermissionRequest, signal: AbortSignal) => Promise<v2.RequestPermissionResponse>

const select = (optionId: string): Answer => async () => ({ outcome: { outcome: 'selected', optionId } })

/** Never answers until the agent withdraws the request with $/cancel_request. */
const hang = (): { answer: Answer; withdrawn: () => boolean } => {
  let withdrawn = false
  const answer: Answer = (_params, signal) =>
    new Promise((resolve) =>
      signal.addEventListener('abort', () => {
        withdrawn = true
        resolve({ outcome: { outcome: 'cancelled' } })
      }),
    )
  return { answer, withdrawn: () => withdrawn }
}

const TOOL_TURNS: ScriptedTurn[] = [
  { toolUse: { name: 'write_file', toolUseId: 'call-1', input: { path: '/tmp/a.txt', content: 'hi' } } },
  { text: 'all done' },
]

class FailingModel extends StubModel {
  constructor() {
    super([])
  }
  override stream(): AsyncIterable<never> {
    return (async function* () {
      throw new Error('model exploded')
    })()
  }
}

function agentConfig(options: { model?: () => Model; ask?: boolean } = {}) {
  const sideEffects: string[] = []
  const writeFile = tool({
    name: 'write_file',
    description: 'Writes a file.',
    inputSchema: z.object({ path: z.string(), content: z.string() }),
    callback: ({ path }) => {
      sideEffects.push(path)
      return `wrote ${path}`
    },
  })
  const config = {
    agentFactory: () =>
      new Agent({ model: options.model?.() ?? new StubModel(TOOL_TURNS), tools: [writeFile], printer: false }),
    permissions: { tools: { write_file: options.ask === false ? ('allow' as const) : ('ask' as const) } },
  }
  return { config, sideEffects }
}

/** A typed v2 client on the router, recording updates and every method the agent sent. */
function harness(options: { answer?: Answer; model?: () => Model; ask?: boolean } = {}) {
  const { config, sideEffects } = agentConfig(options)
  const router = createProtocolRouter(config)
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
  router.connect(acp.ndJsonStream(agentToClient.writable, clientToAgent.readable))

  const agentMethods = new Set<string>()
  const decoder = new TextDecoder()
  const tap = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      for (const m of decoder.decode(chunk, { stream: true }).matchAll(/"method":"([^"]+)"/g)) agentMethods.add(m[1])
      controller.enqueue(chunk)
    },
  })
  const stream = acp.ndJsonStream(clientToAgent.writable, agentToClient.readable.pipeThrough(tap))

  const updates: v2.SessionUpdate[] = []
  const permissions: v2.RequestPermissionRequest[] = []
  const answer = options.answer ?? select('allow_once')
  const app = v2
    .client({ name: 'test-client' })
    .onNotification('session/update', ({ params }) => {
      updates.push(params.update)
    })
    .onRequest('session/request_permission', ({ params, signal }) => {
      permissions.push(params)
      return answer(params, signal)
    })

  return { router, stream, app, updates, permissions, sideEffects, agentMethods }
}

async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 5))
  if (!check()) throw new Error(`timed out waiting for ${label}`)
}

const isIdle = (u: v2.SessionUpdate) => u.sessionUpdate === 'state_update' && (u as { state: string }).state === 'idle'
const idleCount = (updates: v2.SessionUpdate[]) => updates.filter(isIdle).length

async function start(h: ReturnType<typeof harness>) {
  const conn = h.app.connect(h.stream)
  const init = await conn.agent.request('initialize', {
    protocolVersion: v2.PROTOCOL_VERSION,
    info: { name: 'test-client', version: '0.0.0' },
    capabilities: {},
  })
  const created = await conn.agent.request('session/new', { cwd: '/project' })
  return { conn, init, created, sessionId: created.sessionId }
}

type Raw = { id?: number; method?: string; result?: unknown; error?: { code: number; message: string; data?: unknown } }

/** A raw JSON-RPC peer, for checking error codes the typed client will not send. */
function rawPeer(app: { connect(stream: acp.Stream): unknown }) {
  const clientToAgent = new TransformStream()
  const agentToClient = new TransformStream()
  app.connect(acp.ndJsonStream(agentToClient.writable, clientToAgent.readable))
  const s = acp.ndJsonStream(clientToAgent.writable, agentToClient.readable)
  const writer = s.writable.getWriter()
  const reader = s.readable.getReader()
  const inbox: Raw[] = []
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      inbox.push(value as Raw)
    }
  })()
  let nextId = 0
  return {
    inbox,
    async request(method: string, params: unknown): Promise<Raw> {
      const id = ++nextId
      await writer.write({ jsonrpc: '2.0', id, method, params } as acp.AnyMessage)
      await until(() => inbox.some((m) => m.id === id && m.method === undefined), `response to ${method}`)
      return inbox.find((m) => m.id === id && m.method === undefined)!
    },
  }
}

const V2_INIT = { protocolVersion: 2, info: { name: 'raw', version: '0' }, capabilities: {} }

describe('ACP v2 agent migration checklist', () => {
  it('#1 initialize selects v2 for a newer requested version', async () => {
    const peer = rawPeer(createProtocolRouter(agentConfig().config))
    const res = await peer.request('initialize', { protocolVersion: 3, info: { name: 'future', version: '9' }, capabilities: {}, futureField: { x: 1 } })
    expect(res.result).toMatchObject({ protocolVersion: 2, info: { name: 'strands-acp-agent' } })
  })

  it('#1 a v2-only endpoint rejects a v1 initialize with -32022', async () => {
    const peer = rawPeer(createAgentAppV2(agentConfig().config))
    const res = await peer.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    expect(res.error).toMatchObject({ code: -32022, data: { requested: 1, supported: [2] } })
    const after = await peer.request('session/new', { cwd: '/project' })
    expect(after.error?.code).toBe(-32600)
  })

  it('#2 baseline session methods are implemented and close finishes cancelled work first', async () => {
    const pending = hang()
    const h = harness({ answer: pending.answer })
    const { conn, sessionId } = await start(h)
    const listed = await conn.agent.request('session/list', {})
    expect(listed.sessions.map((s) => s.sessionId)).toContain(sessionId)
    await conn.agent.request('session/resume', { sessionId, cwd: '/project' })
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.permissions.length === 1, 'permission request')

    await conn.agent.request('session/close', { sessionId })
    // The idle cancelled update arrived before the close response.
    expect(h.updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'cancelled' })
    expect(pending.withdrawn()).toBe(true)
    const after = await conn.agent.request('session/list', {})
    expect(after.sessions.map((s) => s.sessionId)).not.toContain(sessionId)
  })

  it('#2 a relative cwd on session/new, session/resume and session/list is rejected with -32602', async () => {
    const h = harness()
    const { conn, sessionId } = await start(h)
    await expect(conn.agent.request('session/new', { cwd: 'project' })).rejects.toMatchObject({ code: -32602 })
    await expect(conn.agent.request('session/resume', { sessionId, cwd: './project' })).rejects.toMatchObject({ code: -32602 })
    await expect(conn.agent.request('session/list', { cwd: 'project' })).rejects.toMatchObject({ code: -32602 })
    const listed = await conn.agent.request('session/list', { cwd: '/project' })
    expect(listed.sessions.map((s) => s.sessionId)).toEqual([sessionId])
  })

  it('#3 no authMethods are returned and auth/login is not served', async () => {
    const peer = rawPeer(createProtocolRouter(agentConfig().config))
    const init = await peer.request('initialize', V2_INIT)
    expect(init.result).not.toHaveProperty('authMethods')
    const login = await peer.request('auth/login', { methodId: 'x' })
    expect(login.error?.code).toBe(-32601)
  })

  it('#4 a prompt sent during active work is held, then inserted after idle', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const h = harness({ answer: async () => (await gate, { outcome: { outcome: 'selected', optionId: 'allow_once' } }) })
    const { conn, sessionId } = await start(h)
    const first = await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'one' }] })
    await until(() => h.permissions.length === 1, 'permission request')
    let secondId: string | undefined
    const second = conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'two' }] }).then((r) => (secondId = r.messageId))
    await new Promise((r) => setTimeout(r, 20))
    expect(secondId).toBeUndefined()

    release()
    await second
    await until(() => idleCount(h.updates) === 2, 'second idle')
    const users = h.updates.filter((u) => u.sessionUpdate === 'user_message') as { messageId: string }[]
    expect(users.map((u) => u.messageId)).toEqual([first.messageId, secondId])
    // The second user message is inserted only after the first turn went idle.
    const firstIdle = h.updates.findIndex(isIdle)
    expect(h.updates.indexOf(users[1] as v2.SessionUpdate)).toBeGreaterThan(firstIdle)
  })

  it('#4 session/cancel answers a held prompt with -32800 and ends the turn idle cancelled', async () => {
    const pending = hang()
    const h = harness({ answer: pending.answer })
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'one' }] })
    await until(() => h.permissions.length === 1, 'permission request')
    const held = conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'two' }] })
    await new Promise((r) => setTimeout(r, 10))
    await conn.agent.notify('session/cancel', { sessionId })

    await expect(held).rejects.toMatchObject({ code: -32800 })
    await until(() => h.updates.some(isIdle), 'idle')
    expect(h.updates.filter((u) => u.sessionUpdate === 'user_message')).toHaveLength(1)
    expect(h.updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'cancelled' })
  })

  it('#4 a failure after insertion is an idle error, not an error response', async () => {
    const h = harness({ model: () => new FailingModel() })
    const { conn, sessionId } = await start(h)
    const { messageId } = await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    expect(messageId).toEqual(expect.any(String))
    await until(() => h.updates.some(isIdle), 'idle')
    expect(h.updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'error', error: { code: -32603 } })
  })

  it('#4 a prompt with an unadvertised content type is rejected with -32602 and not inserted', async () => {
    const h = harness()
    const { conn, sessionId } = await start(h)
    await expect(
      conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'audio', mimeType: 'audio/wav', data: 'AAAA' }] }),
    ).rejects.toMatchObject({ code: -32602 })
    await new Promise((r) => setTimeout(r, 10))
    expect(h.updates.some((u) => u.sessionUpdate === 'user_message')).toBe(false)
  })

  it('#4 resource_link is baseline content and is accepted', async () => {
    const h = harness({ model: () => new StubModel([{ text: 'ok' }]) })
    const { conn, sessionId } = await start(h)
    const { messageId } = await conn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'resource_link', uri: 'file:///project/a.ts', name: 'a.ts' }],
    })
    await until(() => h.updates.some(isIdle), 'idle')
    expect(h.updates.at(-1)).toMatchObject({ stopReason: 'end_turn' })
    expect(h.updates[0]).toMatchObject({ sessionUpdate: 'user_message', messageId })
  })

  it('#4 a malformed idempotencyKey is rejected with -32602', async () => {
    const h = harness()
    const { conn, sessionId } = await start(h)
    await expect(
      conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }], idempotencyKey: '' }),
    ).rejects.toMatchObject({ code: -32602 })
    await expect(
      conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }], idempotencyKey: 'k'.repeat(256) }),
    ).rejects.toMatchObject({ code: -32602 })
  })

  it('#4 a retried idempotencyKey returns the recorded messageId without another insertion', async () => {
    const h = harness({ model: () => new StubModel([{ text: 'ok' }]) })
    const { conn, sessionId } = await start(h)
    const prompt = { sessionId, prompt: [{ type: 'text' as const, text: 'go' }], idempotencyKey: 'retry-1' }
    const first = await conn.agent.request('session/prompt', prompt)
    await until(() => h.updates.some(isIdle), 'idle')
    const second = await conn.agent.request('session/prompt', prompt)
    expect(second.messageId).toBe(first.messageId)
    await new Promise((r) => setTimeout(r, 20))
    expect(h.updates.filter((u) => u.sessionUpdate === 'user_message')).toHaveLength(1)
  })

  it('#5 every message chunk carries a messageId', async () => {
    const h = harness()
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.updates.some(isIdle), 'idle')
    const messages = h.updates.filter((u) => /message|thought/.test(u.sessionUpdate as string))
    expect(messages.length).toBeGreaterThan(1)
    for (const m of messages) expect((m as { messageId?: string }).messageId).toEqual(expect.any(String))
  })

  it('#9 an option that was not offered is not approval', async () => {
    const h = harness({ answer: select('_custom.yes') })
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.updates.some(isIdle), 'idle')
    expect(h.sideEffects).toEqual([])
    expect(h.updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'end_turn' })
  })

  it('#11 setup responses carry configOptions and session/set_mode is gone', async () => {
    const h = harness()
    const { conn, created, sessionId } = await start(h)
    expect(created.configOptions).toEqual([])
    const resumed = await conn.agent.request('session/resume', { sessionId, cwd: '/project' })
    expect(resumed.configOptions).toEqual([])
    const peer = rawPeer(h.router)
    await peer.request('initialize', V2_INIT)
    const setMode = await peer.request('session/set_mode', { sessionId, modeId: 'x' })
    expect(setMode.error?.code).toBe(-32601)
  })

  it('#12 resume with replayFrom start replays whole entities, then replay_complete, then the current state', async () => {
    const h = harness()
    const { conn, sessionId } = await start(h)
    const { messageId } = await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.updates.some(isIdle), 'idle')
    h.updates.length = 0

    await conn.agent.request('session/resume', { sessionId, cwd: '/project', replayFrom: { type: 'start' } })
    expect(h.updates.map((u) => u.sessionUpdate)).toEqual(['user_message', 'tool_call_update', 'agent_message', 'replay_complete', 'state_update'])
    expect(h.updates[0]).toMatchObject({ messageId, content: [{ type: 'text', text: 'go' }] })
    expect(h.updates[1]).toMatchObject({ toolCallId: 'call-1', name: 'write_file', status: 'completed', rawInput: { path: '/tmp/a.txt' } })
    expect(h.updates[2]).toMatchObject({ content: [{ type: 'text', text: 'all done' }] })
    expect(h.updates[4]).toMatchObject({ state: 'idle' })
  })

  it('#12 resume without replayFrom sends only the current state, and replays even an empty history', async () => {
    const h = harness()
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/resume', { sessionId, cwd: '/project' })
    expect(h.updates.map((u) => u.sessionUpdate)).toEqual(['state_update'])
    h.updates.length = 0
    await conn.agent.request('session/resume', { sessionId, cwd: '/project', replayFrom: { type: 'start' } })
    expect(h.updates.map((u) => u.sessionUpdate)).toEqual(['replay_complete', 'state_update'])

    const peer = rawPeer(h.router)
    await peer.request('initialize', V2_INIT)
    const load = await peer.request('session/load', { sessionId, cwd: '/project', mcpServers: [] })
    expect(load.error?.code).toBe(-32601)
  })

  it('#13 a tool turn makes no fs/* or terminal/* calls to the client', async () => {
    const h = harness({ ask: false })
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.updates.some(isIdle), 'idle')
    expect(h.sideEffects).toEqual(['/tmp/a.txt'])
    expect([...h.agentMethods]).toEqual(['session/update'])
  })

  it('#14 unadvertised, SSE and relative-command MCP servers are rejected with -32602', async () => {
    const h = harness()
    const { conn, sessionId } = await start(h)
    const servers = [
      { type: 'stdio', name: 'rel', command: 'node', args: [], env: [] },
      { type: 'stdio', name: 'abs', command: '/usr/bin/node', args: [], env: [] },
      { type: 'sse', name: 'sse', url: 'https://example.com/sse', headers: [] },
      { type: 'http', name: 'http', url: 'https://example.com/mcp', headers: [] },
    ]
    for (const server of servers) {
      await expect(
        conn.agent.request('session/new', { cwd: '/project', mcpServers: [server] as v2.McpServer[] }),
      ).rejects.toMatchObject({ code: -32602 })
    }
    await expect(
      conn.agent.request('session/resume', { sessionId, cwd: '/project', mcpServers: [servers[1]] as v2.McpServer[] }),
    ).rejects.toMatchObject({ code: -32602 })
  })

  it('#15 setup responses carry availableCommands', async () => {
    const h = harness()
    const { conn, created, sessionId } = await start(h)
    expect(created.availableCommands).toEqual([])
    const resumed = await conn.agent.request('session/resume', { sessionId, cwd: '/project' })
    expect(resumed.availableCommands).toEqual([])
  })

  it('#16 an unknown permission outcome variant fails closed without breaking the turn', async () => {
    const h = harness({ answer: async () => ({ outcome: { outcome: '_custom.maybe' } }) as unknown as v2.RequestPermissionResponse })
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.updates.some(isIdle), 'idle')
    expect(h.sideEffects).toEqual([])
    expect(h.updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'end_turn' })
  })

  it('#20 every state_update reports an empty background list, and no tool call is paused or cancellable', async () => {
    const h = harness()
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/resume', { sessionId, cwd: '/project' })
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.updates.some(isIdle) && h.updates.filter((u) => u.sessionUpdate === 'state_update').length > 4, 'idle')
    await conn.agent.request('session/resume', { sessionId, cwd: '/project' })

    const states = h.updates.filter((u) => u.sessionUpdate === 'state_update')
    expect(states.map((u) => (u as { state: string }).state)).toEqual(['idle', 'running', 'requires_action', 'running', 'idle', 'idle'])
    for (const s of states) expect((s as { background?: unknown }).background).toEqual([])
    const tools = h.updates.filter((u) => u.sessionUpdate === 'tool_call_update') as v2.ToolCallUpdate[]
    expect(tools.length).toBeGreaterThan(0)
    for (const t of tools) {
      expect(t.status).not.toBe('paused')
      expect(t.capabilities?.cancel ?? null).toBeNull()
    }
  })

  it('#20 tool_call/cancel and terminal/cancel answer -32602 for items that are not cancellable, -32002 for an unknown session', async () => {
    const pending = hang()
    const h = harness({ answer: pending.answer })
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.permissions.length === 1, 'permission request')

    const peer = rawPeer(h.router)
    await peer.request('initialize', V2_INIT)
    const live = await peer.request('tool_call/cancel', { sessionId, toolCallId: 'call-1' })
    expect(live.error?.code).toBe(-32602)
    const unknownCall = await peer.request('tool_call/cancel', { sessionId, toolCallId: 'nope' })
    expect(unknownCall.error?.code).toBe(-32602)
    const terminal = await peer.request('terminal/cancel', { sessionId, terminalId: 'nope' })
    expect(terminal.error?.code).toBe(-32602)
    const missing = await peer.request('tool_call/cancel', { sessionId: 'not-a-session', toolCallId: 'call-1' })
    expect(missing.error).toMatchObject({ code: -32002, data: { sessionId: 'not-a-session' } })
    const missingTerminal = await peer.request('terminal/cancel', { sessionId: 'not-a-session', terminalId: 't' })
    expect(missingTerminal.error).toMatchObject({ code: -32002, data: { sessionId: 'not-a-session' } })

    // Refusing the per-item cancel leaves the turn as it was.
    expect(pending.withdrawn()).toBe(false)
    expect(h.updates.some(isIdle)).toBe(false)
    await conn.agent.notify('session/cancel', { sessionId })
    await until(() => h.updates.some(isIdle), 'idle')
    expect(h.updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'cancelled', background: [] })
    expect(h.sideEffects).toEqual([])
  })

  it('#17 required error codes: -32600 before init and for a late initialize, -32601, -32002 with sessionId', async () => {
    const peer = rawPeer(createProtocolRouter(agentConfig().config))
    const early = await peer.request('session/new', { cwd: '/project' })
    expect(early.error?.code).toBe(-32600)
    await peer.request('initialize', V2_INIT)
    const unknown = await peer.request('session/nope', {})
    expect(unknown.error?.code).toBe(-32601)
    const missing = await peer.request('session/prompt', { sessionId: 'not-a-session', prompt: [{ type: 'text', text: 'hi' }] })
    expect(missing.error).toMatchObject({ code: -32002, data: { sessionId: 'not-a-session' } })
    const late = await peer.request('initialize', V2_INIT)
    expect(late.error?.code).toBe(-32600)
  })
})
