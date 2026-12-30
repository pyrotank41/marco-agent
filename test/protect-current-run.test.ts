import { describe, expect, it } from 'vitest'
import type { ChunkEvent, Message, ModelProvider, Tool } from 'marco-harness'
import { MarcoAgent } from '../src/agent.js'
import { estimateNextCallTokens, isCompactionSummary, midRunTrigger, planCompaction, type CompactionConfig } from '../src/compaction.js'

const user = (text: string): Message => ({ role: 'user', text })
const asst = (text: string, inputTokens = 100, ids: string[] = []): Message => ({
  role: 'assistant', text, toolCalls: ids.map((id) => ({ id, name: 'work', input: {} })),
  stopReason: ids.length ? 'tool_use' : 'end_turn', usage: { inputTokens, outputTokens: 10 },
})
const old = (inputTokens = 100): Message[] =>
  Array.from({ length: 6 }, (_, i) => [user(`old question ${i}`), asst(`old answer ${i}`, inputTokens)]).flat()

/** Runs `sizes.length` tool rounds (each reporting that prompt size), then answers. */
function setup(sizes: number[], config: CompactionConfig, resultSize = 400) {
  const seen: Message[][] = []
  let summaries = 0
  let round = 0
  const provider: ModelProvider = {
    async *stream(messages, tools): AsyncIterable<ChunkEvent> {
      const summary = tools.length === 0
      if (summary) summaries++
      else seen.push([...messages])
      const size = sizes[round]
      const call = !summary && size !== undefined
      yield { type: 'message_end', message: {
        role: 'assistant', text: summary ? 'SUMMARY' : call ? `step ${round}` : 'done',
        ...(call ? { reasoning: `thinking ${round}`, meta: { sealed: `state ${round}` } } : {}),
        toolCalls: call ? [{ id: `c${round}`, name: 'work', input: { round } }] : [],
        stopReason: call ? 'tool_use' : 'end_turn', usage: { inputTokens: size ?? 100, outputTokens: 10 },
      } }
      if (!summary) round++
    },
  }
  const work: Tool = { name: 'work', description: 'w', inputJsonSchema: { type: 'object' }, validate: (i) => i, handler: async () => 'r'.repeat(resultSize) }
  const condensed: Message[][] = []
  const agent = (hooks = {}) => new MarcoAgent({ provider, tools: [work], maxIterations: 50, hooks, compaction: {
    keepRecentTokens: 1, minKeepMessages: 1, protectCurrentRun: true,
    transformKept: async (kept) => { condensed.push(kept); return kept.map((m) => (m.role === 'tool' ? { ...m, content: 'cut' } : m)) },
    ...config,
  } })
  return { agent, seen, condensed, summaries: () => summaries }
}

