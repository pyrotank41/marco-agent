// Compaction — summarize older conversation history when the context grows
// toward the model's window, keeping a recent tail verbatim.
//
// Layer placement: this is an opinion (when to compact, what to keep, how to
// summarize) and lives in marco-agent, not marco-harness. The harness stays
// agnostic about conversation hygiene.
//
// Trigger: the LAST assistant message's real usage.inputTokens plus a chars/4
// estimate of everything appended after it (with a safety margin). Falls back
// to a pure estimate when there is no usable assistant measurement yet.
//
// Boundary: token-based and tool-safe. The kept tail never starts with a
// tool message and never separates an assistant tool call from its results.
// The most recent user message is always kept, even when it sits far before
// the tail (a long single-user-message task run).

import type { Message, ModelProvider, SystemMessage, Usage } from 'marco-harness'

// Convention shape that marco-agent stamps onto the synthesized summary's
// `meta` field. Harness has no idea about this — it just allows arbitrary
// MessageMeta. Consumers who care about compaction can import this type plus
// the isCompactionSummary type guard below to narrow safely.
export type CompactionSummaryMeta = {
  kind: 'compaction'
  // Number of original messages collapsed into this summary.
  messagesRemoved: number
  // Tokens spent on the summary LLM call(s). inputTokens covers the prefix
  // that was summarized; outputTokens covers the summary text itself.
  summaryUsage: Usage
  // Number of messages that followed this summary when it was created (the
  // kept user message plus the verbatim tail). Their recorded assistant
  // usage.inputTokens measured the pre-compaction context and is stale, so
  // the trigger estimate ignores it. Absent on summaries from older versions.
  keptMessages?: number
}

// Type guard for consumers walking result.messages. Use this to find the
// synthesized summary message and narrow its `meta` to CompactionSummaryMeta:
//
//   const summary = result.messages.find(isCompactionSummary)
//
// More robust than `m.role === 'system' && m.meta?.kind === 'compaction'`
// at the call site because it returns a properly narrowed type.
export function isCompactionSummary(
  m: Message,
): m is SystemMessage & { meta: CompactionSummaryMeta } {
  if (m.role !== 'system') return false
  const meta = m.meta as { kind?: unknown } | undefined
  return meta?.kind === 'compaction'
}

export type CompactionConfig = {
  // Optional — model id for the summary call. Defaults to the agent's own model.
  summaryModel?: string
  // Optional — instructions for the summary model. Defaults to
  // DEFAULT_SUMMARY_PROMPT.
  summaryPrompt?: string
  // The model's context window in tokens, when known. Drives the default
  // trigger: min(200_000, floor(triggerFraction * contextWindow)).
  contextWindow?: number
  // Fraction of contextWindow at which to compact. Default 0.8.
  triggerFraction?: number
  // Explicit trigger in input tokens. Overrides contextWindow/triggerFraction.
  triggerAtInputTokens?: number
  // Approximate size of the verbatim tail, in tokens. Default 20_000.
  keepRecentTokens?: number
  // Keep at least this many trailing messages verbatim. Default 4.
  minKeepMessages?: number
  // Context window of the summary model, when it differs from the agent's.
  // Falls back to contextWindow. When known, a prefix larger than ~70% of it
  // is summarized in chunks.
  summaryContextWindow?: number
  // Max output tokens for each summary call. Default 4000.
  summaryMaxTokens?: number
  /** @deprecated Ignored. The boundary is token-based; see keepRecentTokens. */
  keepLastTurns?: number
  // Optional async hook run once per compaction on the kept messages (the
  // hoisted user message, if any, plus the verbatim tail), alongside the summary
  // call(s) and before the history is rewritten. Return a replacement
  // list, for example the same tool results with large payloads condensed.
  // Compaction already rewrites the history, so this changes it without any
  // extra cache invalidation. The summary still reads the original messages.
  // If the summary fails the hook's result is discarded.
  //
  // The returned list must have the same length and, at every index, the same
  // role as `kept`, and each tool message must keep its toolCallId (so tool
  // calls stay paired with their results). Anything else, a throw, or an
  // abort leaves `kept` as it was: the hook can never break a compaction.
  transformKept?: (kept: Message[], context: { signal?: AbortSignal }) => Promise<Message[]>
  // Keep the current run whole. When set, compaction summarizes only messages
  // from before the run: its prompt, replies, reasoning, tool calls and tool
  // results stay as they are, and transformKept never sees them. With nothing
  // earlier left to summarize, no compaction happens, even past the trigger.
  protectCurrentRun?: boolean
  // Trigger, in input tokens, while a run is already under way: every model
  // call after its first, and every call of a resumed run. Set it near the
  // window so that a run is only interrupted when the context is really used
  // up. Defaults to the normal trigger, and never lowers it.
  midRunTriggerAtInputTokens?: number
  // For a resumed run: how many messages at the end of the history passed to
  // ask()/stream() already belong to it. Default 0 (a new run).
  currentRunMessages?: number
}

