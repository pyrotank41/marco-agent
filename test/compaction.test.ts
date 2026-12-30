import { describe, it, expect } from 'vitest'
import type { Message, ChunkEvent, ModelProvider, ModelConfig, ToolSpec, Tool } from 'marco-harness'
import {
  MarcoAgent,
  AgentAbortedError,
  type StreamEvent,
} from '../src/agent.js'
import {
  DEFAULT_SUMMARY_PROMPT,
  effectiveTrigger,
  estimateNextCallTokens,
  findTailStart,
  isCompactionSummary,
  performCompaction,
  planCompaction,
  shouldCompact,
} from '../src/compaction.js'

/* ------------------------------ test helpers ------------------------------ */

type Call = { messages: Message[]; tools: ToolSpec[]; config: ModelConfig }
type Step = ChunkEvent[] | Error | ((signal: AbortSignal | undefined) => Promise<ChunkEvent[]>)

// Scripted provider that records every call (messages are copied).
class ScriptProvider implements ModelProvider {
  calls: Call[] = []
  private i = 0
  private j = 0
  // `summaries`, when given, serves tool-less calls (the summary requests).
  constructor(private readonly script: Step[], private readonly summaries?: Step[]) {}
  async *stream(
    messages: Message[],
    tools: ToolSpec[],
    config: ModelConfig,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<ChunkEvent> {
    this.calls.push({ messages: [...messages], tools, config })
    const step = this.summaries && tools.length === 0 ? this.summaries[this.j++] : this.script[this.i++]
    if (step === undefined) throw new Error('ScriptProvider: script exhausted')
    if (step instanceof Error) throw step
    const events = typeof step === 'function' ? await step(options?.signal) : step
    for (const e of events) {
      await Promise.resolve()
      yield e
    }
  }
}

function end(text: string, inputTokens = 100, outputTokens = 10, toolCalls: { id: string; name: string; input: unknown }[] = []): ChunkEvent[] {
  return [
    { type: 'text_delta', text },
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        text,
        toolCalls,
        stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
        usage: { inputTokens, outputTokens },
      },
    },
  ]
}

const toolTurn = (n: number, inputTokens: number) =>
  end('', inputTokens, 10, [{ id: `c${n}`, name: 'work', input: { n } }])

const bigTool = (size = 400): Tool => ({
  name: 'work',
  description: 'does work',
  inputJsonSchema: { type: 'object' },
  validate: (i) => i,
  handler: async () => 'r'.repeat(size),
})

// Mirrors what the Anthropic and OpenAI-compatible providers require of a
// message list: a user message comes first (system messages are lifted out),
// every tool result immediately follows the assistant message that called it,
// and every tool call is answered before the next non-tool message.
function assertValidOrdering(messages: Message[]): void {
  const convo = messages.filter((m) => m.role !== 'system')
  expect(convo.length).toBeGreaterThan(0)
  expect(convo[0].role).toBe('user')
  let pending = new Set<string>()
  for (const m of convo) {
    if (m.role === 'tool') {
      expect(pending.has(m.toolCallId)).toBe(true)
      pending.delete(m.toolCallId)
    } else {
      expect(pending.size).toBe(0)
      pending = new Set(m.role === 'assistant' ? m.toolCalls.map((t) => t.id) : [])
    }
  }
}

function asst(text: string, ids: string[] = [], inputTokens = 100): Message {
  return {
    role: 'assistant',
    text,
    toolCalls: ids.map((id) => ({ id, name: 'work', input: {} })),
    stopReason: ids.length ? 'tool_use' : 'end_turn',
    usage: { inputTokens, outputTokens: 10 },
  }
}
const user = (text: string): Message => ({ role: 'user', text })
const tool = (id: string, content = 'ok'): Message => ({ role: 'tool', toolCallId: id, content, isError: false })

