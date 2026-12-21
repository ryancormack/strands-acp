// Drives examples/v2-demo.ts as an ACP v2 client and prints every wire frame.
// node examples/v2-demo-client.ts stdio [allow|reject|cancel]
// node examples/v2-demo-client.ts http [allow|reject|cancel] [url]
import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import * as v2 from '@agentclientprotocol/sdk/experimental/v2'
import { createHttpStream } from '@agentclientprotocol/sdk/experimental/http-client'

const [transport = 'stdio', answer = 'allow', url = 'http://127.0.0.1:8787/acp'] = process.argv.slice(2)

function logged(stream: v2.Stream): v2.Stream {
  const tap = (arrow: string) =>
    new TransformStream<v2.AnyMessage, v2.AnyMessage>({
      transform(message, controller) {
        console.log(`${arrow} ${JSON.stringify(message)}`)
        controller.enqueue(message)
      },
    })
  const outgoing = tap('->')
  void outgoing.readable.pipeTo(stream.writable)
  return { writable: outgoing.writable, readable: stream.readable.pipeThrough(tap('<-')) }
}

function openStream(): v2.Stream {
  if (transport === 'http') return createHttpStream(url, { headers: { authorization: 'Bearer dev' } })
  const server = spawn(process.execPath, [new URL('./v2-demo.ts', import.meta.url).pathname, 'stdio'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  return acp.ndJsonStream(Writable.toWeb(server.stdin), Readable.toWeb(server.stdout) as ReadableStream<Uint8Array>)
}

let cancelSession: (() => void) | undefined

const app = v2
  .client({ name: 'v2-demo-client' })
  .onNotification('session/update', () => {})
  .onRequest('session/request_permission', ({ signal }) => {
    if (answer === 'cancel') {
      cancelSession?.()
      return new Promise<v2.RequestPermissionResponse>((resolve) =>
        signal.addEventListener('abort', () => resolve({ outcome: { outcome: 'cancelled' } })),
      )
    }
    return { outcome: { outcome: 'selected', optionId: answer === 'reject' ? 'reject_once' : 'allow_once' } }
  })

await app.connectWith(logged(openStream()), async (agent) => {
  await agent.request('initialize', {
    protocolVersion: v2.PROTOCOL_VERSION,
    info: { name: 'v2-demo-client', version: '0.0.0' },
    capabilities: {},
  })
  const session = await agent.buildSession(process.cwd()).start()
  cancelSession = () => void agent.notify('session/cancel', { sessionId: session.sessionId })
  await session.prompt('remember to buy milk')
  for (;;) {
    const message = await session.nextUpdate()
    if (message.kind === 'stop') {
      console.error(`\nturn ended: ${message.stopReason}`)
      break
    }
  }
  session.dispose()
})
process.exit(0)
