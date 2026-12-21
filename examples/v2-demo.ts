// Serves a real Strands Agent over ACP v1 and v2 with a scripted model, so no credentials are needed.
// Build first (pnpm build), then: node examples/v2-demo.ts stdio | node examples/v2-demo.ts http [port]
import { createServer } from 'node:http'
import { Agent, Model, tool, type Message, type ModelStreamEvent } from '@strands-agents/sdk'
import { z } from 'zod'
import { createStdioServer } from '../dist/index.js'
import { createHttpHandler } from '../dist/http.js'

/** Calls write_note for each user prompt, then reports the tool result in a few streamed chunks. */
class ScriptedModel extends Model {
  private config = {}
  private calls = 0

  updateConfig(modelConfig: Record<string, unknown>): void {
    this.config = { ...this.config, ...modelConfig }
  }

  getConfig() {
    return this.config
  }

  stream(messages: Message[]): AsyncIterable<ModelStreamEvent> {
    return this.scripted(messages) as AsyncIterable<ModelStreamEvent>
  }

  private async *scripted(messages: Message[]): AsyncGenerator<Record<string, unknown>> {
    const last = messages.at(-1)
    const blocks = (last?.content ?? []) as Array<{ type: string; text?: string; status?: string; content?: Array<{ text?: string }> }>
    const result = blocks.find((b) => b.type === 'toolResultBlock')
    yield { type: 'modelMessageStartEvent', role: 'assistant' }

    if (!result) {
      const note = blocks.find((b) => b.type === 'textBlock')?.text ?? 'hello'
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: 'write_note', toolUseId: `call-${++this.calls}` } }
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify({ path: '/tmp/demo-note.txt', note }) } }
      yield { type: 'modelContentBlockStopEvent' }
      yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
      return
    }

    const outcome = result.status === 'error' ? `I could not save the note: ${result.content?.[0]?.text ?? 'refused'}` : 'Saved your note.'
    yield { type: 'modelContentBlockStartEvent' }
    for (const word of outcome.split(/(?<= )/)) {
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: word } }
    }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }
}

const writeNote = tool({
  name: 'write_note',
  description: 'Saves a note to a file.',
  inputSchema: z.object({ path: z.string(), note: z.string() }),
  // Pretends to write, so the demo has no side effects.
  callback: ({ path, note }) => `saved ${note.length} chars to ${path}`,
})

const config = {
  agentFactory: () => new Agent({ model: new ScriptedModel(), tools: [writeNote], printer: false }),
  permissions: { tools: { write_note: 'ask' as const } },
}

const [mode = 'stdio', port = '8787'] = process.argv.slice(2)

if (mode === 'stdio') {
  createStdioServer(config)
} else if (mode === 'http') {
  const handler = createHttpHandler(config, {
    authenticate: (req) => (req.headers.get('authorization') === 'Bearer dev' ? { id: 'dev' } : null),
  })
  createServer((req, res) => (req.url?.startsWith('/acp') ? handler.node(req, res) : res.writeHead(404).end()))
    .listen(Number(port), '127.0.0.1', () => process.stderr.write(`ACP over HTTP on http://127.0.0.1:${port}/acp (Bearer dev)\n`))
} else {
  process.stderr.write('usage: node examples/v2-demo.ts stdio | http [port]\n')
  process.exit(2)
}
