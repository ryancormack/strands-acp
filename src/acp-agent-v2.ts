import type * as acp from '@agentclientprotocol/sdk'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import type { Agent } from '@strands-agents/sdk'

import {
  createAgentApp,
  generateSessionId,
  PACKAGE_VERSION,
  releaseAgent,
  trackTurn,
  type AcpBridgeConfig,
  type Principal,
  type SessionContext,
} from './acp-agent.js'
import { extractLocations, inferToolKind, mapStopReason, mapToolResultContent } from './mapping.js'
import { interpretPermissionResponse, PERMISSION_OPTIONS, resolveDecision } from './permissions.js'
import { toStrandsInput } from './prompt-input.js'
import { SessionRegistry, type Session } from './session-registry.js'
import { deriveTitle } from './session-store.js'
import { runTurn, type ToolGateResult, type TurnSink } from './turn-engine.js'

type Config = ((sessionId: string) => Agent) | AcpBridgeConfig

/** A prompt that arrived while a turn was running, not yet inserted. */
interface HeldPrompt {
  params: v2.PromptRequest
  client: v2.AgentContext
  insert(response: v2.PromptResponse): void
  reject(error: unknown): void
}

/** v2-only state kept beside the shared session record. */
interface TurnState {
  turn?: { controller: AbortController; done: Promise<void> }
  held: HeldPrompt[]
  // shortcut: history and idempotency keys live in memory only, so replay and retries do not survive a restart.
  history: v2.SessionUpdate[]
  keys: Map<string, Promise<v2.PromptResponse>>
  /** The last state_update sent, which resume reports as current. */
  current?: v2.SessionUpdate
  /** Set while a replay is being sent; live updates wait for it. */
  replaying?: Promise<void>
}

const CAPABILITIES: v2.AgentCapabilities = { session: { prompt: { image: {} } } }
// text and resource_link are baseline in v2; anything else must be advertised.
const PROMPT_TYPES = new Set(['text', 'resource_link', 'image'])

const newTurnState = (): TurnState => ({ held: [], history: [], keys: new Map() })

/** Folds a live update into the session's replayable history as whole entities. */
function record(history: v2.SessionUpdate[], update: v2.SessionUpdate): void {
  const u = update as { sessionUpdate: string; messageId?: string; toolCallId?: string; content?: unknown }
  if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') {
    const kind = u.sessionUpdate === 'agent_message_chunk' ? 'agent_message' : 'agent_thought'
    const entry = history.find((h) => h.sessionUpdate === kind && (h as { messageId: string }).messageId === u.messageId) as
      | { content: unknown[] }
      | undefined
    if (entry) entry.content.push(u.content)
    else history.push({ sessionUpdate: kind, messageId: u.messageId!, content: [u.content] } as v2.SessionUpdate)
    return
  }
  if (u.sessionUpdate === 'tool_call_update') {
    const entry = history.find((h) => h.sessionUpdate === 'tool_call_update' && (h as { toolCallId: string }).toolCallId === u.toolCallId)
    if (entry) Object.assign(entry, Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined)))
    else history.push({ ...update })
    return
  }
  if (u.sessionUpdate === 'user_message') history.push({ ...update })
}

/** Rejects content v2 says must be refused before insertion, then converts it. */
function promptInput(prompt: v2.PromptRequest['prompt']): ReturnType<typeof toStrandsInput> {
  const unsupported = prompt.find((block) => !PROMPT_TYPES.has(block.type))
  if (unsupported) throw v2.RequestError.invalidParams(undefined, `Unsupported content type '${unsupported.type}'`)
  // Strands has no link block; the model gets the link as text.
  const blocks = prompt.map((block) =>
    block.type === 'resource_link' ? { type: 'text' as const, text: (block as { uri: string }).uri } : block,
  )
  try {
    return toStrandsInput(blocks)
  } catch (err) {
    throw v2.RequestError.invalidParams(undefined, err instanceof Error ? err.message : String(err))
  }
}

/** v2 requires -32602 for a relative cwd; POSIX or Windows absolute, as the SDK checks MCP commands. */
function assertAbsoluteCwd(cwd: unknown): void {
  if (typeof cwd !== 'string' || !/^(?:[\\/]|[A-Za-z]:[\\/])/.test(cwd)) {
    throw v2.RequestError.invalidParams({ cwd }, `cwd must be an absolute path: ${String(cwd)}`)
  }
}