export type CompactionResult = {
  history: Message[]
  compacted: boolean
  // Tokens spent on the summary call(s) (zero if no compaction happened).
  usage: { inputTokens: number; outputTokens: number }
  // Number of summary model calls made (more than one when chunked).
  modelCalls: number
  // Number of messages collapsed into the summary (zero if no compaction).
  messagesRemoved: number
  // The summary text the model produced (empty if no compaction). Surfaced
  // so apps can render an expandable "what was summarized?" UI hint
  // without fishing through the rewritten history.
  summaryText: string
}

export const MAX_TRIGGER_TOKENS = 200_000
export const DEFAULT_TRIGGER_FRACTION = 0.8
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000
export const DEFAULT_MIN_KEEP_MESSAGES = 4
export const TOOL_RESULT_MAX_CHARS = 2_000
export const SUMMARY_WINDOW_FRACTION = 0.7
const ESTIMATE_MARGIN = 1.1
const DEFAULT_SUMMARY_MAX_TOKENS = 4_000

// Generic on purpose: this ships in a public library. Domain-specific
// products should pass their own `summaryPrompt`.
export const DEFAULT_SUMMARY_PROMPT = `You are compacting the earlier part of a conversation so work can continue with a much shorter context. Write a summary that a capable assistant could pick up and continue from without re-reading the original.

Preserve, as specifically as you can:
- Decisions made and the reasons behind them.
- Open tasks, next steps, and commitments (including who owns each).
- Identifiers, names, numbers, file paths, URLs and links, exactly as written.
- What is waiting on whom or on what.
- The user's stated preferences, constraints, and corrections.
- Important facts learned, including key results returned by tools.

Also keep short pointers (topics discussed, approximate dates, where something was mentioned) so older detail can be found later by searching the full transcript. Drop pleasantries, repetition, and dead ends unless they explain a decision.

If the input begins with a previous summary, fold it in: keep everything in it that still matters and update it with the newer material. Write plain, dense prose or bullets. Output only the summary.`

/* -------------------------------------------------------------------------- */
/* Trigger                                                                    */
/* -------------------------------------------------------------------------- */

export function effectiveTrigger(config: CompactionConfig | undefined): number {
  if (config?.triggerAtInputTokens !== undefined) return config.triggerAtInputTokens
  const window = config?.contextWindow
  if (window === undefined || window <= 0) return MAX_TRIGGER_TOKENS
  const fraction = config?.triggerFraction ?? DEFAULT_TRIGGER_FRACTION
  return Math.min(MAX_TRIGGER_TOKENS, Math.floor(fraction * window))
}

/** The trigger for a call made while a run is under way. */
export function midRunTrigger(config: CompactionConfig | undefined): number {
  return Math.max(effectiveTrigger(config), config?.midRunTriggerAtInputTokens ?? 0)
}

function messageChars(m: Message): number {
  switch (m.role) {
    case 'system':
    case 'user':
      return m.text.length
    case 'tool':
      return m.content.length
    case 'assistant': {
      let n = (m.text?.length ?? 0) + (m.reasoning?.length ?? 0)
      for (const tc of m.toolCalls) n += tc.name.length + safeJsonLength(tc.input)
      return n
    }
  }
}

