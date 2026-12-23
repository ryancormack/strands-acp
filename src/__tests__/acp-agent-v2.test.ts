import { describe, it, expect } from 'vitest'
import * as acp from '@agentclientprotocol/sdk'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import { Agent, tool } from '@strands-agents/sdk'
import { makeSubagent } from '@strands-agents/sdk/vended-tools/subagent'
import { z } from 'zod'
import { createProtocolRouter } from '../acp-agent-v2.js'
import { connectClient } from './support/client.js'
import { StubModel } from './support/stub-model.js'

type Answer = 'allow_once' | 'reject_once' | 'hang'

function harness(answer: Answer = 'allow_once') {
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

  const router = createProtocolRouter({
    agentFactory: () =>
      new Agent({
        model: new StubModel([
          { toolUse: { name: 'write_file', toolUseId: 'call-1', input: { path: '/tmp/a.txt', content: 'hi' } } },
          { text: 'all done' },
        ]),
        tools: [writeFile],
        printer: false,
      }),
    permissions: { tools: { write_file: 'ask' } },
  })

  const clientToAgent = new TransformStream()
  const agentToClient = new TransformStream()
  router.connect(acp.ndJsonStream(agentToClient.writable, clientToAgent.readable))
  const stream = acp.ndJsonStream(clientToAgent.writable, agentToClient.readable)

  const updates: v2.SessionUpdate[] = []
  const permissions: v2.RequestPermissionRequest[] = []
  let permissionCancelled = false

  const app = v2
    .client({ name: 'test-client' })
    .onNotification('session/update', ({ params }) => {
      updates.push(params.update)
    })
    .onRequest('session/request_permission', ({ params, signal }) => {
      permissions.push(params)
      if (answer !== 'hang') return { outcome: { outcome: 'selected', optionId: answer } }
      return new Promise<v2.RequestPermissionResponse>((resolve) =>
        signal.addEventListener('abort', () => {
          permissionCancelled = true
          resolve({ outcome: { outcome: 'cancelled' } })
        }),
      )
    })

  return { stream, app, updates, permissions, sideEffects, cancelled: () => permissionCancelled }
}

const kinds = (updates: v2.SessionUpdate[]) =>
  updates.map((u) => {
    const kind = u.sessionUpdate as string
    if (kind === 'state_update') return `state:${(u as { state: string }).state}`
    if (kind === 'tool_call_update') return `tool:${(u as { status?: string }).status ?? '-'}`
    return kind
  })

async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5))
  if (!check()) throw new Error(`timed out waiting for ${label}`)
}

const isIdle = (u: v2.SessionUpdate) => u.sessionUpdate === 'state_update' && (u as { state: string }).state === 'idle'

async function start(h: ReturnType<typeof harness>) {
  const conn = h.app.connect(h.stream)
  const init = await conn.agent.request('initialize', {
    protocolVersion: v2.PROTOCOL_VERSION,
    info: { name: 'test-client', version: '0.0.0' },
    capabilities: {},
  })
  const { sessionId } = await conn.agent.request('session/new', { cwd: '/project' })
  return { conn, init, sessionId }
}