function validKey(key: unknown): key is string | null | undefined {
  return key == null || (typeof key === 'string' && key.length >= 1 && key.length <= 255)
}

/** Translates ACP v2 requests into Strands agent calls, sharing the v1 building blocks. */
class AcpAgentV2 {
  private readonly sessions: SessionRegistry
  private readonly turns = new Map<string, TurnState>()
  private readonly agentFactory: AcpBridgeConfig['agentFactory']
  private readonly config: AcpBridgeConfig | undefined
  private readonly context: SessionContext

  constructor(config: Config, private readonly principal: Principal | undefined, sessions: SessionRegistry) {
    this.context = principal ? { principal } : {}
    this.config = typeof config === 'function' ? undefined : config
    this.agentFactory = typeof config === 'function' ? (id) => config(id) : config.agentFactory
    this.sessions = sessions
  }

  initialize(): v2.InitializeResponse {
    return {
      protocolVersion: v2.PROTOCOL_VERSION,
      info: { name: 'strands-acp-agent', version: PACKAGE_VERSION },
      capabilities: CAPABILITIES,
    }
  }

  newSession(params: v2.NewSessionRequest): v2.NewSessionResponse {
    assertAbsoluteCwd(params.cwd)
    // shortcut: no MCP transports are advertised, so any mcpServers entry is rejected.
    v2.assertSupportedMcpServers(params.mcpServers, CAPABILITIES.session?.mcp)
    const sessionId = generateSessionId()
    // The factory takes the v1 request shape; cwd is all it carries here.
    const sessionParams = { cwd: params.cwd, mcpServers: [] } as acp.NewSessionRequest
    this.sessions.set(sessionId, {
      agent: this.agentFactory(sessionId, sessionParams, this.context),
      owner: this.principal?.id,
      permissionOverrides: new Map(),
      abortController: null,
      cwd: params.cwd,
      createdAt: new Date(),
      lastUpdated: new Date(),
      title: null,
      params: sessionParams,
    })
    this.turns.set(sessionId, newTurnState())
    return { sessionId, configOptions: [], availableCommands: [] }
  }

  /** Replays retained history when asked, then always sends the current state before responding. */
  async resumeSession(params: v2.ResumeSessionRequest, client: v2.AgentContext): Promise<v2.ResumeSessionResponse> {
    const { session, state } = this.owned(params.sessionId)
    assertAbsoluteCwd(params.cwd)
    v2.assertSupportedMcpServers(params.mcpServers, CAPABILITIES.session?.mcp)
    const replayFrom = params.replayFrom
    if (replayFrom != null && replayFrom.type !== 'start') {
      throw v2.RequestError.invalidParams(undefined, `Unsupported replayFrom type '${replayFrom.type}'`)
    }
    session.cwd = params.cwd
    const { sessionId } = params
    const send = (update: v2.SessionUpdate) => client.notify('session/update', { sessionId, update })

    if (replayFrom != null) {
      let release!: () => void
      state.replaying = new Promise<void>((resolve) => (release = resolve))
      try {
        for (const update of state.history.map((h) => structuredClone(h))) await send(update)
        await send({ sessionUpdate: 'replay_complete' })
      } finally {
        state.replaying = undefined
        release()
      }
    }
    await send(state.current ?? { sessionUpdate: 'state_update', state: 'idle', background: [] })
    return { configOptions: [], availableCommands: [] }
  }

  private owned(sessionId: string): { session: Session; state: TurnState } {
    const session = this.sessions.get(sessionId)
    const state = this.turns.get(sessionId)
    if (!session || !state || session.owner !== this.principal?.id) throw v2.RequestError.sessionNotFound(sessionId)
    return { session, state }
  }

  listSessions(params: v2.ListSessionsRequest): v2.ListSessionsResponse {
    if (params.cwd != null) assertAbsoluteCwd(params.cwd)
    const sessions = [...this.sessions.entries()]
      .filter(([id, s]) => this.turns.has(id) && s.owner === this.principal?.id)
      .filter(([, s]) => params.cwd == null || s.cwd === params.cwd)
      .map(([sessionId, s]) => ({ sessionId, cwd: s.cwd, title: s.title, updatedAt: s.lastUpdated.toISOString() }))
    return { sessions }
  }

