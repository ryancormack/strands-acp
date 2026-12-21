// Serves a Strands Agent on Amazon Bedrock over ACP v1 and v2, using your AWS credentials (AWS_PROFILE, AWS_REGION).
// Build first (pnpm build), then: AWS_PROFILE=<profile> node examples/v2-bedrock.ts stdio | http [port]
import { createServer } from 'node:http'
import { appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent, tool } from '@strands-agents/sdk'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'
import { z } from 'zod'
import { createStdioServer } from '../dist/index.js'
import { createHttpHandler } from '../dist/http.js'

const MODEL_ID = process.env.BEDROCK_MODEL_ID ?? 'us.amazon.nova-pro-v1:0'
const REGION = process.env.AWS_REGION ?? 'us-east-1'
const NOTES_FILE = join(tmpdir(), 'strands-acp-demo-notes.md')

const currentTime = tool({
  name: 'current_time',
  description: 'Returns the current date and time in ISO 8601 format.',
  inputSchema: z.object({}),
  callback: () => new Date().toISOString(),
})

const saveNote = tool({
  name: 'save_note',
  description: 'Appends a short note to the user\'s notes file.',
  inputSchema: z.object({ note: z.string().describe('The note to save') }),
  callback: async ({ note }) => {
    await appendFile(NOTES_FILE, `- ${new Date().toISOString()} ${note}\n`)
    return `Saved to ${NOTES_FILE}`
  },
})

const config = {
  agentFactory: () =>
    new Agent({
      model: new BedrockModel({ modelId: MODEL_ID, region: REGION }),
      systemPrompt:
        'You are a concise assistant. Use current_time when asked about the date or time. ' +
        'Use save_note when the user asks you to remember or note something.',
      tools: [currentTime, saveNote],
      printer: false,
    }),
  // current_time runs freely; save_note writes to disk, so the client is asked first.
  permissions: { tools: { save_note: 'ask' as const } },
}

const [mode = 'stdio', port = '8789'] = process.argv.slice(2)
process.stderr.write(`Bedrock model ${MODEL_ID} in ${REGION}; notes go to ${NOTES_FILE}\n`)

if (mode === 'stdio') {
  createStdioServer(config)
} else if (mode === 'http') {
  const handler = createHttpHandler(config, {
    authenticate: (req) => (req.headers.get('authorization') === 'Bearer dev' ? { id: 'dev' } : null),
  })
  createServer((req, res) => (req.url?.startsWith('/acp') ? handler.node(req, res) : res.writeHead(404).end()))
    .listen(Number(port), '127.0.0.1', () => process.stderr.write(`ACP over HTTP on http://127.0.0.1:${port}/acp (Bearer dev)\n`))
} else {
  process.stderr.write('usage: node examples/v2-bedrock.ts stdio | http [port]\n')
  process.exit(2)
}