describe('ACP v2 over the protocol router', () => {
  it('v2 checklist #1: initialize negotiates v2 with required info and object capabilities', async () => {
    const { init } = await start(harness())
    expect(init.protocolVersion).toBe(2)
    expect(init.info.name).toBe('strands-acp-agent')
    expect(init.capabilities).toEqual({ session: { prompt: { image: {} } } })
  })

  it('v2 checklist #4: prompt returns a messageId at once, then running, requires_action, idle', async () => {
    const h = harness('allow_once')
    const { conn, sessionId } = await start(h)
    const { messageId } = await conn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'write a file' }],
    })
    // The response comes before the turn runs, so nothing is idle yet.
    expect(h.updates.some(isIdle)).toBe(false)
    await until(() => h.updates.some(isIdle), 'idle')

    expect(h.updates[0]).toMatchObject({ sessionUpdate: 'user_message', messageId })
    expect(kinds(h.updates)).toEqual([
      'user_message',
      'state:running',
      'tool:pending',
      'tool:pending',
      'state:requires_action',
      'state:running',
      'tool:in_progress',
      'tool:completed',
      'agent_message_chunk',
      'state:idle',
    ])
    expect(h.updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'end_turn' })
    expect(h.sideEffects).toEqual(['/tmp/a.txt'])
  })

  it('v2 checklist #5: agent message chunks carry a messageId distinct from the user message', async () => {
    const h = harness('allow_once')
    const { conn, sessionId } = await start(h)
    const { messageId } = await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.updates.some(isIdle), 'idle')
    const chunk = h.updates.find((u) => u.sessionUpdate === 'agent_message_chunk') as { messageId: string; content: unknown }
    expect(chunk.messageId).toEqual(expect.any(String))
    expect(chunk.messageId).not.toBe(messageId)
    expect(chunk.content).toEqual({ type: 'text', text: 'all done' })
  })

  it('v2 checklist #6: tool calls are tool_call_update upserts only', async () => {
    const h = harness('allow_once')
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.updates.some(isIdle), 'idle')
    expect(h.updates.some((u) => (u.sessionUpdate as string) === 'tool_call')).toBe(false)
    const tools = h.updates.filter((u) => u.sessionUpdate === 'tool_call_update')
    expect(tools[0]).toEqual({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', name: 'write_file', title: 'write_file', kind: 'edit', status: 'pending' })
    expect(tools[1]).toMatchObject({ rawInput: { path: '/tmp/a.txt', content: 'hi' }, locations: [{ path: '/tmp/a.txt' }] })
    expect(tools.at(-1)).toMatchObject({ status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'wrote /tmp/a.txt' } }] })
  })

  it('v2 checklist #9: permission carries title, description and a tool_call subject; reject cancels the call only', async () => {
    const h = harness('reject_once')
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.updates.some(isIdle), 'idle')

    expect(h.permissions).toHaveLength(1)
    expect(h.permissions[0]).toMatchObject({
      sessionId,
      title: 'Allow write_file?',
      description: expect.stringContaining('/tmp/a.txt'),
      subject: { type: 'tool_call', toolCall: { toolCallId: 'call-1', status: 'pending', kind: 'edit' } },
    })
    expect(h.sideEffects).toEqual([])
    const tools = h.updates.filter((u) => u.sessionUpdate === 'tool_call_update')
    expect(tools.at(-1)).toMatchObject({ toolCallId: 'call-1', status: 'cancelled' })
    // The model hears about the rejection and the turn still ends normally.
    expect(h.updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'end_turn' })
  })

  it('v2 checklist #4: session/cancel during a permission ends idle cancelled and withdraws the request', async () => {
    const h = harness('hang')
    const { conn, sessionId } = await start(h)
    await conn.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.permissions.length === 1, 'permission request')
    await conn.agent.notify('session/cancel', { sessionId })
    await until(() => h.updates.some(isIdle), 'idle')

    expect(h.cancelled()).toBe(true)
    expect(h.sideEffects).toEqual([])
    const tools = h.updates.filter((u) => u.sessionUpdate === 'tool_call_update')
    expect(tools.at(-1)).toMatchObject({ toolCallId: 'call-1', status: 'cancelled' })
    expect(h.updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'cancelled' })
  })

  it('a v1 client on the same router still gets v1', async () => {
    const h = harness()
    const updates: acp.SessionNotification[] = []
    const conn = connectClient(
      {
        requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } }),
        sessionUpdate: async (n) => void updates.push(n),
      },
      h.stream,
    )
    const init = await conn.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} })
    expect(init.protocolVersion).toBe(1)
    expect(init.agentCapabilities?.loadSession).toBe(true)
    const { sessionId } = await conn.newSession({ cwd: '/project', mcpServers: [] })
    const response = await conn.prompt({ sessionId, prompt: [{ type: 'text', text: 'go' }] })
    expect(response.stopReason).toBe('end_turn')
    expect(updates.some((u) => u.update.sessionUpdate === 'tool_call')).toBe(true)
  })
})

/**
 * A parent agent whose only tool delegates to a child agent that owns
 * `write_file`, through either `agent.asTool()` or the vended subagent tool.
 */