  async closeSession(params: v2.CloseSessionRequest): Promise<v2.CloseSessionResponse> {
    const session = this.sessions.get(params.sessionId)
    const state = this.turns.get(params.sessionId)
    if (!session || !state || session.owner !== this.principal?.id) return {}
    await this.cancelTurn(session, state)
    this.sessions.delete(params.sessionId)
    this.turns.delete(params.sessionId)
    await releaseAgent(session.agent)
    return {}
  }

  async cancel(params: v2.CancelSessionNotification): Promise<void> {
    const session = this.sessions.get(params.sessionId)
    const state = this.turns.get(params.sessionId)
    if (session && state && session.owner === this.principal?.id) await this.cancelTurn(session, state)
  }

  /** Held prompts were never inserted, so they get -32800; the running turn ends idle `cancelled`. */
  private async cancelTurn(session: Session, state: TurnState): Promise<void> {
    for (const held of state.held.splice(0)) held.reject(v2.RequestError.requestCancelled())
    if (!state.turn) return
    session.agent.cancel()
    state.turn.controller.abort()
    await state.turn.done
  }

  /** No tool call or terminal advertises `capabilities.cancel`, so none can be cancelled one by one. */
  cancelItem(sessionId: string, item: string): never {
    this.owned(sessionId)
    throw v2.RequestError.invalidParams(undefined, `${item} is unknown or not cancellable`)
  }

  prompt(params: v2.PromptRequest, client: v2.AgentContext, signal: AbortSignal): v2.PromptResponse | Promise<v2.PromptResponse> {
    const { session, state } = this.owned(params.sessionId)
    const key = params.idempotencyKey
    if (!validKey(key)) throw v2.RequestError.invalidParams(undefined, 'idempotencyKey must be a string of 1 to 255 characters')
    const known = key == null ? undefined : state.keys.get(key)
    if (known) return known
    // Validates content before insertion, so a bad prompt is an error response, not an idle error.
    const input = promptInput(params.prompt)
    const response = this.insertOrHold(params, client, signal, session, state, input)
    if (key != null) {
      state.keys.set(key, response)
      response.catch(() => state.keys.delete(key))
    }
    return response
  }

  private insertOrHold(
    params: v2.PromptRequest,
    client: v2.AgentContext,
    signal: AbortSignal,
    session: Session,
    state: TurnState,
    input: ReturnType<typeof toStrandsInput>,
  ): Promise<v2.PromptResponse> {
    if (!state.turn) return Promise.resolve(this.insert(params, client, session, state, input))

    return new Promise<v2.PromptResponse>((resolve, reject) => {
      const held: HeldPrompt = { params, client, insert: resolve, reject }
      state.held.push(held)
      // $/cancel_request withdraws a prompt that is still held.
      signal.addEventListener('abort', () => {
        const index = state.held.indexOf(held)
        if (index === -1) return
        state.held.splice(index, 1)
        reject(v2.RequestError.requestCancelled())
      }, { once: true })
    })
  }

  private insert(
    params: v2.PromptRequest,
    client: v2.AgentContext,
    session: Session,
    state: TurnState,
    input: ReturnType<typeof toStrandsInput>,
  ): v2.PromptResponse {
    if (session.title === null) session.title = deriveTitle(params.prompt as acp.ContentBlock[])
    const messageId = crypto.randomUUID()
    const controller = new AbortController()
    session.abortController = controller

    // The prompt response is written after this returns; start the turn on the next task so it goes first.
    const responseSent = new Promise<void>((resolve) => setTimeout(resolve, 0))
    const turn = {
      controller,
      done: responseSent
        .then(() => this.runV2Turn(params, client, session, state, controller.signal, messageId, input))
        .catch((err) => {
          process.stderr.write(`strands-acp: could not report v2 turn: ${String(err)}\n`)
        })
        .finally(() => {
          if (state.turn !== turn) return
          state.turn = undefined
          session.abortController = null
          const next = state.held.shift()
          if (!next) return
          try {
            next.insert(this.insert(next.params, next.client, session, state, promptInput(next.params.prompt)))
          } catch (err) {
            next.reject(err)
          }
        }),
    }
    state.turn = turn
    return { messageId }
  }

