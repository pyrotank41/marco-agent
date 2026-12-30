import { Harness, AnthropicProvider, type Tool, type Hooks, type BeforeToolCallOutput, type ModelProvider, type ModelConfig, type Message, type AssistantMessage, type UserMessageContentPart } from 'marco-harness'
import { currentTimeTool } from './tools/current-time.js'
import { type Usage, type CostUsage, type PricingFunction, emptyUsage, addUsage, fromHarnessUsage, turnUsage, withCost } from './usage.js'
import { type CompactionConfig, performCompaction, planCompaction, estimateNextCallTokens, effectiveTrigger, midRunTrigger } from './compaction.js'

export type BudgetConfig = {
  maxInputTokensPerTurn?: number
  maxOutputTokensPerTurn?: number
  maxModelCallsPerTurn?: number
  maxCostUsdPerTurn?: number
  pricing?: PricingFunction
  onExceeded?: 'abort' | 'warn'
}

export type MarcoAgentOptions = {
  systemPrompt?: string
  model?: string
  maxTokens?: number
  temperature?: number
  tools?: Tool[]
  hooks?: Hooks
  provider?: ModelProvider
  apiKey?: string
  maxIterations?: number
  pricing?: PricingFunction
  budget?: BudgetConfig
  // Optional. Without it, no compaction happens. When set, the context is
  // checked before EVERY model call (so a long single-turn tool run is
  // compacted mid-turn). summaryModel defaults to this agent's model and
  // summaryPrompt to DEFAULT_SUMMARY_PROMPT.
  compaction?: CompactionConfig
  /**
   * External AbortSignal that cancels the run. When fired, the in-flight
   * model call is aborted (mid-stream), tool calls are short-circuited,
   * and ask()/stream() either throw AgentAbortedError (ask) or yield
   * an 'aborted' event (stream). For an ergonomic alternative, call
   * agent.abort(reason) — internally mirrors this signal.
   */
  signal?: AbortSignal
}

export type RunOptions = {
  /** Per-call abort signal. Overrides MarcoAgentOptions.signal if both set. */
  signal?: AbortSignal
}

/**
 * Prompt input to ask()/stream(). When string, the agent forwards
 * the text-only path. When an array of content parts, the parts ride
 * through marco-harness onto UserMessage.content for native multimodal
 * rendering (images, PDFs) by capable providers.
 *
 * The text fallback for transcript/compaction purposes is computed by
 * `promptToText` — joining any `text` parts with newlines and emitting
 * a brief mention for non-text parts so logs and compaction summaries
 * stay readable.
 */
export type AgentPrompt = string | UserMessageContentPart[]

/** Turn usage: summary calls are included in the base counters, and also
 *  broken out in the compaction* fields. */
export type TurnUsage = CostUsage & {
  compactionInputTokens: number
  compactionOutputTokens: number
}

/** One compaction performed during a turn. */
export type CompactionRecord = {
  /** Index into `turnMessages` the summary precedes. 0 = turn start. */
  beforeTurnMessageIndex: number
  summaryText: string
  messagesRemoved: number
  /** Tokens spent on the summary call(s). */
  usage: { inputTokens: number; outputTokens: number }
}

export type AskResult = {
  text: string
  // Chain-of-thought, when the underlying model emitted reasoning tokens
  // (DeepSeek R1/V4-Pro, OpenAI o-series, etc.). Concatenation of all
  // assistant turns' reasoning content for this ask.
  reasoning?: string
  // The live (possibly compacted) history after this turn. Persist this as
  // the conversation's working memory.
  messages: Message[]
  // EVERY message appended during this turn, in order, including messages a
  // mid-turn compaction later folded into a summary. Compaction summaries are
  // not included. Archive this (plus `compactions`) as the transcript.
  turnMessages: Message[]
  // One entry per compaction this turn. Absent when none happened.
  compactions?: CompactionRecord[]
  usage: TurnUsage
  // True when history was compacted during this turn. Absent otherwise.
  compacted?: boolean
}

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call_start'; id: string; name: string }
  | { type: 'tool_call_end'; id: string }
  | { type: 'usage'; usage: TurnUsage }
  | { type: 'budget_exceeded'; reason: string; usage: TurnUsage }
  | { type: 'compaction_start' }
  | {
      type: 'compaction_end'
      messagesRemoved: number
      summaryTokens: number
      summaryText: string
      // Set when the summary failed or was aborted; history was left unchanged.
      error?: string
    }
  | { type: 'done'; result: AskResult }
  | { type: 'aborted'; result: AskResult; reason?: string }

