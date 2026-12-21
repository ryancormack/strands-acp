import { Model, type ModelStreamEvent } from '@strands-agents/sdk'

export type ScriptedTurn = { toolUse?: { name: string; toolUseId: string; input: unknown }; text?: string }

/** A model that replays scripted turns without any network call, as in integration.test.ts. */
export class StubModel extends Model {
  private turnIndex = 0
  private config = {}

  constructor(private turns: ScriptedTurn[]) {
    super()
  }

  updateConfig(modelConfig: Record<string, unknown>): void {
    this.config = { ...this.config, ...modelConfig }
  }

  getConfig() {
    return this.config
  }

  stream(): AsyncIterable<ModelStreamEvent> {
    return this.scripted() as AsyncIterable<ModelStreamEvent>
  }

  private async *scripted(): AsyncGenerator<Record<string, unknown>> {
    const turn = this.turns[Math.min(this.turnIndex, this.turns.length - 1)]
    this.turnIndex += 1
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    if (turn.toolUse) {
      yield {
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: turn.toolUse.name, toolUseId: turn.toolUse.toolUseId },
      }
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(turn.toolUse.input) } }
      yield { type: 'modelContentBlockStopEvent' }
      yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
      return
    }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: turn.text ?? 'done' } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }
}