  private async runV2Turn(
    params: v2.PromptRequest,
    client: v2.AgentContext,
    session: Session,
    state: TurnState,
    signal: AbortSignal,
    userMessageId: string,
    input: ReturnType<typeof toStrandsInput>,
  ): Promise<void> {
    const { sessionId } = params
    const send = async (update: v2.SessionUpdate) => {
      // shortcut: live updates go to the connection that sent the prompt, not one that resumed later.
      if (state.replaying) await state.replaying
      // All work is foreground, so every state update reports an empty background list.
      if (update.sessionUpdate === 'state_update') update = state.current = { ...update, background: [] }
      else record(state.history, update)
      await client.notify('session/update', { sessionId, update })
    }
    const idle = (completion: v2.IdleStateUpdate) => send({ sessionUpdate: 'state_update', state: 'idle', ...completion })

    const sink = this.v2TurnSink(sessionId, session, state, client, signal, send)
    try {
      await send({ sessionUpdate: 'user_message', messageId: userMessageId, content: params.prompt })
      await send({ sessionUpdate: 'state_update', state: 'running' })
      const invocationState = { acp: { sessionId, ...this.context } }
      const run = runTurn(session.agent, input, signal, sink, invocationState)
      trackTurn(session.agent, run)
      const result = await run
      session.lastUpdated = new Date()
      if (signal.aborted || result.outcome === 'aborted') {
        await sink.cancelOpenToolCalls()
        await idle({ stopReason: 'cancelled' })
        return
      }
      // v1 and v2 share the stop reason values.
      await idle({ stopReason: mapStopReason(result.stopReason ?? 'endTurn') } as v2.IdleStateUpdate)
    } catch (err) {
      await sink.cancelOpenToolCalls()
      if (signal.aborted) {
        await idle({ stopReason: 'cancelled' })
        return
      }
      // After insertion a failure is reported on idle, never as a prompt error.
      const error = err instanceof v2.RequestError ? err : v2.RequestError.internalError(undefined, err instanceof Error ? err.message : String(err))
      await idle({ stopReason: 'error', error: error.toErrorResponse() })
    }
  }

  /**
   * Renders a turn as v2 updates. Every tool call goes out as `tool_call_update`
   * upserts, and each agent message or thought carries its own messageId.
   */
  private v2TurnSink(
    sessionId: string,
    session: Session,
    state: TurnState,
    client: v2.AgentContext,
    signal: AbortSignal,
    send: (update: v2.SessionUpdate) => Promise<void>,
  ): TurnSink & { cancelOpenToolCalls(): Promise<void> } {
    let agentMessageId: string | undefined
    let thoughtId: string | undefined
    const open = new Set<string>()
    const toolKinds = this.config?.toolKinds
    const permissions = this.config?.permissions
    const newId = () => crypto.randomUUID()
    const toolUpdate = (toolCallId: string, patch: Omit<v2.ToolCallUpdate, 'toolCallId'>) =>
      send({ sessionUpdate: 'tool_call_update', toolCallId, ...patch })
    const close = async (toolCallId: string, status: 'failed' | 'cancelled') => {
      open.delete(toolCallId)
      await toolUpdate(toolCallId, { status })
    }

    return {
      textDelta: async (text) => {
        agentMessageId ??= newId()
        await send({ sessionUpdate: 'agent_message_chunk', messageId: agentMessageId, content: { type: 'text', text } })
      },
      thoughtDelta: async (text) => {
        thoughtId ??= newId()
        await send({ sessionUpdate: 'agent_thought_chunk', messageId: thoughtId, content: { type: 'text', text } })
      },
      toolStarted: async ({ toolUseId, name }) => {
        // Text after a tool call is a new agent message.
        agentMessageId = undefined
        thoughtId = undefined
        open.add(toolUseId)
        await toolUpdate(toolUseId, { name, title: name, kind: inferToolKind(name, toolKinds), status: 'pending' })
      },
      beforeToolCall: async (toolUse, priorCancel): Promise<ToolGateResult> => {
        const { toolUseId, name } = toolUse
        const kind = inferToolKind(name, toolKinds)
        const locations = extractLocations(toolUse.input, kind)
        const rawInput = toolUse.input
        const announce = { name, title: name, kind, rawInput, ...(locations.length > 0 ? { locations } : {}) }
        open.add(toolUseId)

        // An intervention handler already refused it; its reason stays the one the model gets.
        if (priorCancel) {
          await toolUpdate(toolUseId, { ...announce, status: 'failed' })
          open.delete(toolUseId)
          return { allowed: false }
        }

        const decision = resolveDecision(name, permissions, session.permissionOverrides)
        if (decision === 'deny') {
          await toolUpdate(toolUseId, { ...announce, status: 'failed' })
          open.delete(toolUseId)
          return { allowed: false, reason: `Tool '${name}' is not permitted by policy.` }
        }

        if (decision === 'ask') {
          await toolUpdate(toolUseId, { ...announce, status: 'pending' })
          await send({ sessionUpdate: 'state_update', state: 'requires_action' })
          let response: v2.RequestPermissionResponse
          try {
            response = await client.request(
              'session/request_permission',
              {
                sessionId,
                title: `Allow ${name}?`,
                description: `The agent wants to run '${name}' with ${JSON.stringify(rawInput)}.`,
                subject: { type: 'tool_call', toolCall: { toolCallId: toolUseId, ...announce, status: 'pending' } },
                options: [...PERMISSION_OPTIONS],
              },
              // session/cancel aborts this, which sends $/cancel_request and stops waiting.
              { cancellationSignal: signal, stopWaitingOnCancel: true },
            )
          } catch (err) {
            if (!signal.aborted) throw err
            await close(toolUseId, 'cancelled')
            return { allowed: false, reason: 'The user cancelled this request.' }
          }
          await send({ sessionUpdate: 'state_update', state: 'running' })

          const outcome = interpretPermissionResponse(response as acp.RequestPermissionResponse)
          if (outcome.remember) session.permissionOverrides.set(name, outcome.remember)
          // v2: a rejection or a dismissed prompt stops this call only, not the turn.
          if (!outcome.allowed) {
            await close(toolUseId, 'cancelled')
            return {
              allowed: false,
              reason: outcome.cancelled ? 'The user cancelled this request.' : `The user rejected running '${name}'.`,
            }
          }
          await toolUpdate(toolUseId, { status: 'in_progress' })
          return { allowed: true }
        }

        await toolUpdate(toolUseId, { ...announce, status: 'in_progress' })
        return { allowed: true }
      },
      toolFinished: async ({ toolUseId, failed, result }) => {
        // A call refused at the gate was already given its final status.
        if (!open.delete(toolUseId)) return
        const content = mapToolResultContent(result) as v2.ToolCallContent[]
        await toolUpdate(toolUseId, { status: failed ? 'failed' : 'completed', ...(content.length > 0 ? { content } : {}) })
      },
      cancelOpenToolCalls: async () => {
        for (const id of [...open]) await close(id, 'cancelled')
      },
    }
  }
}