function safeJsonLength(v: unknown): number {
  try {
    return JSON.stringify(v)?.length ?? 0
  } catch {
    return 0
  }
}

export function estimateMessageTokens(m: Message): number {
  return Math.ceil(messageChars(m) / 4)
}

export function estimateTokens(messages: Message[]): number {
  let t = 0
  for (const m of messages) t += estimateMessageTokens(m)
  return t
}

/**
 * Estimate the input tokens of the next model call.
 *
 * Uses the last assistant message's real `usage.inputTokens` (plus its own
 * output tokens, which are part of the next prompt) and a chars/4 estimate of
 * everything after it. Only the estimated part gets a 10% margin: the provider
 * counted the rest. Assistant usage recorded
 * before a compaction (the messages kept by it) is stale and skipped. With no
 * usable assistant message it is a pure chars/4 estimate of everything.
 *
 * `overheadChars` approximates content that is sent but not in `messages`
 * (system prompt, tool specs). It only matters for the pure estimate, since a
 * measured inputTokens already includes it.
 */
export function estimateNextCallTokens(messages: Message[], overheadChars = 0): number {
  let staleEnd = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (isCompactionSummary(m)) {
      staleEnd = i + (m.meta.keptMessages ?? 0)
      break
    }
  }
  for (let i = messages.length - 1; i > staleEnd; i--) {
    const m = messages[i]
    if (m.role === 'assistant' && m.usage && m.usage.inputTokens > 0) {
      const measured = m.usage.inputTokens + (m.usage.outputTokens ?? 0)
      return measured + Math.ceil(estimateTokens(messages.slice(i + 1)) * ESTIMATE_MARGIN)
    }
  }
  return Math.ceil((estimateTokens(messages) + Math.ceil(overheadChars / 4)) * ESTIMATE_MARGIN)
}

/**
 * Should `history` (plus a new prompt about to be appended) be compacted?
 * Kept for callers that decide at turn start; MarcoAgent itself checks before
 * every model call with the same estimator.
 */
export function shouldCompact(
  history: Message[],
  prompt: string,
  config: CompactionConfig | undefined,
  overheadChars = 0,
): boolean {
  if (!config) return false
  const next: Message[] = [...history, { role: 'user', text: prompt }]
  if (estimateNextCallTokens(next, overheadChars) <= effectiveTrigger(config)) return false
  return planCompaction(next, config) !== null
}

/* -------------------------------------------------------------------------- */
/* Boundary                                                                   */
/* -------------------------------------------------------------------------- */

export type CompactionPlan = {
  // Messages to summarize (excludes a hoisted user message).
  prefix: Message[]
  // Kept verbatim, in order. May start with the hoisted most-recent user
  // message followed by the tail.
  kept: Message[]
}

/**
 * Index of the first message of the verbatim tail. Everything before it is
 * the prefix. Guarantees: the tail never starts with a `tool` message, and an
 * assistant tool call is never separated from its results. Returns 0 when
 * nothing can be split off.
 */
export function findTailStart(
  messages: Message[],
  opts: { keepRecentTokens?: number; minKeepMessages?: number } = {},
): number {
  const budget = opts.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS
  const minKeep = Math.max(1, opts.minKeepMessages ?? DEFAULT_MIN_KEEP_MESSAGES)
  let acc = 0
  let b = messages.length
  while (b > 0) {
    const next = b - 1
    const cost = estimateMessageTokens(messages[next])
    if (messages.length - b >= minKeep && acc + cost > budget) break
    acc += cost
    b = next
  }
  // Never start the tail on a tool result: pull its assistant (and any
  // sibling results) into the tail.
  while (b > 0 && messages[b].role === 'tool') b--
  return b
}

/**
 * Split messages into a prefix to summarize and a kept list. The most recent
 * user message is always kept: if it lies before the tail it is hoisted in
 * front of it. Returns null when there is nothing worth summarizing.
 */