function delegatingHarness(via: 'asTool' | 'subagent', answer: Answer, policy: 'ask' | 'deny') {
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
  const childTurns = [
    { toolUse: { name: 'write_file', toolUseId: 'child-1', input: { path: '/tmp/child.txt', content: 'hi' } } },
    { text: 'child done' },
  ]
  const child = () => new Agent({ name: 'writer', model: new StubModel(childTurns), tools: [writeFile], printer: false })
  const parent = (name: string, input: Record<string, unknown>, delegate: unknown) =>
    new Agent({
      model: new StubModel([{ toolUse: { name, toolUseId: 'parent-1', input } }, { text: 'all done' }]),
      tools: [delegate as never],
      printer: false,
    })

  const h = harness(answer)
  const router = createProtocolRouter({
    agentFactory: () =>
      via === 'asTool'
        ? parent('writer', { input: 'write it' }, child().asTool({ name: 'writer', description: 'Delegates writing.' }))
        : parent('subagent', { task: 'write it' }, makeSubagent({ builder: child })),
    permissions: { default: 'allow', tools: { write_file: policy } },
  })
  const clientToAgent = new TransformStream()
  const agentToClient = new TransformStream()
  router.connect(acp.ndJsonStream(agentToClient.writable, clientToAgent.readable))
  return { ...h, stream: acp.ndJsonStream(clientToAgent.writable, agentToClient.readable), sideEffects }
}

const toolUpdates = (updates: v2.SessionUpdate[], toolCallId: string) =>
  updates.filter((u) => u.sessionUpdate === 'tool_call_update' && (u as { toolCallId: string }).toolCallId === toolCallId) as Array<
    v2.SessionUpdate & { status?: string }
  >

describe.each(['asTool', 'subagent'] as const)('v2 tool calls made by a child agent via %s', (via) => {
  async function prompt(h: ReturnType<typeof delegatingHarness>) {
    const started = await start(h)
    await started.conn.agent.request('session/prompt', { sessionId: started.sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await until(() => h.updates.some(isIdle), 'idle')
    return started
  }

  it('does not run a child tool the policy denies', async () => {
    const h = delegatingHarness(via, 'allow_once', 'deny')
    await prompt(h)

    expect(h.sideEffects).toEqual([])
    expect(h.permissions).toHaveLength(0)
    expect(toolUpdates(h.updates, 'child-1').at(-1)?.status).toBe('failed')
    expect(toolUpdates(h.updates, 'parent-1').at(-1)?.status).toBe('completed')
    expect(h.updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'end_turn' })
  })

  it('asks on the parent session before a child tool marked ask, and honours a rejection', async () => {
    const h = delegatingHarness(via, 'reject_once', 'ask')
    const { sessionId } = await prompt(h)

    expect(h.permissions).toHaveLength(1)
    expect(h.permissions[0]).toMatchObject({
      sessionId,
      title: 'Allow write_file?',
      subject: { type: 'tool_call', toolCall: { toolCallId: 'child-1', name: 'write_file', status: 'pending' } },
    })
    expect(kinds(h.updates)).toContain('state:requires_action')
    expect(h.sideEffects).toEqual([])
    expect(toolUpdates(h.updates, 'child-1').at(-1)?.status).toBe('cancelled')
    expect(toolUpdates(h.updates, 'parent-1').at(-1)?.status).toBe('completed')
  })

  it('runs a child tool marked ask once allowed, reports it as tool_call_update upserts, and replays it', async () => {
    const h = delegatingHarness(via, 'allow_once', 'ask')
    const { conn, sessionId } = await prompt(h)

    expect(h.permissions).toHaveLength(1)
    expect(h.sideEffects).toEqual(['/tmp/child.txt'])
    expect(h.updates.some((u) => (u.sessionUpdate as string) === 'tool_call')).toBe(false)

    const childUpdates = toolUpdates(h.updates, 'child-1')
    expect(childUpdates[0]).toMatchObject({ name: 'write_file', status: 'pending' })
    expect(childUpdates.at(-1)).toMatchObject({ status: 'completed' })
    // The parent's own call still completes after its child's.
    const parentUpdates = toolUpdates(h.updates, 'parent-1')
    expect(parentUpdates.at(-1)?.status).toBe('completed')
    expect(h.updates.lastIndexOf(parentUpdates.at(-1)!)).toBeGreaterThan(h.updates.lastIndexOf(childUpdates.at(-1)!))

    // History replays each call once as a whole entity in its final state.
    const live = h.updates.length
    await conn.agent.request('session/resume', { sessionId, cwd: '/project', replayFrom: { type: 'start' } })
    const replayed = h.updates.slice(live)
    expect(toolUpdates(replayed, 'parent-1')).toEqual([expect.objectContaining({ name: via === 'asTool' ? 'writer' : 'subagent', status: 'completed' })])
    expect(toolUpdates(replayed, 'child-1')).toEqual([
      expect.objectContaining({ name: 'write_file', rawInput: { path: '/tmp/child.txt', content: 'hi' }, status: 'completed' }),
    ])
  })
})
