# Compaction

When a conversation (or a single long tool-using turn) grows toward the model's context window, marco-agent summarizes the older part of the history into one synthetic system message and keeps a recent tail verbatim.

Compaction is **opt-in**: without a `compaction` config nothing is compacted.

```typescript
import { MarcoAgent } from 'marco-agent'

const agent = new MarcoAgent({
  model: 'claude-sonnet-4-6',
  compaction: {
    contextWindow: 200_000,        // optional
    triggerFraction: 0.8,          // optional, default 0.8
    triggerAtInputTokens: 150_000, // optional, overrides the two above
    summaryModel: 'claude-haiku-4-5', // optional, default: the agent's model
    summaryPrompt: '...',          // optional, default: DEFAULT_SUMMARY_PROMPT
    keepRecentTokens: 20_000,      // optional, size of the verbatim tail
    minKeepMessages: 4,            // optional
    summaryContextWindow: 200_000, // optional, enables chunked summaries
  },
})
```

## Trigger

The effective trigger is `min(200_000, floor(triggerFraction * contextWindow))`, or `200_000` when `contextWindow` is unknown. An explicit `triggerAtInputTokens` overrides it.

Before every model call the agent estimates the next call's input: the last assistant message's real `usage.inputTokens` (plus its output tokens) plus a chars/4 estimate of everything appended after it. Only the estimated part gets a 10% margin. With no assistant message yet it is a pure estimate. Assistant usage recorded before a compaction is stale and is ignored (the summary's `meta.keptMessages` marks it).

The check runs from the harness `beforeModelCall` hook, so it also fires **mid-turn**.

## Boundary

The kept tail is chosen by token budget (`keepRecentTokens`, at least `minKeepMessages` messages), then adjusted so that:

- it never starts with a `tool` message and never separates an assistant tool call from its results;
- it starts with a user message (the most recent user message before the tail is hoisted in front if needed), and the most recent user message is always kept.

This works for one user message followed by hundreds of tool messages. The result is `[summary, user message, ...tail]`.

## Keeping the current run whole

By default a long run can have its own early messages summarized. To prevent that:

```typescript
compaction: {
  contextWindow: 272_000,
  protectCurrentRun: true,
  midRunTriggerAtInputTokens: 244_800, // optional: interrupt a run only when the context is nearly used up
  currentRunMessages: 0,               // optional: see below
}
```

- `protectCurrentRun` summarizes only messages from before the run. Its prompt, replies, reasoning, provider state, tool calls and tool results stay exactly as they are, and `transformKept` never receives them.
- `midRunTriggerAtInputTokens` replaces the trigger for every call after a run's first, and for every call of a resumed run. It never lowers the normal trigger.
- `currentRunMessages` is for a resumed run: how many messages at the end of `history` already belong to it.

When a run fills the window by itself there is nothing earlier to summarize. The call is then made as it is and the provider may refuse it. That is deliberate: the run's own work is never rewritten.

## Summarizing

Tool results (and tool-call inputs) in the summarized prefix are truncated to about 2k characters with a marker. If the prefix is still larger than about 70% of the summary model's window (`summaryContextWindow`, falling back to `contextWindow`), it is summarized in chunks: chunk 1, then the running summary folded with chunk 2, and so on.

`DEFAULT_SUMMARY_PROMPT` is generic: it preserves decisions, open tasks and commitments, identifiers, paths and links, what is waiting on whom, and user preferences, and keeps pointers so older detail can be found by searching a transcript. Pass your own `summaryPrompt` for a domain-specific summary.

## Transforming the kept messages

`transformKept(kept, { signal })` is an optional async hook called once per compaction, alongside the summary call(s), with the kept messages (the hoisted user message, if any, then the verbatim tail). Return a replacement list, for example the same tool results with large payloads condensed by a cheaper model. The compaction already rewrites the history, so this adds no extra cache invalidation, and the summary still reads the original messages. It runs concurrently with the summary, so a slow hook adds latency only beyond the summary's own; if the summary fails, its result is discarded. `result.turnMessages` keeps the originals, so an archive built from it is unchanged.

The returned list must have the same length and the same role at every index, and each tool message must keep its `toolCallId`. A throw, an abort or any other shape leaves the kept messages as they were: the hook can never break a compaction.

## Failure and abort

If the summary call fails, returns nothing, or is aborted, the history is left unchanged and the turn continues. After a failure, compaction is not retried for the rest of that turn.

## Result contract

```typescript
const result = await agent.ask(prompt, history)

result.messages       // compacted live history: persist this as working memory
result.turnMessages   // EVERY message appended this turn, in order, including messages
                      // a mid-turn compaction later folded away. Summaries excluded.
result.compactions    // one entry per compaction (absent if none):
                      // { beforeTurnMessageIndex, summaryText, messagesRemoved,
                      //   usage: { inputTokens, outputTokens } }
result.compacted      // true if any compaction ran
result.usage          // includes summary calls; compactionInputTokens / compactionOutputTokens
                      // break the summary part out
```

`beforeTurnMessageIndex` indexes into `turnMessages`; `0` means turn start. To archive a full transcript, write `turnMessages` and insert each compaction before the message at its index. The same fields are on aborted results (`AgentAbortedError.partial` and the `aborted` stream event).

The summary is a `role: 'system'` message with `meta.kind === 'compaction'`; use `isCompactionSummary(m)` to detect it.

## Stream events

`compaction_start` fires before a summary call; `compaction_end` follows with `{ messagesRemoved, summaryTokens, summaryText }`, plus `error` when the summary failed or was aborted (history unchanged). Budgets are checked after summary calls, and a trip emits `budget_exceeded` as usual.

## Persistence

- **Compacted-only:** save `result.messages` after each turn and load it next turn.
- **Transcript + live state:** also append `result.turnMessages` (and a row per `result.compactions`) to an append-only archive. Never derive the archive by slicing `result.messages` by the old history length: compaction shrinks it.