// Small deterministic PRNG so the property test is reproducible.
function rng(seed: number) {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

function randomConversation(rand: () => number): Message[] {
  const out: Message[] = []
  let id = 0
  const n = 1 + Math.floor(rand() * 30)
  for (let i = 0; i < n; i++) {
    const r = rand()
    if (r < 0.2) out.push(user('u'.repeat(1 + Math.floor(rand() * 400))))
    else if (r < 0.4) out.push(asst('a'.repeat(1 + Math.floor(rand() * 400))))
    else {
      const k = 1 + Math.floor(rand() * 4)
      const ids = Array.from({ length: k }, () => `id${id++}`)
      out.push(asst('', ids))
      for (const t of ids) out.push(tool(t, 't'.repeat(Math.floor(rand() * 800))))
    }
  }
  if (!out.some((m) => m.role === 'user')) out.unshift(user('first'))
  return out
}

/* --------------------------------- trigger -------------------------------- */

describe('trigger', () => {
  it('is min(200k, floor(0.8 * window)) and 200k when the window is unknown', () => {
    expect(effectiveTrigger(undefined)).toBe(200_000)
    expect(effectiveTrigger({})).toBe(200_000)
    expect(effectiveTrigger({ contextWindow: 128_000 })).toBe(102_400)
    expect(effectiveTrigger({ contextWindow: 200_000 })).toBe(160_000)
    expect(effectiveTrigger({ contextWindow: 1_000_000 })).toBe(200_000)
    expect(effectiveTrigger({ contextWindow: 100_000, triggerFraction: 0.5 })).toBe(50_000)
    expect(effectiveTrigger({ contextWindow: 1_000_001, triggerFraction: 0.1 })).toBe(100_000)
  })

  it('explicit triggerAtInputTokens overrides the window math', () => {
    expect(effectiveTrigger({ triggerAtInputTokens: 1234, contextWindow: 128_000 })).toBe(1234)
  })

  it('estimate = measured input + output, plus chars/4 after it with a 10% margin', () => {
    const msgs: Message[] = [
      user('x'),
      asst('a', [], 10_000), // 10_000 in + 10 out
      user('y'.repeat(400)), // 100 tokens
    ]
    expect(estimateNextCallTokens(msgs)).toBe(10_000 + 10 + Math.ceil(100 * 1.1))
  })

  it('falls back to a pure chars/4 estimate when there is no assistant message', () => {
    const msgs: Message[] = [user('x'.repeat(4000))]
    expect(estimateNextCallTokens(msgs)).toBe(Math.ceil(1000 * 1.1))
    expect(estimateNextCallTokens(msgs, 400)).toBe(Math.ceil(1100 * 1.1))
  })

  it('shouldCompact uses the window-derived trigger', () => {
    const history: Message[] = [user('a'), asst('b', [], 90_000), user('c'), asst('d', [], 90_000), user('e')]
    expect(shouldCompact(history, 'hi', { contextWindow: 100_000, keepRecentTokens: 1, minKeepMessages: 1 })).toBe(true)
    expect(shouldCompact(history, 'hi', { contextWindow: 1_000_000, keepRecentTokens: 1, minKeepMessages: 1 })).toBe(false)
    expect(shouldCompact(history, 'hi', undefined)).toBe(false)
  })
})

/* -------------------------------- boundary -------------------------------- */

describe('boundary', () => {
  it('property: never splits a tool call from its results, never starts the tail with a tool message, always keeps the last user message', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const rand = rng(seed)
      const msgs = randomConversation(rand)
      const keepRecentTokens = Math.floor(rand() * 600)
      const minKeepMessages = Math.floor(rand() * 6)

      const b = findTailStart(msgs, { keepRecentTokens, minKeepMessages })
      expect(b).toBeGreaterThanOrEqual(0)
      expect(b).toBeLessThan(msgs.length)
      if (b > 0) expect(msgs[b].role).not.toBe('tool')
      // Each assistant tool call and its results sit on the same side.
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i]
        if (m.role !== 'assistant') continue
        for (const call of m.toolCalls) {
          const j = msgs.findIndex((x) => x.role === 'tool' && x.toolCallId === call.id)
          expect(j).toBeGreaterThan(i)
          expect(i < b).toBe(j < b)
        }
      }

      const plan = planCompaction(msgs, { keepRecentTokens, minKeepMessages })
      if (!plan) continue
      let lastUser = -1
      msgs.forEach((m, i) => { if (m.role === 'user') lastUser = i })
      expect(plan.kept).toContain(msgs[lastUser])
      expect(plan.prefix).not.toContain(msgs[lastUser])
      expect(plan.prefix.length + plan.kept.length).toBe(msgs.length)
      // The rewritten history is itself a valid conversation.
      assertValidOrdering([{ role: 'system', text: 's' }, ...plan.kept])
    }
  })

  it('works for one user message followed by hundreds of tool messages', () => {
    const msgs: Message[] = [user('do the long task')]
    for (let i = 0; i < 300; i++) {
      msgs.push(asst('', [`c${i}`]), tool(`c${i}`, 'z'.repeat(2000)))
    }
    const plan = planCompaction(msgs, { keepRecentTokens: 5_000 })!
    expect(plan).not.toBeNull()
    expect(plan.kept[0]).toBe(msgs[0]) // user message hoisted in front of the tail
    expect(plan.prefix.length).toBeGreaterThan(500)
    expect(plan.kept.length).toBeLessThan(40)
    expect(plan.kept[1].role).toBe('assistant')
    assertValidOrdering(plan.kept)
  })

  it('returns null when there is nothing to summarize', () => {
    expect(planCompaction([user('hi'), asst('yo')], {})).toBeNull()
    expect(planCompaction([{ role: 'system', text: 's', meta: { kind: 'compaction' } }, user('hi')], { minKeepMessages: 1, keepRecentTokens: 0 })).toBeNull()
  })
})

