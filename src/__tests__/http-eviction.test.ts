import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import type { Agent } from '@strands-agents/sdk'
import { createHttpHandler, type AcpHttpHandler } from '../http.js'

const created = vi.hoisted(() => ({ count: 0 }))

vi.mock('@agentclientprotocol/sdk/experimental/server', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agentclientprotocol/sdk/experimental/server')>()
  class CountingServer extends original.AcpServer {
    constructor(...args: ConstructorParameters<typeof original.AcpServer>) {
      super(...args)
      created.count++
    }
  }
  return { ...original, AcpServer: CountingServer }
})

const agent = () => ({ messages: [], stream: async function* () {}, cancel: vi.fn() }) as unknown as Agent

let handler: AcpHttpHandler | undefined

afterEach(async () => {
  await handler?.close()
  handler = undefined
})

const URL = 'http://localhost/acp'
const headers = { 'content-type': 'application/json', authorization: 'alice' }

async function initialize(): Promise<string> {
  const response = await handler!.fetch(
    new Request(URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} },
      }),
    }),
  )
  expect(response.status).toBe(200)
  return response.headers.get('acp-connection-id')!
}

async function disconnect(connectionId: string): Promise<void> {
  const response = await handler!.fetch(
    new Request(URL, { method: 'DELETE', headers: { ...headers, 'acp-connection-id': connectionId } }),
  )
  expect(response.ok).toBe(true)
}

describe('createHttpHandler caller servers', () => {
  it('keeps one server per caller while it has a connection and drops it after the last closes', async () => {
    handler = createHttpHandler(agent, { authenticate: (request) => ({ id: request.headers.get('authorization')! }) })
    const base = created.count

    const first = await initialize()
    const second = await initialize()
    expect(created.count - base).toBe(1)

    await disconnect(first)
    await initialize().then(disconnect)
    expect(created.count - base).toBe(1)

    await disconnect(second)
    await vi.waitFor(async () => {
      const before = created.count
      await initialize().then(disconnect)
      expect(created.count).toBe(before + 1)
    })
  })
})