const DEFAULT_SYSTEM_PROMPT = `You are a helpful AI assistant built on the marco-harness framework.
Be concise, accurate, and use your tools when they would give a more reliable answer than guessing.`

const DEFAULT_MODEL = 'claude-sonnet-4-6'

export class BudgetExceededError extends Error {
  constructor(public readonly reason: string, public readonly usage: CostUsage) {
    super(`Budget exceeded: ${reason}`)
    this.name = 'BudgetExceededError'
  }
}

/**
 * Thrown by ask() when the run is cancelled (via agent.abort() or an
 * AbortSignal). Carries the partial result so callers can persist what
 * was completed before the cancellation.
 */
export class AgentAbortedError extends Error {
  constructor(public readonly reason: string, public readonly partial: AskResult) {
    super(`Agent run aborted: ${reason}`)
    this.name = 'AgentAbortedError'
  }
}

export class MarcoAgent {
  private readonly options: MarcoAgentOptions
  private readonly provider: ModelProvider
  private currentRun: AbortController | null = null

  constructor(options: MarcoAgentOptions = {}) {
    this.provider = options.provider ?? new AnthropicProvider({ apiKey: options.apiKey })
    this.options = options
  }

  /**
   * Abort the in-flight ask()/stream() call, if any. No-op when nothing
   * is running. The run unwinds at the next cancellation point: the
   * model fetch is cancelled mid-stream (tokens stop being billed), any
   * in-flight tool calls are short-circuited, and the run resolves with
   * partial state. ask() then throws AgentAbortedError; stream() yields
   * a final 'aborted' event.
   */
  abort(reason?: string): void {
    this.currentRun?.abort(reason ?? 'manually aborted')
  }

  async ask(prompt: AgentPrompt, history: Message[] = [], options: RunOptions = {}): Promise<AskResult> {
    const { ctrl, detach } = this.makeRunController(options.signal)
    this.currentRun = ctrl

    try {
      // ask() does not abort mid-turn on budget trips; the budget is asserted
      // against total usage (summary calls included) once the turn ends.
      const { status, abortReason, ask: finalResult } = await this.runTurn(prompt, history, ctrl.signal, () => undefined, false)

      if (status === 'aborted') {
        throw new AgentAbortedError(abortReason ?? 'aborted', finalResult)
      }

      this.assertWithinBudget(finalResult.usage)
      return finalResult
    } finally {
      detach()
      if (this.currentRun === ctrl) this.currentRun = null
    }
  }

  async *stream(prompt: AgentPrompt, history: Message[] = [], options: RunOptions = {}): AsyncGenerator<StreamEvent, void, unknown> {
    const { ctrl, detach } = this.makeRunController(options.signal)
    this.currentRun = ctrl

    try {
      yield* this.streamInternal(prompt, history, ctrl)
    } finally {
      detach()
      if (this.currentRun === ctrl) this.currentRun = null
    }
  }

  private async *streamInternal(prompt: AgentPrompt, history: Message[], ctrl: AbortController): AsyncGenerator<StreamEvent, void, unknown> {
    const { signal } = ctrl
    const queue: StreamEvent[] = []
    let resolveWait: (() => void) | null = null
    let done = false
    let abandoned = false

    const wake = (): void => {
      const r = resolveWait
      resolveWait = null
      r?.()
    }
    const emit = (ev: StreamEvent): void => {
      queue.push(ev)
      wake()
    }

    const runPromise = this.runTurn(prompt, history, signal, emit, true, () => abandoned)
      .finally(() => { done = true; wake() })

    // A consumer can close the generator before it reaches await runPromise.
    // Observe rejections immediately while preserving them for active readers.
    void runPromise.catch(() => {})
    try {
      while (!done || queue.length > 0) {
        while (queue.length > 0) yield queue.shift()!
        if (!done) await new Promise<void>((resolve) => { resolveWait = resolve })
      }
    } finally {
      if (!done) {
        abandoned = true
        ctrl.abort('stream consumer closed')
      }
    }

    const { status, abortReason, ask: finalResult } = await runPromise
    if (status === 'aborted') {
      yield { type: 'aborted', result: finalResult, reason: abortReason }
    } else {
      yield { type: 'done', result: finalResult }
    }
  }