/* ------------------------------ summarization ----------------------------- */

describe('performCompaction', () => {
  const longHistory = (): Message[] => {
    const h: Message[] = [user('first question')]
    for (let i = 0; i < 6; i++) h.push(asst('', [`c${i}`]), tool(`c${i}`, `result-${i}-` + 'q'.repeat(5000)))
    h.push(asst('done so far', [], 5000))
    return h
  }

  it('truncates tool results in the prefix with a marker and defaults the summary prompt', async () => {
    const p = new ScriptProvider([end('SUMMARY', 700, 30)])
    const r = await performCompaction(p, longHistory(), { keepRecentTokens: 10, minKeepMessages: 2 }, { defaultModel: 'agent-model' })
    expect(r.compacted).toBe(true)
    const sent = (p.calls[0].messages[0] as { text: string }).text
    expect(sent.startsWith(DEFAULT_SUMMARY_PROMPT)).toBe(true)
    expect(sent).toContain('result-0-')
    expect(sent).toContain('[... truncated 3')
    expect(sent.length).toBeLessThan(longHistory().length * 2200 + DEFAULT_SUMMARY_PROMPT.length)
    expect(p.calls[0].config.model).toBe('agent-model')
    expect(r.usage).toEqual({ inputTokens: 700, outputTokens: 30 })
    expect(r.history[0].role).toBe('system')
    expect(isCompactionSummary(r.history[0])).toBe(true)
  })

  it('summarizes an oversized prefix in chunks, folding the running summary forward', async () => {
    const h: Message[] = [user('task')]
    for (let i = 0; i < 40; i++) h.push(asst('', [`c${i}`]), tool(`c${i}`, `chunkable-${i}-` + 'w'.repeat(1800)))
    h.push(asst('end', [], 100))
    const p = new ScriptProvider([end('S1', 1000, 40), end('S2', 1100, 41), end('S3', 1200, 42), end('S4', 1300, 43), end('S5', 1400, 44), end('S6', 1500, 45), end('S7', 1600, 46), end('S8', 1700, 47), end('S9', 1800, 48), end('S10', 1900, 49)])
    const r = await performCompaction(
      p,
      h,
      { keepRecentTokens: 10, minKeepMessages: 2, summaryContextWindow: 8_000, summaryMaxTokens: 500 },
      { defaultModel: 'm' },
    )
    expect(r.modelCalls).toBeGreaterThan(1)
    expect(p.calls.length).toBe(r.modelCalls)
    // chunk 1 has no running summary; later chunks carry the previous output.
    expect((p.calls[0].messages[0] as { text: string }).text).not.toContain('summary so far')
    expect((p.calls[1].messages[0] as { text: string }).text).toContain('--- summary so far ---\nS1')
    expect((p.calls[2].messages[0] as { text: string }).text).toContain('--- summary so far ---\nS2')
    // each call stays under 70% of the window (chars/4 estimate)
    for (const c of p.calls) expect((c.messages[0] as { text: string }).text.length / 4).toBeLessThanOrEqual(0.7 * 8_000)
    // final summary is the last chunk's output; usage is summed over all calls
    expect(r.summaryText).toBe(`S${r.modelCalls}`)
    expect(r.usage.inputTokens).toBe(Array.from({ length: r.modelCalls }, (_, i) => 1000 + i * 100).reduce((a, b) => a + b, 0))
    expect(r.messagesRemoved).toBeGreaterThan(30)
  })

  it('does a single call when the prefix fits within 70% of the window', async () => {
    const p = new ScriptProvider([end('ONE', 10, 5)])
    const r = await performCompaction(p, longHistory(), { keepRecentTokens: 10, minKeepMessages: 2, summaryContextWindow: 1_000_000 }, { defaultModel: 'm' })
    expect(r.modelCalls).toBe(1)
  })
})