describe('protectCurrentRun', () => {
  it('does not pad the size the provider reported', () => {
    // The production case: 181,898 in + 75 out crossed a 200,000 trigger through the old 10% margin.
    expect(estimateNextCallTokens([...old(), asst('x', 181_898), user('')])).toBe(181_908)
  })

  it('leaves a run alone between the normal and the mid-run trigger', async () => {
    const t = setup([1_500, 1_900], { triggerAtInputTokens: 1_000, midRunTriggerAtInputTokens: 2_500 })
    const r = await t.agent().ask('go', old())
    expect(t.summaries()).toBe(0)
    expect(r.compacted).toBeUndefined()
  })

  it('still compacts at the normal trigger before the run starts, and keeps the new message', async () => {
    const t = setup([], { triggerAtInputTokens: 1_000, midRunTriggerAtInputTokens: 9_000 })
    const r = await t.agent().ask('go', old(1_500))
    expect(t.summaries()).toBe(1)
    expect(r.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant'])
    expect(t.seen[0].at(-1)).toMatchObject({ role: 'user', text: 'go' })
  })

  it.each([1, 3, 12])('when exhausted after %i rounds, folds only earlier messages', async (rounds) => {
    const sizes = Array.from({ length: rounds }, (_, i) => (i === rounds - 1 ? 9_000 : 100))
    const t = setup(sizes, { triggerAtInputTokens: 1_000, midRunTriggerAtInputTokens: 8_000 })
    const history = old()
    const r = await t.agent().ask('go', history)
    expect(t.summaries()).toBe(1)
    // Prompt, reasoning, sealed state, tool calls and full results: all as they were, and in order.
    const [summary, ...rest] = r.messages
    expect(isCompactionSummary(summary)).toBe(true)
    expect(rest).toEqual(r.turnMessages)
    expect(rest).toHaveLength(2 * rounds + 2)
    expect(rest.filter((m) => m.role === 'tool').every((m) => m.role === 'tool' && m.content.length === 400)).toBe(true)
    expect(rest[1]).toMatchObject({ reasoning: 'thinking 0', meta: { sealed: 'state 0' } })
    expect(t.condensed.flat().every((m) => history.includes(m))).toBe(true)
    expect(summary).toMatchObject({ meta: { messagesRemoved: history.length, keptMessages: 2 * rounds + 1 } })
  })

  it('never summarizes the run itself, even past the trigger with nothing earlier left', async () => {
    const t = setup([9_000, 9_500, 9_900], { triggerAtInputTokens: 1_000, midRunTriggerAtInputTokens: 8_000 })
    const alone = await t.agent().ask('go', [])
    expect(t.summaries()).toBe(0)
    expect(alone.messages).toEqual(alone.turnMessages)
    // One summary of what came before, then no further attempt.
    const again = setup([9_000, 9_500, 9_900], { triggerAtInputTokens: 1_000, midRunTriggerAtInputTokens: 8_000 })
    await again.agent().ask('go', old())
    expect(again.summaries()).toBe(1)
  })

  it('protects the earlier legs of a resumed run, at the mid-run trigger, with a hook that drops the re-sent prompt', async () => {
    const leg: Message[] = [user('the run'), asst('leg one', 5_000, ['a']), { role: 'tool', toolCallId: 'a', content: 'z'.repeat(900), isError: false }]
    const history = [...old(), ...leg]
    const hooks = { beforeModelCall: async (i: { messages: Message[]; iteration: number }) =>
      ({ messages: i.iteration === 0 ? i.messages.slice(0, -1) : [...i.messages, ...(i.iteration === 1 ? [user('steered')] : [])] }) }
    const below = setup([], { triggerAtInputTokens: 1_000, midRunTriggerAtInputTokens: 8_000, currentRunMessages: leg.length })
    await below.agent(hooks).ask('the run', history)
    expect(below.summaries()).toBe(0)
    // Exhausted straight away, and again two rounds later.
    for (const [sizes, trigger] of [[[], 4_000], [[100, 9_000], 8_000]] as const) {
      const t = setup([...sizes], { triggerAtInputTokens: 1_000, midRunTriggerAtInputTokens: trigger, currentRunMessages: leg.length })
      const r = await t.agent(hooks).ask('the run', history)
      expect(t.summaries()).toBe(1)
      expect(r.messages.slice(1, 1 + leg.length)).toEqual(leg)
      expect(r.messages[0]).toMatchObject({ meta: { messagesRemoved: old().length } })
      if (sizes.length) expect(r.messages).toContainEqual(user('steered'))
    }
  })

  it('stays as before when it is not set', async () => {
    const t = setup([100, 100, 9_000], { protectCurrentRun: false, triggerAtInputTokens: 1_000 })
    const r = await t.agent().ask('go', old())
    expect(r.messages.length).toBeLessThan(r.turnMessages.length)
    expect(midRunTrigger({ triggerAtInputTokens: 1_000 })).toBe(1_000)
    expect(midRunTrigger({ triggerAtInputTokens: 1_000, midRunTriggerAtInputTokens: 10 })).toBe(1_000)
    expect(planCompaction([user('a'), asst('b')], { keepRecentTokens: 1, minKeepMessages: 1 }, 2)).toBeNull()
  })
})