  /**
   * One turn: compaction check before every model call, usage tracking, and
   * result assembly. `emit` receives stream events as they happen (a no-op for
   * ask()). `enforceBudget` makes a tripped budget abort before the next model
   * call (stream mode). `isAbandoned` reports that the stream's reader has left.
   */
  private async runTurn(
    prompt: AgentPrompt,
    history: Message[],
    signal: AbortSignal,
    emit: (ev: StreamEvent) => void,
    enforceBudget: boolean,
    isAbandoned: () => boolean = () => false,
  ): Promise<{ status: 'completed' | 'aborted' | 'errored'; abortReason?: string; ask: AskResult }> {
    const { text: promptText, content: promptContent } = normalizePrompt(prompt)
    const compaction = this.options.compaction
    const agentModel = this.model()
    const summaryModel = compaction?.summaryModel ?? agentModel

    // Everything appended this turn (incl. messages later folded into a
    // summary). `seenLen` is how much of the live list is already recorded.
    const turnMessages: Message[] = []
    let seenLen = history.length
    const compactions: CompactionRecord[] = []
    let compactionIn = 0
    let compactionOut = 0
    let compactionCalls = 0
    let compactionDisabled = false
    let modelUsage = emptyUsage()
    let budgetTrip: { reason: string; usage: TurnUsage } | null = null

    // Where this run starts in the live list, when it must be kept whole.
    const resumedMessages = Math.min(Math.max(compaction?.currentRunMessages ?? 0, 0), history.length)
    let runStart = history.length - resumedMessages

    const overheadChars = this.estimateOverheadChars()

    const snapshot = (): TurnUsage => {
      const compUsage: Usage = { ...emptyUsage(), inputTokens: compactionIn, outputTokens: compactionOut, modelCalls: compactionCalls }
      const total = addUsage(modelUsage, compUsage)
      const costUsd = withCost(modelUsage, agentModel, this.options.pricing).costUsd
        + withCost(compUsage, summaryModel, this.options.pricing).costUsd
      return { ...total, costUsd, compactionInputTokens: compactionIn, compactionOutputTokens: compactionOut }
    }

    const noteUsage = (): void => {
      const usage = snapshot()
      emit({ type: 'usage', usage })
      const trip = this.checkBudget(usage)
      if (trip && !budgetTrip) {
        budgetTrip = { reason: trip, usage }
        emit({ type: 'budget_exceeded', reason: trip, usage })
      }
    }

    // Tee the provider so stream events and per-call usage are observed as
    // the harness consumes the model's output.
    const innerProvider = this.provider
    const tee: ModelProvider = {
      async *stream(messages, tools, config, opts) {
        for await (const ev of innerProvider.stream(messages, tools, config, opts)) {
          // Nobody is reading an abandoned stream, so drop it at the next chunk.
          // An ordinary abort is left to the provider: a reply that still
          // finishes is already paid for, so keep it and its usage.
          if (isAbandoned()) signal.throwIfAborted()
          if (ev.type === 'text_delta') emit({ type: 'text', text: ev.text })
          else if (ev.type === 'reasoning_delta') emit({ type: 'reasoning', text: ev.text })
          else if (ev.type === 'tool_call_start') emit({ type: 'tool_call_start', id: ev.id, name: ev.name })
          else if (ev.type === 'tool_call_end') emit({ type: 'tool_call_end', id: ev.id })
          else if (ev.type === 'message_end') {
            const message = ev.message as AssistantMessage
            modelUsage = addUsage(modelUsage, fromHarnessUsage(message.usage))
            noteUsage()
          }
          yield ev
        }
      },
    }

    const budgetBlocks = (): boolean =>
      enforceBudget && budgetTrip !== null && this.options.budget?.onExceeded !== 'warn'

    const userHooks = this.options.hooks ?? {}
    const hooks: Hooks = {
      ...userHooks,
      beforeModelCall: async (input) => {
        turnMessages.push(...input.messages.slice(seenLen))
        seenLen = input.messages.length
        let messages = input.messages

        // Budget guard: a trip from earlier calls rejects the next one.
        if (budgetBlocks()) return { messages, abort: true }

        // Compaction check before EVERY model call. A run under way waits for
        // the higher mid-run trigger, when one is set.
        const underWay = input.iteration > 0 || resumedMessages > 0
        const protectedCount = compaction?.protectCurrentRun ? messages.length - runStart : 0
        if (
          compaction &&
          !compactionDisabled &&
          estimateNextCallTokens(messages, overheadChars) > (underWay ? midRunTrigger : effectiveTrigger)(compaction) &&
          planCompaction(messages, compaction, protectedCount)
        ) {
          emit({ type: 'compaction_start' })
          try {
            const c = await performCompaction(innerProvider, messages, compaction, { signal, defaultModel: agentModel, protectedCount })
            if (signal.aborted) throw new Error('aborted')
            if (c.compacted) {
              compactions.push({
                // Turn-start compaction sits before the new user message.
                beforeTurnMessageIndex: input.iteration === 0 ? 0 : turnMessages.length,
                summaryText: c.summaryText,
                messagesRemoved: c.messagesRemoved,
                usage: { inputTokens: c.usage.inputTokens, outputTokens: c.usage.outputTokens },
              })
              compactionIn += c.usage.inputTokens
              compactionOut += c.usage.outputTokens
              compactionCalls += c.modelCalls
              messages = c.history
              seenLen = messages.length
              runStart = messages.length - protectedCount
              emit({ type: 'compaction_end', messagesRemoved: c.messagesRemoved, summaryTokens: c.usage.outputTokens, summaryText: c.summaryText })
              // Budgets are checked after summary calls too.
              noteUsage()
              if (budgetBlocks()) return { messages, abort: true }
            }
          } catch (err) {
            // Abort or summary failure: history stays as it was and the turn
            // continues (an abort is then honored by the harness itself).
            if (!signal.aborted) compactionDisabled = true
            emit({
              type: 'compaction_end',
              messagesRemoved: 0,
              summaryTokens: 0,
              summaryText: '',
              error: signal.aborted ? 'aborted' : err instanceof Error ? err.message : String(err),
            })
          }
        }

        if (userHooks.beforeModelCall) {
          const out = await userHooks.beforeModelCall({ ...input, messages })
          if (!out.abort) {
            seenLen = out.messages.length
            // The hook may drop or add messages: find the run's first one again.
            const first = out.messages.indexOf(messages[runStart])
            runStart = first >= 0 ? first : Math.min(runStart, seenLen)
          }
          return out
        }
        return { messages }
      },
      // Never start a tool for an aborted run. This must resolve, not reject:
      // the harness stops watching the call once the signal has fired, so a
      // rejection would go unhandled and crash the process.
      beforeToolCall: async (input) => {
        const denied: BeforeToolCallOutput = { decision: 'deny', reason: 'run aborted' }
        if (signal.aborted) return denied
        try {
          const out = await userHooks.beforeToolCall?.(input)
          return signal.aborted ? denied : out ?? { decision: 'execute' }
        } catch (err) {
          if (signal.aborted) return denied
          throw err
        }
      },
    }

    const harness = this.buildHarness(history, tee, hooks)
    const result = await harness.run(
      {
        kind: 'user_message',
        text: promptText,
        ...(promptContent ? { content: promptContent } : {}),
      },
      { signal }
    )
    turnMessages.push(...result.messages.slice(seenLen))

    // Usage and reasoning come from this turn's messages, not from slicing
    // the live history (which compaction reshuffles).
    modelUsage = turnUsage(turnMessages, 0)
    const usage = snapshot()
    const reasoning = extractTurnReasoning(turnMessages)
    const ask: AskResult = {
      text: extractFinalText(turnMessages),
      ...(reasoning !== undefined && { reasoning }),
      messages: result.messages,
      turnMessages,
      ...(compactions.length > 0 && { compactions, compacted: true as const }),
      usage,
    }
    return { status: result.status, abortReason: result.abortReason, ask }
  }