export function planCompaction(
  messages: Message[],
  config: Pick<CompactionConfig, 'keepRecentTokens' | 'minKeepMessages'> = {},
  // Messages at the end that must stay in the tail (see protectCurrentRun).
  protectedCount = 0,
): CompactionPlan | null {
  const b = findTailStart(messages, {
    ...config,
    minKeepMessages: Math.max(config.minKeepMessages ?? DEFAULT_MIN_KEEP_MESSAGES, protectedCount),
  })
  if (b <= 0) return null

  let prefix = messages.slice(0, b)
  let kept = messages.slice(b)
  // The kept list must open with a user message (tool-calling providers
  // reject a conversation that starts with an assistant turn). If the tail
  // does not, hoist the most recent user message before it. When the tail
  // has no user message at all this is the conversation's most recent user
  // message, so "always keep the latest user message" holds either way.
  if (kept[0].role !== 'user') {
    let anchor = -1
    for (let i = b - 1; i >= 0; i--) {
      if (messages[i].role === 'user') { anchor = i; break }
    }
    if (anchor < 0) return null
    prefix = prefix.filter((_, i) => i !== anchor)
    kept = [messages[anchor], ...kept]
  }
  // Only an earlier summary left to "summarize": nothing to gain.
  if (prefix.length === 0 || (prefix.length === 1 && isCompactionSummary(prefix[0]))) return null
  return { prefix, kept }
}

/* -------------------------------------------------------------------------- */
/* Summarization                                                              */
/* -------------------------------------------------------------------------- */

export async function performCompaction(
  provider: ModelProvider,
  history: Message[],
  config: CompactionConfig,
  options: { signal?: AbortSignal; defaultModel?: string; protectedCount?: number } = {},
): Promise<CompactionResult> {
  const none: CompactionResult = {
    history,
    compacted: false,
    usage: { inputTokens: 0, outputTokens: 0 },
    modelCalls: 0,
    messagesRemoved: 0,
    summaryText: '',
  }
  const protectedCount = Math.min(options.protectedCount ?? 0, history.length)
  const plan = planCompaction(history, config, protectedCount)
  if (!plan) return none

  const model = config.summaryModel ?? options.defaultModel
  if (!model) throw new Error('compaction: no summaryModel configured and no default model available')
  const prompt = config.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT
  const maxTokens = config.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS

  const units = plan.prefix.map(messageToText)
  const chunks = chunkUnits(units, prompt, config.summaryContextWindow ?? config.contextWindow, maxTokens)

  // The hook only reads the kept messages, so it runs alongside the summary calls
  // instead of after them. It never rejects (see applyTransformKept).
  // It is not given protected messages, so it cannot shorten them.
  const open = plan.kept.length - protectedCount
  const keptPromise = applyTransformKept(plan.kept.slice(0, open), config.transformKept, options.signal)
    .then((changed) => [...changed, ...plan.kept.slice(open)])

  let summaryText = ''
  let inputTokens = 0
  let outputTokens = 0
  let modelCalls = 0
  for (const chunk of chunks) {
    const body = summaryText
      ? `--- summary so far ---\n${summaryText}\n\n--- next part of the conversation ---\n${chunk}`
      : `--- conversation to summarize ---\n${chunk}`
    const r = await summarizeOnce(provider, model, `${prompt}\n\n${body}`, maxTokens, options.signal)
    summaryText = r.text
    inputTokens += r.inputTokens
    outputTokens += r.outputTokens
    modelCalls += 1
  }

  const trimmed = summaryText.trim()
  if (!trimmed) throw new Error('compaction: summary model returned empty text')

  const kept = await keptPromise

  const summaryMessage: Message = {
    role: 'system',
    text: `Summary of earlier conversation:\n${trimmed}`,
    meta: {
      kind: 'compaction',
      messagesRemoved: plan.prefix.length,
      summaryUsage: { inputTokens, outputTokens },
      keptMessages: kept.length,
    } satisfies CompactionSummaryMeta,
  }

  return {
    history: [summaryMessage, ...kept],
    compacted: true,
    usage: { inputTokens, outputTokens },
    modelCalls,
    messagesRemoved: plan.prefix.length,
    summaryText: trimmed,
  }
}