/**
 * Builds an ACP v2 agent app for a Strands agent. ACP v2 is a draft, so this
 * follows `@agentclientprotocol/sdk/experimental/v2` and may change with it.
 */
export function createAgentAppV2(
  config: Config,
  options: { principal?: Principal; sessions?: SessionRegistry } = {},
): v2.AgentApp {
  const sessions = options.sessions ?? new SessionRegistry()
  const bridge = new AcpAgentV2(config, options.principal, sessions)

  return v2
    .agent({ name: 'strands-acp-v2' })
    .onRequest('initialize', () => bridge.initialize())
    .onRequest('session/new', ({ params }) => bridge.newSession(params))
    .onRequest('session/list', ({ params }) => bridge.listSessions(params))
    .onRequest('session/resume', ({ params, client }) => bridge.resumeSession(params, client))
    .onRequest('session/close', ({ params }) => bridge.closeSession(params))
    .onRequest('session/prompt', ({ params, client, signal }) => bridge.prompt(params, client, signal))
    .onNotification('session/cancel', ({ params }) => bridge.cancel(params))
    .onRequest('tool_call/cancel', ({ params }) => bridge.cancelItem(params.sessionId, `Tool call '${params.toolCallId}'`))
    .onRequest('terminal/cancel', ({ params }) => bridge.cancelItem(params.sessionId, `Terminal '${params.terminalId}'`))
}

/**
 * Serves v1 and v2 on one endpoint: the SDK's router picks the version from
 * `initialize`, so a v1 client gets exactly the v1 app.
 */
export function createProtocolRouter(
  config: Config,
  options: { principal?: Principal; v2Sessions?: SessionRegistry } = {},
): v2.AgentProtocolRouter {
  return v2
    .agentProtocolRouter()
    .withV1(createAgentApp(config, { principal: options.principal }))
    .withV2(createAgentAppV2(config, { principal: options.principal, sessions: options.v2Sessions }))
}