  // Rough size of content sent on every call but not part of `messages`
  // (system prompt + tool specs). Only used for the no-measurement estimate.
  private estimateOverheadChars(): number {
    let n = (this.options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT).length
    for (const t of this.options.tools ?? [currentTimeTool]) {
      try { n += t.name.length + t.description.length + JSON.stringify(t.inputJsonSchema).length } catch { /* ignore */ }
    }
    return n
  }

  /**
   * Build the per-run AbortController. Mirrors any external signal
   * (per-call options.signal or constructor-time options.signal) into
   * an internal controller, so agent.abort() can fire alongside the
   * external signal.
   */
  private makeRunController(perCallSignal?: AbortSignal) {
    const ctrl = new AbortController()
    const external = perCallSignal ?? this.options.signal
    const forward = () => ctrl.abort(external?.reason)
    if (external?.aborted) forward()
    else external?.addEventListener('abort', forward, { once: true })
    return { ctrl, detach: () => external?.removeEventListener('abort', forward) }
  }

  private model(): string {
    return this.options.model ?? DEFAULT_MODEL
  }

  private checkBudget(usage: CostUsage): string | null {
    const b = this.options.budget
    if (!b) return null
    if (b.maxInputTokensPerTurn !== undefined && usage.inputTokens > b.maxInputTokensPerTurn) return `inputTokens ${usage.inputTokens} > ${b.maxInputTokensPerTurn}`
    if (b.maxOutputTokensPerTurn !== undefined && usage.outputTokens > b.maxOutputTokensPerTurn) return `outputTokens ${usage.outputTokens} > ${b.maxOutputTokensPerTurn}`
    if (b.maxModelCallsPerTurn !== undefined && usage.modelCalls > b.maxModelCallsPerTurn) return `modelCalls ${usage.modelCalls} > ${b.maxModelCallsPerTurn}`
    if (b.maxCostUsdPerTurn !== undefined && usage.costUsd > b.maxCostUsdPerTurn) return `costUsd ${usage.costUsd.toFixed(4)} > ${b.maxCostUsdPerTurn}`
    return null
  }