describe('performCompaction transformKept', () => {
  const history = (): Message[] => {
    const h: Message[] = [user('first question')]
    for (let i = 0; i < 6; i++) h.push(asst('', [`c${i}`]), tool(`c${i}`, `result-${i}-` + 'q'.repeat(5000)))
    h.push(asst('done so far', [], 5000))
    return h
  }
  const base = { keepRecentTokens: 10, minKeepMessages: 4 }
  const condense = async (kept: Message[]): Promise<Message[]> =>
    kept.map((m) => (m.role === 'tool' ? { ...m, content: `short:${m.toolCallId}` } : m))

  it('replaces the kept messages, leaves the summary input untouched, and updates keptMessages', async () => {
    const p = new ScriptProvider([end('SUMMARY')])
    const r = await performCompaction(p, history(), { ...base, transformKept: condense }, { defaultModel: 'm' })
    const kept = r.history.slice(1)
    expect(kept.filter((m) => m.role === 'tool').every((m) => (m as { content: string }).content.startsWith('short:'))).toBe(true)
    // the summarizer saw the original (truncated) tool results, not the condensed ones
    expect((p.calls[0].messages[0] as { text: string }).text).toContain('result-0-')
    expect((r.history[0] as { meta: { keptMessages: number } }).meta.keptMessages).toBe(kept.length)
    assertValidOrdering(r.history)
  })

  it('passes the kept list (hoisted user message plus tail) and the abort signal', async () => {
    const seen: { kept: Message[]; signal?: AbortSignal }[] = []
    const ctl = new AbortController()
    const p = new ScriptProvider([end('SUMMARY')])
    const r = await performCompaction(
      p,
      history(),
      { ...base, transformKept: async (kept, c) => { seen.push({ kept, signal: c.signal }); return kept } },
      { defaultModel: 'm', signal: ctl.signal },
    )
    expect(seen).toHaveLength(1)
    expect(seen[0].signal).toBe(ctl.signal)
    expect(seen[0].kept).toEqual(r.history.slice(1))
    expect(seen[0].kept[0].role).toBe('user')
  })

  it.each([
    ['throws', async () => { throw new Error('boom') }],
    ['changes the length', async (k: Message[]) => k.slice(1)],
    ['changes a role', async (k: Message[]) => k.map((m, i) => (i === 1 ? user('x') : m))],
    ['changes a toolCallId', async (k: Message[]) => k.map((m) => (m.role === 'tool' ? { ...m, toolCallId: 'other' } : m))],
    ['returns a non-array', async () => undefined as unknown as Message[]],
  ])('keeps the original kept messages when the hook %s', async (_name, hook) => {
    const p = new ScriptProvider([end('SUMMARY')])
    const plain = await performCompaction(new ScriptProvider([end('SUMMARY')]), history(), base, { defaultModel: 'm' })
    const r = await performCompaction(p, history(), { ...base, transformKept: hook }, { defaultModel: 'm' })
    expect(r.compacted).toBe(true)
    expect(r.history.slice(1)).toEqual(plain.history.slice(1))
  })

  it('runs the hook alongside the summary call, and discards it when the summary fails', async () => {
    const order: string[] = []
    const slowProvider: ModelProvider = {
      async *stream() {
        order.push('summary start')
        await new Promise((r) => setTimeout(r, 30))
        order.push('summary end')
        yield* end('SUMMARY')
      },
    }
    await performCompaction(
      slowProvider,
      history(),
      { ...base, transformKept: async (k) => { order.push('hook start'); await new Promise((r) => setTimeout(r, 10)); order.push('hook end'); return k } },
      { defaultModel: 'm' },
    )
    expect(order.indexOf('hook start')).toBeLessThan(order.indexOf('summary end'))
    expect(order.indexOf('hook end')).toBeLessThan(order.indexOf('summary end'))

    const failing = new ScriptProvider([new Error('summary down')])
    await expect(
      performCompaction(failing, history(), { ...base, transformKept: async () => { throw new Error('hook also down') } }, { defaultModel: 'm' }),
    ).rejects.toThrow('summary down')
  })

  it('keeps the original kept messages when the signal aborts during the hook', async () => {
    const ctl = new AbortController()
    const p = new ScriptProvider([end('SUMMARY')])
    const r = await performCompaction(
      p,
      history(),
      { ...base, transformKept: async (k) => { ctl.abort(); return k.map((m) => (m.role === 'tool' ? { ...m, content: 'x' } : m)) } },
      { defaultModel: 'm', signal: ctl.signal },
    )
    expect(r.history.slice(1).some((m) => m.role === 'tool' && (m as { content: string }).content === 'x')).toBe(false)
  })
})

