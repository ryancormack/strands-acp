import { describe, it, expect } from 'vitest'
import * as acp from '@agentclientprotocol/sdk'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import { Agent, tool } from '@strands-agents/sdk'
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