  private assertWithinBudget(usage: CostUsage): void {
    const trip = this.checkBudget(usage)
    if (trip && this.options.budget?.onExceeded !== 'warn') throw new BudgetExceededError(trip, usage)
  }

  private buildHarness(initialMessages: Message[], provider: ModelProvider, hooks: Hooks): Harness {
    const modelConfig: ModelConfig = {
      model: this.model(),
      maxTokens: this.options.maxTokens ?? 4096,
      systemPrompt: this.options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      ...(this.options.temperature !== undefined && { temperature: this.options.temperature }),
    }

    return new Harness({
      provider,
      modelConfig,
      tools: this.options.tools ?? [currentTimeTool],
      hooks,
      maxIterations: this.options.maxIterations,
      initialMessages,
    })
  }
}

function extractFinalText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === 'assistant' && msg.text) {
      return msg.text
    }
  }
  return ''
}

// Concatenates reasoning across all assistant messages in the current turn.
// Returns undefined if no reasoning was emitted, so AskResult.reasoning is
// absent rather than empty.
function extractTurnReasoning(turnMessages: Message[]): string | undefined {
  const parts: string[] = []
  for (const msg of turnMessages) {
    if (msg.role === 'assistant' && msg.reasoning) parts.push(msg.reasoning)
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

/**
 * Normalize the public prompt input into the (text, content) pair the
 * inner pipeline needs. Compaction's char-count estimator and persisted
 * transcripts both want a textual fallback, so we synthesize one from
 * non-text parts (e.g. "[Image]") when the caller passed a content-only
 * payload.
 *
 * Returns content unchanged for `UserMessageContentPart[]` input — the
 * harness's providers do the provider-specific translation.
 */
export function normalizePrompt(
  prompt: AgentPrompt
): { text: string; content?: UserMessageContentPart[] } {
  if (typeof prompt === 'string') {
    return { text: prompt }
  }
  const textParts: string[] = []
  for (const p of prompt) {
    if (p.type === 'text') textParts.push(p.text)
    else if (p.type === 'image') textParts.push('[Image]')
    else if (p.type === 'document') {
      const name =
        'filename' in p.source && p.source.filename
          ? p.source.filename
          : 'document'
      textParts.push(`[Document: ${name}]`)
    }
  }
  return {
    text: textParts.join('\n'),
    content: prompt,
  }
}