/* ---------------------------- agent: mid-turn flow ---------------------------- */

// A single-user-message turn with `calls` tool calls. Calls listed in
// `spikeAt` report an input size above the trigger, so the next model call is
// preceded by a summary. Summaries are served from a separate queue so a
// skipped compaction cannot desynchronize the script.
function longTurn(opts: { calls: number; spikeAt: number[] }): { main: Step[]; summaries: Step[] } {
  const main: Step[] = []
  const summaries: Step[] = []
  let input = 1_000
  for (let n = 1; n <= opts.calls; n++) {
    if (opts.spikeAt.includes(n)) {
      main.push(toolTurn(n, 15_000))
      summaries.push(end(`SUMMARY after ${n}`, 4_000 + n, 200 + n))
      input = 800 // post-compaction calls report small inputs again
    } else {
      main.push(toolTurn(n, input))
      input += 500
    }
  }
  main.push(end('all done', input, 20))
  return { main, summaries }
}

const routed = (t: { main: Step[]; summaries: Step[] }) => new ScriptProvider(t.main, t.summaries)

const cfg = { triggerAtInputTokens: 10_000, keepRecentTokens: 150, minKeepMessages: 2 }
const tinyCfg = { triggerAtInputTokens: 10_000, keepRecentTokens: 2, minKeepMessages: 2 }