// Runs the transformKept hook and accepts its result only when it is a
// structurally identical list (same length, same role at every index, tool
// messages keep their toolCallId). A throw, an abort or a malformed result
// keeps the original messages.
async function applyTransformKept(
  kept: Message[],
  hook: CompactionConfig['transformKept'],
  signal?: AbortSignal,
): Promise<Message[]> {
  if (!hook || kept.length === 0) return kept
  try {
    const out = await hook(kept, signal ? { signal } : {})
    if (signal?.aborted) return kept
    if (!Array.isArray(out) || out.length !== kept.length) return kept
    for (let i = 0; i < kept.length; i++) {
      const a = kept[i]
      const b = out[i]
      if (!b || a.role !== b.role) return kept
      if (a.role === 'tool' && b.role === 'tool' && a.toolCallId !== b.toolCallId) return kept
    }
    return out
  } catch {
    return kept
  }
}

async function summarizeOnce(
  provider: ModelProvider,
  model: string,
  text: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
  let out = ''
  let inputTokens = 0
  let outputTokens = 0
  for await (const ev of provider.stream(
    [{ role: 'user', text }],
    [],
    { model, maxTokens },
    signal ? { signal } : undefined,
  )) {
    if (ev.type === 'text_delta') out += ev.text
    else if (ev.type === 'message_end') {
      out = ev.message.text ?? out
      inputTokens = ev.message.usage.inputTokens
      outputTokens = ev.message.usage.outputTokens
    }
  }
  return { text: out, inputTokens, outputTokens }
}

// Split rendered messages into chunks that each fit within ~70% of the summary
// model's window (leaving room for the prompt and the running summary). One
// chunk when the window is unknown or everything fits.
function chunkUnits(
  units: string[],
  prompt: string,
  window: number | undefined,
  maxTokens: number,
): string[] {
  if (units.length === 0) return ['']
  const whole = units.join('\n\n')
  if (!window || window <= 0) return [whole]
  const limit = Math.floor(SUMMARY_WINDOW_FRACTION * window)
  const promptTokens = Math.ceil(prompt.length / 4)
  if (promptTokens + Math.ceil(whole.length / 4) <= limit) return [whole]

  // Each later chunk also carries the running summary (at most maxTokens).
  const budgetChars = Math.max(1_000, (limit - promptTokens - maxTokens) * 4)
  const chunks: string[] = []
  let cur: string[] = []
  let curChars = 0
  for (let unit of units) {
    if (unit.length > budgetChars) unit = unit.slice(0, budgetChars) + `\n[... truncated ${unit.length - budgetChars} chars]`
    if (cur.length > 0 && curChars + unit.length + 2 > budgetChars) {
      chunks.push(cur.join('\n\n'))
      cur = []
      curChars = 0
    }
    cur.push(unit)
    curChars += unit.length + 2
  }
  if (cur.length > 0) chunks.push(cur.join('\n\n'))
  return chunks
}

export function truncateForSummary(text: string, max = TOOL_RESULT_MAX_CHARS): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n[... truncated ${text.length - max} chars]`
}

function messageToText(m: Message): string {
  switch (m.role) {
    case 'system':
      return `[system] ${m.text}`
    case 'user':
      return `[user] ${m.text}`
    case 'assistant': {
      const parts: string[] = []
      if (m.text) parts.push(`[assistant] ${m.text}`)
      for (const tc of m.toolCalls) {
        let input: string
        try { input = JSON.stringify(tc.input) ?? '' } catch { input = '[unserializable]' }
        parts.push(`[assistant tool_call ${tc.name}] ${truncateForSummary(input)}`)
      }
      return parts.join('\n')
    }
    case 'tool':
      return `[tool result${m.isError ? ' ERROR' : ''}] ${truncateForSummary(m.content)}`
  }
}
