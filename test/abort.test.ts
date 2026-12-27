// Cancellation tests — exercises agent.abort(), the per-call signal,
// and the new 'aborted' stream event. The MCP signal forwarding is
// covered separately in test/mcp.test.ts.

import { getEventListeners } from 'node:events'
import { describe, it, expect } from 'vitest'
import { MockProvider } from 'marco-harness'
import { MarcoAgent, AgentAbortedError, type StreamEvent } from '../src/agent.js'

function singleAssistantTurn(text: string) {
  return [
    { type: 'text_delta' as const, text },
    {
      type: 'message_end' as const,
      message: {
        role: 'assistant' as const,
        text,
        toolCalls: [],
        stopReason: 'end_turn' as const,
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    },
  ]
}

function multiChunkTurn(parts: string[]) {
  return [
    ...parts.map((text) => ({ type: 'text_delta' as const, text })),
    {
      type: 'message_end' as const,
      message: {
        role: 'assistant' as const,
        text: parts.join(''),
        toolCalls: [],
        stopReason: 'end_turn' as const,
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    },
  ]
}

describe('MarcoAgent — abort', () => {
  it('detaches shared signal listeners after ask and stream complete', async () => {
    const { signal } = new AbortController()
    const provider = new MockProvider([singleAssistantTurn('a'), singleAssistantTurn('b')])
    const agent = new MarcoAgent({ provider, signal })
    await agent.ask('first')
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    const events = []
    for await (const event of agent.stream('second')) events.push(event)
    expect(events.at(-1)?.type).toBe('done')
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })

  it('stops the provider when a consumer breaks without aborting the caller signal', async () => {
    const { signal } = new AbortController()
    let produced = 0
    let runSignal: AbortSignal | undefined
    const agent = new MarcoAgent({
      provider: {
        async *stream(_messages, _tools, _config, options) {
          runSignal = options?.signal
          for (let i = 0; i < 100 && !runSignal?.aborted; i++) {
            produced++
            yield { type: 'text_delta', text: 'chunk' }
          }
        },
      },
    })
    for await (const event of agent.stream('hi', [], { signal })) {
      expect(event.type).toBe('text')
      break
    }
    expect(runSignal?.aborted).toBe(true)
    expect(signal.aborted).toBe(false)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(produced).toBeLessThan(100)
  })

  it('never starts a tool when the consumer leaves on the last event of a tool request', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    process.on('unhandledRejection', onUnhandled)
    try {
      let hooks = 0
      let handlers = 0
      const toolRequest = {
        type: 'message_end' as const,
        message: {
          role: 'assistant' as const, text: '', toolCalls: [{ id: 'c1', name: 't', input: {} }],
          stopReason: 'tool_use' as const, usage: { inputTokens: 1, outputTokens: 1 },
        },
      }
      const agent = new MarcoAgent({
        provider: {
          async *stream() {
            yield toolRequest
            // Providers often finish their own I/O after the final message.
            await new Promise((resolve) => setTimeout(resolve, 5))
          },
        },
        maxIterations: 1,
        hooks: { beforeToolCall: async () => { hooks++; throw new Error('permission lookup failed') } },
        tools: [{ name: 't', description: '', inputJsonSchema: {}, validate: (x: unknown) => x, handler: async () => { handlers++; return 'x' } }],
      })
      for await (const event of agent.stream('hi')) if (event.type === 'usage') break
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect({ hooks, handlers, unhandled }).toEqual({ hooks: 0, handlers: 0, unhandled: [] })
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('keeps a finished reply and its usage when the abort lands on the last chunk', async () => {
    const [, end] = singleAssistantTurn('full answer')
    const agent = new MarcoAgent({
      provider: {
        async *stream() {
          yield { type: 'text_delta' as const, text: 'full answer' }
          agent.abort()
          yield { ...end!, message: { ...(end as { message: object }).message, usage: { inputTokens: 10, outputTokens: 5 } } } as never
        },
      },
    })
    const result = await agent.ask('hi')
    expect(result.text).toBe('full answer')
    expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 })
  })

  it.each(['ask', 'stream'] as const)('%s: a stop before a tool request arrives keeps its usage and never starts the tool', async (mode) => {
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    process.on('unhandledRejection', onUnhandled)
    try {
      const started: string[] = []
      const agent = new MarcoAgent({
        provider: {
          // The whole reply was already received, so stopping cannot un-spend it.
          async *stream() {
            agent.abort('user stop')
            yield { type: 'tool_call_start' as const, id: 'c1', name: 't' }
            yield { type: 'tool_call_end' as const, id: 'c1' }
            yield {
              type: 'message_end' as const,
              message: {
                role: 'assistant' as const, text: '', toolCalls: [{ id: 'c1', name: 't', input: {} }],
                stopReason: 'tool_use' as const, usage: { inputTokens: 8, outputTokens: 4 },
              },
            }
          },
        },
        hooks: { beforeToolCall: async () => { started.push('hook'); throw new Error('permission lookup failed') } },
        tools: [{ name: 't', description: '', inputJsonSchema: {}, validate: (x: unknown) => x, handler: async () => { started.push('tool'); return 'x' } }],
      })
      let result
      if (mode === 'ask') {
        result = await agent.ask('hi').then(() => undefined, (error: AgentAbortedError) => error.partial)
      } else {
        for await (const event of agent.stream('hi')) if (event.type === 'aborted') result = event.result
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(result?.usage).toMatchObject({ inputTokens: 8, outputTokens: 4, modelCalls: 1 })
      expect(result?.messages.at(-1)).toMatchObject({ role: 'assistant', toolCalls: [{ id: 'c1' }] })
      expect({ started, unhandled }).toEqual({ started: [], unhandled: [] })
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('does not start a tool when the stop lands while its permission hook is running', async () => {
    let handlers = 0
    const agent = new MarcoAgent({
      provider: new MockProvider([[{
        type: 'message_end' as const,
        message: {
          role: 'assistant' as const, text: '', toolCalls: [{ id: 'c1', name: 't', input: {} }],
          stopReason: 'tool_use' as const, usage: { inputTokens: 1, outputTokens: 1 },
        },
      }]]),
      hooks: { beforeToolCall: async () => { agent.abort('user stop'); return { decision: 'execute' as const } } },
      tools: [{ name: 't', description: '', inputJsonSchema: {}, validate: (x: unknown) => x, handler: async () => { handlers++; return 'x' } }],
    })
    await expect(agent.ask('hi')).rejects.toBeInstanceOf(AgentAbortedError)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(handlers).toBe(0)
  })

  it('agent.abort() throws AgentAbortedError from ask() with partial result', async () => {
    const provider = new MockProvider([multiChunkTurn(['part1...', 'part2...', 'part3...'])])
    const agent = new MarcoAgent({ provider, tools: [] })

    const promise = agent.ask('hi')
    queueMicrotask(() => agent.abort('user clicked stop'))

    await expect(promise).rejects.toBeInstanceOf(AgentAbortedError)
    try {
      await promise
    } catch (err) {
      expect(err).toBeInstanceOf(AgentAbortedError)
      const aborted = err as AgentAbortedError
      expect(aborted.reason).toContain('user clicked stop')
      expect(aborted.partial).toBeDefined()
      expect(aborted.partial.messages.length).toBeGreaterThan(0)
    }
  })

  it("stream() yields 'aborted' event with partial result on abort()", async () => {
    const provider = new MockProvider([multiChunkTurn(['part1...', 'part2...', 'part3...'])])
    const agent = new MarcoAgent({ provider, tools: [] })
    const events: StreamEvent[] = []

    const iter = agent.stream('hi')
    queueMicrotask(() => agent.abort('user stop'))
    for await (const ev of iter) {
      events.push(ev)
    }

    const last = events.at(-1)
    expect(last?.type).toBe('aborted')
    if (last?.type === 'aborted') {
      expect(last.reason).toContain('user stop')
      expect(last.result.messages.length).toBeGreaterThan(0)
    }
    // No 'done' event on abort — the run terminates with 'aborted' instead.
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it("stream() ends with 'done' (not 'aborted') when nothing aborts", async () => {
    const provider = new MockProvider([singleAssistantTurn('hi back')])
    const agent = new MarcoAgent({ provider, tools: [] })
    const events: StreamEvent[] = []
    for await (const ev of agent.stream('hi')) {
      events.push(ev)
    }
    expect(events.at(-1)?.type).toBe('done')
    expect(events.some((e) => e.type === 'aborted')).toBe(false)
  })

  it('per-call signal aborts the run (without using agent.abort())', async () => {
    const provider = new MockProvider([multiChunkTurn(['a...', 'b...', 'c...'])])
    const agent = new MarcoAgent({ provider, tools: [] })
    const ctrl = new AbortController()

    const promise = agent.ask('hi', [], { signal: ctrl.signal })
    queueMicrotask(() => ctrl.abort('external stop'))

    await expect(promise).rejects.toBeInstanceOf(AgentAbortedError)
  })

  it('constructor-time signal aborts the run', async () => {
    const ctrl = new AbortController()
    const provider = new MockProvider([multiChunkTurn(['a...', 'b...'])])
    const agent = new MarcoAgent({ provider, tools: [], signal: ctrl.signal })

    const promise = agent.ask('hi')
    queueMicrotask(() => ctrl.abort('ctor stop'))

    await expect(promise).rejects.toBeInstanceOf(AgentAbortedError)
  })

  it('agent.abort() while no run is in flight is a no-op', () => {
    const provider = new MockProvider([])
    const agent = new MarcoAgent({ provider, tools: [] })
    expect(() => agent.abort()).not.toThrow()
  })

  it('aborting before ask() runs throws on first await', async () => {
    const ctrl = new AbortController()
    ctrl.abort('pre-flight')
    const provider = new MockProvider([singleAssistantTurn('would be hi')])
    const agent = new MarcoAgent({ provider, tools: [], signal: ctrl.signal })

    await expect(agent.ask('hi')).rejects.toBeInstanceOf(AgentAbortedError)
  })

  it('partial text is delivered via text events even when result.messages lacks the incomplete assistant turn', async () => {
    // Documented limitation: when the model fetch is aborted mid-stream,
    // the assistant message hasn't been pushed to harness.messages yet,
    // so result.text is empty. The streamed text is delivered via 'text'
    // events — consumers that want to persist partial output should
    // accumulate from those.
    const provider = new MockProvider([multiChunkTurn(['hello ', 'world ', '...'])])
    const agent = new MarcoAgent({ provider, tools: [] })

    const events: StreamEvent[] = []
    const iter = agent.stream('hi')
    let aborted = false
    for await (const ev of iter) {
      events.push(ev)
      if (!aborted && ev.type === 'text') {
        aborted = true
        agent.abort('mid-stream')
      }
    }

    const last = events.at(-1)
    expect(last?.type).toBe('aborted')
    // At least one text event was delivered before abort.
    expect(events.some((e) => e.type === 'text')).toBe(true)
  })
})