describe('mid-turn compaction', () => {
  it('compacts a single-user-message, many-tool-call turn before a later model call', async () => {
    const provider = routed(longTurn({ calls: 8, spikeAt: [5] }))
    const agent = new MarcoAgent({ provider, tools: [bigTool()], compaction: cfg })

    const events: StreamEvent[] = []
    for await (const e of agent.stream('go', [])) events.push(e)
    const done = events.at(-1)!
    if (done.type !== 'done') throw new Error('expected done')
    const r = done.result

    // exactly one compaction, and it ran between model call 5 and 6
    const types = events.map((e) => e.type)
    expect(types.filter((t) => t === 'compaction_start')).toHaveLength(1)
    expect(types.filter((t) => t === 'compaction_end')).toHaveLength(1)
    expect(types.indexOf('compaction_start')).toBeLessThan(types.indexOf('compaction_end'))
    expect(r.compactions).toHaveLength(1)
    expect(r.compacted).toBe(true)

    // 5 assistant+tool pairs + user existed before the summary: idx = 1 + 5*2
    expect(r.compactions![0].beforeTurnMessageIndex).toBe(11)
    expect(r.compactions![0].summaryText).toBe('SUMMARY after 5')
    expect(r.compactions![0].usage).toEqual({ inputTokens: 4_005, outputTokens: 205 })
    expect(r.compactions![0].messagesRemoved).toBeGreaterThan(3)

    // live history is compacted; turnMessages is the complete record
    expect(isCompactionSummary(r.messages[0])).toBe(true)
    expect(r.messages[1]).toEqual({ role: 'user', text: 'go' }) // single user message kept
    expect(r.turnMessages.some(isCompactionSummary)).toBe(false)
    expect(r.turnMessages).toHaveLength(1 + 8 * 2 + 1)
    expect(r.turnMessages[0]).toEqual({ role: 'user', text: 'go' })
    expect(r.messages.length).toBeLessThan(r.turnMessages.length)
    // every live non-summary message is a turn message, in the same order
    const live = r.messages.slice(1)
    let cursor = 0
    for (const m of live) {
      cursor = r.turnMessages.indexOf(m, cursor)
      expect(cursor).toBeGreaterThanOrEqual(0)
    }

    // every request sent to the model is a valid conversation
    for (const c of provider.calls) if (c.tools.length > 0 || c.messages.length > 1) assertValidOrdering(c.messages)
    expect(provider.calls.some((c) => c.messages.some(isCompactionSummary))).toBe(true)
  })

  it('runs transformKept on a mid-turn compaction: live history is condensed, turnMessages keep the originals', async () => {
    const provider = routed(longTurn({ calls: 8, spikeAt: [5] }))
    const agent = new MarcoAgent({
      provider,
      tools: [bigTool()],
      compaction: {
        ...cfg,
        transformKept: async (kept) => kept.map((m) => (m.role === 'tool' ? { ...m, content: 'CONDENSED' } : m)),
      },
    })
    let result
    for await (const e of agent.stream('go', [])) if (e.type === 'done') result = e.result
    if (!result) throw new Error('expected done')
    const liveTools = result.messages.filter((m) => m.role === 'tool') as { content: string }[]
    expect(liveTools.some((m) => m.content === 'CONDENSED')).toBe(true)
    const originals = result.turnMessages.filter((m) => m.role === 'tool') as { content: string }[]
    expect(originals).toHaveLength(8)
    expect(originals.some((m) => m.content === 'CONDENSED')).toBe(false)
    for (const c of provider.calls) if (c.tools.length > 0 || c.messages.length > 1) assertValidOrdering(c.messages)
  })

  it('counts summary calls in turn usage and reports them separately', async () => {
    const agent = new MarcoAgent({
      provider: routed(longTurn({ calls: 6, spikeAt: [3] })),
      tools: [bigTool()],
      compaction: { ...cfg, summaryModel: 'cheap' },
      pricing: (model, u) => (model === 'cheap' ? 1 : 10) * (u.inputTokens + u.outputTokens),
      model: 'main',
    })
    const r = await agent.ask('go')
    const asstIn = r.turnMessages.reduce((s, m) => s + (m.role === 'assistant' ? m.usage.inputTokens : 0), 0)
    const asstOut = r.turnMessages.reduce((s, m) => s + (m.role === 'assistant' ? m.usage.outputTokens : 0), 0)
    expect(r.usage.compactionInputTokens).toBe(4_003)
    expect(r.usage.compactionOutputTokens).toBe(203)
    expect(r.usage.inputTokens).toBe(asstIn + 4_003)
    expect(r.usage.outputTokens).toBe(asstOut + 203)
    expect(r.usage.modelCalls).toBe(7 + 1)
    expect(r.usage.costUsd).toBe(10 * (asstIn + asstOut) + 1 * (4_003 + 203))
  })

  it('uses the agent model for the summary by default and DEFAULT_SUMMARY_PROMPT', async () => {
    const provider = routed(longTurn({ calls: 4, spikeAt: [2] }))
    const agent = new MarcoAgent({ provider, tools: [bigTool()], model: 'agent-model', compaction: cfg })
    await agent.ask('go')
    const summaryCall = provider.calls.find((c) => c.tools.length === 0)!
    expect(summaryCall.config.model).toBe('agent-model')
    expect((summaryCall.messages[0] as { text: string }).text.startsWith(DEFAULT_SUMMARY_PROMPT)).toBe(true)
  })

  it('records two compactions in order, indexed into turnMessages', async () => {
    const provider = routed(longTurn({ calls: 10, spikeAt: [3, 7] }))
    const agent = new MarcoAgent({ provider, tools: [bigTool()], compaction: cfg })
    const r = await agent.ask('go')

    expect(r.compactions).toHaveLength(2)
    const [c1, c2] = r.compactions!
    expect(c1.beforeTurnMessageIndex).toBe(1 + 3 * 2)
    expect(c2.beforeTurnMessageIndex).toBe(1 + 7 * 2)
    expect(c1.beforeTurnMessageIndex).toBeLessThan(c2.beforeTurnMessageIndex)
    expect(c1.summaryText).toBe('SUMMARY after 3')
    expect(c2.summaryText).toBe('SUMMARY after 7')
    // second summary folds the first in (summary is part of its prefix)
    const secondSummaryReq = provider.calls.filter((c) => c.tools.length === 0)[1]
    expect((secondSummaryReq.messages[0] as { text: string }).text).toContain('SUMMARY after 3')
    expect(r.turnMessages).toHaveLength(1 + 10 * 2 + 1)
    expect(r.messages.filter(isCompactionSummary)).toHaveLength(1)
    expect(r.usage.compactionOutputTokens).toBe(203 + 207)
    for (const c of provider.calls) if (c.tools.length > 0) assertValidOrdering(c.messages)
  })

  it('has no compactions and a full turnMessages when nothing triggers', async () => {
    const provider = new ScriptProvider([toolTurn(1, 100), end('fine', 150, 10)])
    const agent = new MarcoAgent({ provider, tools: [bigTool()], compaction: cfg })
    const history: Message[] = [user('old'), asst('older answer')]
    const r = await agent.ask('go', history)
    expect(r.compactions).toBeUndefined()
    expect(r.compacted).toBeUndefined()
    expect(r.turnMessages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(r.messages).toHaveLength(history.length + r.turnMessages.length)
    expect(r.usage.compactionInputTokens).toBe(0)
    expect(r.usage.modelCalls).toBe(2) // history usage is not counted
  })

  it('compacts at turn start (index 0) when the incoming history is already too large', async () => {
    const history: Message[] = []
    for (let i = 0; i < 6; i++) history.push(user(`q${i}`), asst(`a${i}`, [], i === 5 ? 50_000 : 100))
    const provider = new ScriptProvider([end('SUMMARY start', 3_000, 100), end('answer', 900, 20)])
    const agent = new MarcoAgent({ provider, tools: [], compaction: tinyCfg })
    const r = await agent.ask('new question', history)

    expect(r.compactions).toHaveLength(1)
    expect(r.compactions![0].beforeTurnMessageIndex).toBe(0)
    expect(r.turnMessages.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(isCompactionSummary(r.messages[0])).toBe(true)
    expect(r.messages.at(-2)).toEqual({ role: 'user', text: 'new question' })
    expect(r.messages.filter(isCompactionSummary)).toHaveLength(1)
    assertValidOrdering(provider.calls[1].messages)
  })

  it('does not re-trigger from stale assistant usage kept across a compaction', async () => {
    const history: Message[] = []
    for (let i = 0; i < 6; i++) history.push(user(`q${i}`), asst(`a${i}`, [], 50_000))
    const first = new ScriptProvider([end('SUM', 100, 10), end('a1', 500, 10)])
    const r1 = await new MarcoAgent({ provider: first, tools: [], compaction: tinyCfg }).ask('next', history)
    expect(r1.compactions).toHaveLength(1)
    // next turn over the persisted compacted history: kept assistants still say 50_000
    const second = new ScriptProvider([end('a2', 600, 10)])
    const r2 = await new MarcoAgent({ provider: second, tools: [], compaction: tinyCfg }).ask('again', r1.messages)
    expect(r2.compactions).toBeUndefined()
    expect(second.calls).toHaveLength(1)
  })

  it('keeps isCompactionSummary working on the compacted history', async () => {
    const r = await new MarcoAgent({ provider: routed(longTurn({ calls: 4, spikeAt: [2] })), tools: [bigTool()], compaction: cfg }).ask('go')
    const summary = r.messages.find(isCompactionSummary)!
    expect(summary.role).toBe('system')
    expect(summary.meta.kind).toBe('compaction')
    expect(summary.text).toContain('SUMMARY after 2')
    expect(summary.meta.messagesRemoved).toBe(r.compactions![0].messagesRemoved)
    expect(summary.meta.summaryUsage).toEqual({ inputTokens: 4_002, outputTokens: 202 })
  })

  it('isCompactionSummary is false for ordinary messages', () => {
    expect(isCompactionSummary({ role: 'system', text: 'x' })).toBe(false)
    expect(isCompactionSummary({ role: 'system', text: 'x', meta: { kind: 'redaction' } })).toBe(false)
    expect(isCompactionSummary({ role: 'user', text: 'x', meta: { kind: 'compaction' } })).toBe(false)
  })
})

/* ------------------------ abort, failure, and budgets ------------------------ */

describe('compaction failure modes', () => {
  it('summary failure leaves history unchanged, the turn continues, and it is not retried', async () => {
    // two spikes: the second would trigger a retry if failures were not remembered
    const t = longTurn({ calls: 6, spikeAt: [3, 5] })
    const provider = new ScriptProvider(t.main, [new Error('summary model exploded'), new Error('retried')])
    const agent = new MarcoAgent({ provider, tools: [bigTool()], compaction: cfg })
    const events: StreamEvent[] = []
    for await (const e of agent.stream('go')) events.push(e)
    const done = events.at(-1)!
    if (done.type !== 'done') throw new Error('expected done')

    expect(done.result.text).toBe('all done')
    expect(done.result.compactions).toBeUndefined()
    expect(done.result.messages.some(isCompactionSummary)).toBe(false)
    expect(done.result.messages).toEqual(done.result.turnMessages)
    const ends = events.filter((e) => e.type === 'compaction_end') as Extract<StreamEvent, { type: 'compaction_end' }>[]
    expect(ends).toHaveLength(1)
    expect(ends[0].error).toContain('exploded')
    expect(ends[0].messagesRemoved).toBe(0)
    // exactly one failed summary attempt even though the context stayed large
    expect(provider.calls.filter((c) => c.tools.length === 0)).toHaveLength(1)
  })

  it('an empty summary counts as a failure', async () => {
    const t = longTurn({ calls: 4, spikeAt: [2] })
    const r = await new MarcoAgent({ provider: new ScriptProvider(t.main, [end('   ', 10, 1)]), tools: [bigTool()], compaction: cfg }).ask('go')
    expect(r.compactions).toBeUndefined()
    expect(r.messages.some(isCompactionSummary)).toBe(false)
  })

  it('abort during compaction leaves history unchanged and surfaces an aborted result', async () => {
    const t = longTurn({ calls: 6, spikeAt: [3] })
    let agent!: MarcoAgent
    t.summaries[0] = async (signal) => {
      agent.abort('user cancelled')
      await new Promise((r) => setTimeout(r, 5))
      const err = new Error('aborted')
      err.name = 'AbortError'
      expect(signal?.aborted).toBe(true)
      throw err
    }
    agent = new MarcoAgent({ provider: routed(t), tools: [bigTool()], compaction: cfg })

    let caught: AgentAbortedError | undefined
    try {
      await agent.ask('go')
    } catch (e) {
      caught = e as AgentAbortedError
    }
    expect(caught).toBeInstanceOf(AgentAbortedError)
    const partial = caught!.partial
    expect(partial.compactions).toBeUndefined()
    expect(partial.messages.some(isCompactionSummary)).toBe(false)
    // 1 user + 3 (assistant, tool) pairs; nothing lost, nothing summarized
    expect(partial.turnMessages).toHaveLength(1 + 3 * 2)
    expect(partial.messages).toEqual(partial.turnMessages)
  })

  it('checks budgets after summary calls and aborts before the next model call', async () => {
    const provider = routed(longTurn({ calls: 6, spikeAt: [3] }))
    const agent = new MarcoAgent({
      provider,
      tools: [bigTool()],
      compaction: cfg,
      // calls 1-3 use 1_000 + 1_500 + 15_000 = 17_500 input; the summary adds
      // 4_003, so the budget trips only once compaction has been paid for
      budget: { maxInputTokensPerTurn: 20_000 },
    })
    const events: StreamEvent[] = []
    for await (const e of agent.stream('go')) events.push(e)
    const types = events.map((e) => e.type)
    expect(types).toContain('compaction_end')
    expect(types).toContain('budget_exceeded')
    expect(types.indexOf('budget_exceeded')).toBeGreaterThan(types.indexOf('compaction_end'))
    const last = events.at(-1)!
    if (last.type !== 'aborted') throw new Error('expected aborted')
    // the compaction that completed is reflected in the aborted result
    expect(last.result.compactions).toHaveLength(1)
    expect(last.result.messages.some(isCompactionSummary)).toBe(true)
    expect(last.result.turnMessages.some(isCompactionSummary)).toBe(false)
    // no model call was made after the summary
    expect(provider.calls.filter((c) => c.tools.length > 0 || c.messages.length > 1)).toHaveLength(3)
  })
})

/* ----------------------------- provider orderings ----------------------------- */

describe('post-compaction message ordering', () => {
  it('every request after a compaction is valid for tool-calling providers, across many tail sizes', async () => {
    let compactedRuns = 0
    for (const keepRecentTokens of [0, 50, 150, 300, 800, 3000]) {
      for (const minKeepMessages of [1, 2, 3, 5]) {
        const provider = routed(longTurn({ calls: 9, spikeAt: [4] }))
        const agent = new MarcoAgent({
          provider,
          tools: [bigTool(200)],
          compaction: { triggerAtInputTokens: 10_000, keepRecentTokens, minKeepMessages },
        })
        const r = await agent.ask('go')
        expect(r.text).toBe('all done')
        for (const c of provider.calls) if (c.tools.length > 0) assertValidOrdering(c.messages)
        assertValidOrdering(r.messages)
        if (r.compactions) compactedRuns++
      }
    }
    expect(compactedRuns).toBeGreaterThan(8)
  })
})
