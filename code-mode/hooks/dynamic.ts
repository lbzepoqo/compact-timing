import type {
  EngineInterface,
  Hook,
  SessionCompactInput,
  SessionCompactResult,
  SessionContextBreakdown,
  SessionMessage,
  SessionPromptCache,
  SessionUsage,
  Timer,
} from 'claude-code'
import type { Cell, Limits, Mark, OwnCompact, PointerOutcome, PointerParts, PointerStep, TurnCells } from './logic'
import {
  commitSubjects,
  handoffText,
  isCommitLogged,
  lastReply,
  markInstructions,
  maxKeptChars,
  maxResumes,
  ownCompactFailure,
  pluginCompactArgs,
  pointerText,
  report,
  resumePrompt,
  settleCompaction,
  summaryReason,
  thousands,
  workPart,
} from './logic'

/**
 * Dynamic, cache-aware, partial-compaction policy shared by `compact-timing` and
 * `compact-timing-code-mode`. Pure functions here are tested both by unit tests
 * and by the offline transcript replay harness (`scripts/eval-replay.ts`).
 */

export type DynamicConfig = {
  dynamicMode: boolean
  sidecarJudge: boolean
  partialCompact: boolean
}

export type WorkPhase = 'idle' | 'working' | 'debugging' | 'waiting' | 'boundary'

export type SplitKind = 'commit' | 'topic_shift' | 'judge' | 'mark'

export type SplitPoint = {
  /** Message count at the split (messages before this index are finished work). */
  messageIndex: number
  /** Context token count when the split was recorded. */
  tokensAtSplit: number
  kind: SplitKind
  summary: string
  at: number
  /** Normalized prefix of the message right before the split so rewrites invalidate stale offsets. */
  anchorText?: string
}

export type TopicRelevance = 'unrelated' | 'summary_only' | 'recent_verbatim' | 'full_verbatim'

export type TopicShiftVerdict = {
  relevance: TopicRelevance
  isNewTask: boolean
  reason: string
  at: number
}

export type ForkJudgeState = 'task_done' | 'milestone_saved' | 'mid_debugging' | 'active_work' | 'waiting_external'

export type ForkJudgeVerdict = {
  state: ForkJudgeState
  /** Number of recent user turns to keep verbatim via partial compaction (0 = full compact). */
  keepFromLastUserTurns: number
  focus: string
  userSteps: string
}

/**
 * Per-conversation dynamic state kept with the transcript (`lasts: "transcript"`).
 * Strictly bounded so serialized JSON stays well under `maxKeptChars` (typically < 4 KB).
 */
export type DynamicState = {
  phase: WorkPhase
  recentFailure: boolean
  lastSplit: SplitPoint | null
  stretchKeywords: string[]
  pendingTopicShift: TopicShiftVerdict | null
  lastActivityAt: number
  lastJudgeAt: number
  lastJudgeTokens: number
  turnsSinceCompact: number
  commitInTurn: boolean
  /** Timestamp when an explicit `busy` mark was last set, so earlier commits/topic shifts cannot supersede a newer `busy`. */
  busySetAt?: number
}

export const emptyDynamicState: DynamicState = {
  phase: 'idle',
  recentFailure: false,
  lastSplit: null,
  stretchKeywords: [],
  pendingTopicShift: null,
  lastActivityAt: 0,
  lastJudgeAt: 0,
  lastJudgeTokens: 0,
  turnsSinceCompact: 0,
  commitInTurn: false,
}

export type EffectiveThresholds = {
  ceiling: number
  /** Minimum context below which dynamic mode never compacts or calls sidecars. */
  floorTokens: number
  /** Boundary threshold when prompt cache is cold or expiring soon. */
  coldBoundaryTokens: number
  /** Boundary threshold when prompt cache is warm. */
  warmBoundaryTokens: number
  /** Context size where partial compaction trims dead pre-split tokens even mid-work. */
  partialTriggerTokens: number
  /** Dynamic soft limit when no boundary or split exists. */
  softTokens: number
  /** Long-turn size nudge threshold (earlier than autoCompactThreshold so turns don't collide with it). */
  nudgeTokens: number
  /** Minimum dead tokens before a split point to justify partial compaction. */
  minDeadTokens: number
  /** Whether tool results dominate the context (>55% of message tokens). */
  isToolBloat: boolean
}

export type CacheStatus = {
  isWarm: boolean
  /** Milliseconds until cache expires, or 0 if cold/unknown-expired, or undefined if unknown. */
  remainingMs: number | undefined
  isExpiringSoon: boolean
  ttlMs: number
}

// Expiring within 3 minutes counts as effectively cold for compaction timing: the next turn is
// likely to pay a full cache write anyway.
export const expiringSoonMs = 180_000
// Floor cap on 400k+ windows; scaled proportionally on smaller windows and bounded by limits.boundaryTokens.
const absoluteFloorTokens = 120_000
const maxKeywords = 30
const maxSummaryChars = 300

/** Reads prompt-cache warmth and time remaining from `usage.promptCache` (or falls back cleanly). */
export const readCacheStatus = (promptCache: SessionPromptCache | undefined, now: number): CacheStatus => {
  if (!promptCache) return { isWarm: true, remainingMs: undefined, isExpiringSoon: false, ttlMs: 300_000 }
  const ttlMs = promptCache.ttl === '1h' ? 3_600_000 : 300_000
  const remainingMs = promptCache.expiresAt === undefined ? undefined : Math.max(0, promptCache.expiresAt - now)
  const isWarm = promptCache.isWarm && (remainingMs === undefined || remainingMs > 0)
  const isExpiringSoon = !isWarm || (remainingMs !== undefined && remainingMs <= expiringSoonMs)
  return { isWarm, remainingMs, isExpiringSoon, ttlMs }
}

/** Whether tool results make up >55% of conversation message tokens (high dead-weight bloat). */
export const hasToolResultBloat = (breakdown: SessionContextBreakdown | undefined): boolean => {
  const mb = breakdown?.messageBreakdown
  if (!mb) return false
  const msgTotal = mb.toolCallTokens + mb.toolResultTokens + mb.assistantMessageTokens + mb.userMessageTokens
  return msgTotal >= 40_000 && mb.toolResultTokens / msgTotal >= 0.55
}

/**
 * Computes live, window- and composition-adaptive compaction thresholds.
 * Automatically adapts to 200k, 400k, 500k, and 1M compaction windows while staying
 * bounded by the user's configured `limits`.
 */
export const effectiveThresholds = (
  limits: Limits,
  windowOrCeiling?: { window?: number; autoCompactThreshold?: number; breakdown?: SessionContextBreakdown; baseTokens?: number },
): EffectiveThresholds => {
  const autoThreshold = windowOrCeiling?.autoCompactThreshold ?? windowOrCeiling?.breakdown?.autoCompactThreshold
  const rawWindow = windowOrCeiling?.breakdown?.rawMaxTokens ?? windowOrCeiling?.window
  // Effective hard ceiling: autoCompactThreshold if known, else 80% of window (capped at 400k for 1M models
  // when autoCompactThreshold is unknown, matching Claude Code's 400k default auto-compact), else softTokens * 1.33.
  const inferredCeiling =
    autoThreshold && autoThreshold > 0
      ? autoThreshold
      : rawWindow && rawWindow > 0
        ? Math.min(Math.round(rawWindow * 0.8), Math.max(limits.softTokens + 100_000, 400_000))
        : Math.max(limits.softTokens + 100_000, 400_000)

  const ceiling = Math.max(120_000, inferredCeiling)
  const isToolBloat = hasToolResultBloat(windowOrCeiling?.breakdown)
  const bloatFactor = isToolBloat ? 0.9 : 1.0
  const baseTokens = windowOrCeiling?.baseTokens ?? 35_000

  // Keep dynamic thresholds safely above the ~100k early-compaction churn zone on 400k+ windows
  // while scaling down proportionally on 200k windows and staying bounded by the user's limits.
  const scaledFloor = Math.min(absoluteFloorTokens, Math.round(ceiling * 0.4))
  const floorTokens = Math.min(
    limits.boundaryTokens,
    Math.max(scaledFloor, Math.min(baseTokens + 40_000, Math.round(ceiling * 0.4)), Math.round(ceiling * 0.3)),
  )
  const coldBoundaryTokens = Math.max(floorTokens, Math.min(limits.boundaryTokens, Math.round(ceiling * 0.45 * bloatFactor)))
  const warmBoundaryTokens = Math.max(coldBoundaryTokens, Math.min(limits.boundaryTokens, Math.round(ceiling * 0.5 * bloatFactor)))
  const partialTriggerTokens = Math.max(warmBoundaryTokens, Math.min(limits.softTokens, Math.round(ceiling * 0.6 * bloatFactor)))
  const softTokens = Math.max(partialTriggerTokens, Math.min(limits.softTokens, Math.round(ceiling * 0.75)))
  const nudgeTokens = Math.max(partialTriggerTokens, Math.min(softTokens, Math.round(ceiling * 0.7 * bloatFactor)))
  // Cap minDeadTokens below the largest split that can survive below warmBoundaryTokens (~warmBoundaryTokens - baseTokens)
  // so 1M ceilings with lower user limits (e.g. 200k boundary) still allow partial trims.
  const maxReachableDead = Math.max(10_000, Math.round(Math.max(0, warmBoundaryTokens - baseTokens) * 0.6))
  const minDeadTokens = Math.min(Math.max(45_000, Math.round(ceiling * 0.18)), maxReachableDead)

  return {
    ceiling,
    floorTokens,
    coldBoundaryTokens,
    warmBoundaryTokens,
    partialTriggerTokens,
    softTokens,
    nudgeTokens,
    minDeadTokens,
    isToolBloat,
  }
}

// --- Lexical topic-shift pre-filter (0 API cost) ---
const stopWords = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'not', 'but', 'are', 'was', 'were',
  'will', 'would', 'can', 'could', 'should', 'what', 'when', 'where', 'which', 'how', 'why', 'who',
  'all', 'any', 'some', 'more', 'most', 'also', 'just', 'only', 'into', 'out', 'about', 'after',
  'before', 'between', 'then', 'than', 'them', 'they', 'their', 'there', 'here', 'your', 'you',
  'our', 'please', 'thanks', 'yes', 'okay', 'sure', 'now', 'let', 'make', 'check', 'look', 'see',
  'run', 'get', 'set', 'add', 'use', 'using', 'like', 'need', 'want', 'does', 'did', 'done',
  'still', 'one', 'two', 'file', 'files', 'code', 'line', 'lines', 'change', 'changes',
])

const explicitSwitchPattern =
  /^(?:now\s+(?:let'?s|let\s+us|can you|switch|move|pivot)|switching\s+(?:to|gears)|new\s+task|unrelated|different\s+(?:question|topic|task)|separate\s+(?:question|task)|by\s+the\s+way|on\s+another\s+note|next\s+task\b)/i

/** Extracts distinctive lowercase keywords from text or file paths, capped for compact storage. */
export const extractStretchKeywords = (text: string, limit = maxKeywords): string[] => {
  const words = text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []
  const unique: string[] = []
  const seen = new Set<string>()
  for (const word of words) {
    if (stopWords.has(word) || word.length > 40 || seen.has(word)) continue
    seen.add(word)
    unique.push(word)
    if (unique.length >= limit) break
  }
  return unique
}

export const mergeKeywords = (existing: readonly string[], incoming: readonly string[]): string[] => {
  const merged = [...existing]
  const seen = new Set(existing)
  for (const kw of incoming) {
    if (!seen.has(kw)) {
      seen.add(kw)
      merged.push(kw)
    }
  }
  return merged.slice(-maxKeywords)
}

export const keywordOverlap = (a: readonly string[], b: readonly string[]): number => {
  if (a.length === 0 || b.length === 0) return 0
  const setA = new Set(a)
  let shared = 0
  const uniqueB = new Set(b)
  for (const word of uniqueB) {
    if (setA.has(word)) shared++
  }
  const union = setA.size + uniqueB.size - shared
  return union === 0 ? 0 : shared / union
}

/**
 * Zero-cost pre-filter on `prompt.submit`: determines whether a new user prompt looks like
 * a potential topic shift worth scoring with Haiku (or acting on deterministically).
 */
export const topicShiftCandidate = (
  promptText: string,
  state: DynamicState,
  tokens: number | undefined,
  thresholds: EffectiveThresholds,
  now: number,
  cache: CacheStatus,
): { shouldScore: boolean; deterministicShift: boolean; reason: string } => {
  const trimmed = promptText.trim()
  if (tokens === undefined || tokens < thresholds.floorTokens || trimmed.length < 12) {
    return { shouldScore: false, deterministicShift: false, reason: 'below-floor-or-short' }
  }
  if (explicitSwitchPattern.test(trimmed)) {
    return { shouldScore: true, deterministicShift: true, reason: 'explicit-topic-switch-phrase' }
  }
  const promptKws = extractStretchKeywords(trimmed, 20)
  if (promptKws.length < 2 || state.stretchKeywords.length === 0) {
    return { shouldScore: false, deterministicShift: false, reason: 'insufficient-signal' }
  }
  const overlap = keywordOverlap(promptKws, state.stretchKeywords)
  const idleMs = state.lastActivityAt > 0 ? Math.max(0, now - state.lastActivityAt) : 0
  if (idleMs >= 30 * 60_000 && overlap < 0.15) {
    return { shouldScore: true, deterministicShift: true, reason: `idle-${Math.round(idleMs / 60_000)}m-low-overlap` }
  }
  if ((cache.isExpiringSoon || idleMs >= 10 * 60_000) && promptKws.length >= 2 && overlap < 0.12) {
    return { shouldScore: true, deterministicShift: true, reason: 'cold-cache-low-overlap' }
  }
  if (promptKws.length >= 2 && overlap < 0.15) {
    return { shouldScore: true, deterministicShift: false, reason: 'low-overlap-candidate' }
  }
  return { shouldScore: false, deterministicShift: false, reason: 'same-topic' }
}

// --- Sidecar judge eligibility, schemas, prompts, and parsers ---

export const topicShiftSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    relevance: { type: 'string', enum: ['unrelated', 'summary_only', 'recent_verbatim', 'full_verbatim'] },
    isNewTask: { type: 'boolean' },
    reason: { type: 'string' },
  },
  required: ['relevance', 'isNewTask', 'reason'],
  additionalProperties: false,
}

export const forkJudgeSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    state: { type: 'string', enum: ['task_done', 'milestone_saved', 'mid_debugging', 'active_work', 'waiting_external'] },
    // Anthropic structured outputs rejects `minimum`/`maximum` on integers (HTTP 400); `parseForkJudgeVerdict` clamps 0..5.
    keepFromLastUserTurns: { type: 'integer' },
    focus: { type: 'string' },
    userSteps: { type: 'string' },
  },
  required: ['state', 'keepFromLastUserTurns', 'focus', 'userSteps'],
  additionalProperties: false,
}

export const topicShiftPrompt = (stretchKeywords: readonly string[], lastReplySnippet: string, newPrompt: string): string =>
  [
    'Classify how much of the previous conversation transcript the NEW USER PROMPT needs.',
    'Answer strictly as JSON matching the schema: {"relevance": "unrelated"|"summary_only"|"recent_verbatim"|"full_verbatim", "isNewTask": boolean, "reason": "<short>"}',
    '- unrelated: brand-new topic/task needing nothing from earlier turns.',
    '- summary_only: new phase/task that only needs a brief summary/handoff of prior conclusions.',
    '- recent_verbatim: continues recent work, only the latest turn(s) matter verbatim.',
    '- full_verbatim: needs exact details/errors/outputs from earlier in the session.',
    `Previous stretch topics/files: ${stretchKeywords.slice(0, 20).join(', ') || 'unknown'}`,
    `Last assistant reply excerpt: ${lastReplySnippet.slice(0, 600) || 'none'}`,
    `NEW USER PROMPT: ${newPrompt.slice(0, 1000)}`,
  ].join('\n')

/**
 * Prompt for `$.model.fork` (reads the warm main-thread cache directly — asks for terse JSON
 * without extended thinking so it completes fast and cheaply with no effort override).
 */
export const forkJudgePrompt = (): string =>
  [
    'You have no tools. Answer immediately without extended thinking, strictly as one JSON object and nothing else:',
    '{"state":"task_done"|"milestone_saved"|"mid_debugging"|"active_work"|"waiting_external","keepFromLastUserTurns":0,"focus":"...","userSteps":"..."}',
    'Rules:',
    '- task_done: current request/task is complete or answered; safe to compact everything.',
    '- milestone_saved: major step finished and saved (commit/plan/file/PR), further steps remain.',
    '- mid_debugging: active error/test failure investigation whose exact output exists only in this conversation.',
    '- active_work: multi-step edit/investigation currently mid-flight.',
    '- waiting_external: waiting on CI, user verification, or a running background task.',
    '- keepFromLastUserTurns: 0 if the whole conversation can be compacted cleanly, else 1-3 to keep the newest active user turn(s) verbatim.',
    '- focus: concise handoff (<=300 chars): goal, what is done, next step, key file paths, open decisions.',
    '- userSteps: exact commands or questions given to the user that are still unanswered, or "".',
  ].join('\n')

/** Compact digest for the cold-cache Haiku fallback when `$.model.fork` would pay a cold cache write. */
export const buildJudgeDigest = (messages: readonly Pick<SessionMessage, 'role' | 'text' | 'toolUses'>[]): string => {
  const tail = messages.slice(-10)
  const lines = tail.map((msg, idx) => {
    const text = (msg.text ?? '').trim().slice(0, 450)
    const tools = (msg.toolUses ?? [])
      .slice(-6)
      .map(u => `${u.tool}${u.isError ? '(ERR)' : ''}`)
      .join(', ')
    return `[${idx + 1} ${msg.role}]${tools ? ` tools=[${tools}]` : ''} ${text}`
  })
  return `${forkJudgePrompt()}\n\nRecent conversation excerpt (newest last):\n${lines.join('\n')}`
}

const extractJsonObject = (text: string): Record<string, unknown> | null => {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed)
  const candidate = (fenced?.[1] ?? trimmed).trim()
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const validRelevances = new Set<TopicRelevance>(['unrelated', 'summary_only', 'recent_verbatim', 'full_verbatim'])
const validJudgeStates = new Set<ForkJudgeState>(['task_done', 'milestone_saved', 'mid_debugging', 'active_work', 'waiting_external'])

export const parseTopicShiftVerdict = (text: string, now: number): TopicShiftVerdict | null => {
  const obj = extractJsonObject(text)
  if (!obj || typeof obj.relevance !== 'string' || !validRelevances.has(obj.relevance as TopicRelevance)) return null
  return {
    relevance: obj.relevance as TopicRelevance,
    isNewTask: obj.isNewTask === true,
    reason: typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 160) : '',
    at: now,
  }
}

export const parseForkJudgeVerdict = (text: string): ForkJudgeVerdict | null => {
  const obj = extractJsonObject(text)
  if (!obj || typeof obj.state !== 'string' || !validJudgeStates.has(obj.state as ForkJudgeState)) return null
  const rawKeep = typeof obj.keepFromLastUserTurns === 'number' && Number.isFinite(obj.keepFromLastUserTurns) ? Math.round(obj.keepFromLastUserTurns) : 0
  return {
    state: obj.state as ForkJudgeState,
    keepFromLastUserTurns: Math.max(0, Math.min(5, rawKeep)),
    focus: typeof obj.focus === 'string' ? obj.focus.trim().slice(0, 1200) : '',
    userSteps: typeof obj.userSteps === 'string' ? obj.userSteps.trim().slice(0, 600) : '',
  }
}

/**
 * Whether to run the fast Haiku turn-end classifier (`$.model.complete` over a ~2.5k-token digest).
 * Strictly gated to sessions at/above `floorTokens`, skipping turns that already have an explicit
 * mark or deterministic commit, and skipping trivial follow-ups (<12k growth within 90s of last check).
 */
export const shouldRunTurnJudge = (
  currentMark: Mark | null,
  state: DynamicState,
  tokens: number | undefined,
  thresholds: EffectiveThresholds,
  cache: CacheStatus,
  now: number,
): boolean => {
  if (tokens === undefined) return false
  // Explicit mark or deterministic commit already tells us the state: no judge needed.
  if (currentMark !== null || state.commitInTurn) return false
  // Unresolved failure already known deterministically unless approaching partial-trim range.
  if (state.recentFailure && tokens < thresholds.partialTriggerTokens) return false
  // Never run on short sessions below floor.
  if (tokens < thresholds.floorTokens) return false
  // Cooldown: skip re-judging tiny back-and-forth follow-ups (<12k growth within 90s).
  if (state.lastJudgeAt > 0 && tokens - state.lastJudgeTokens < 12_000 && now - state.lastJudgeAt < 90_000) return false
  return true
}

/**
 * Updates `DynamicState` with a turn-end judge verdict: records a clean `lastSplit` whenever the
 * judge detects `task_done` or `milestone_saved` (even if context is still below the warm boundary
 * threshold, so a later task can surgically partial-compact the finished task without blind fallback).
 */
/** Normalized short fingerprint of a message for split-anchor verification across rewrites. */
export const messageAnchor = (msg: Pick<SessionMessage, 'role' | 'text'> | undefined): string | undefined => {
  if (!msg) return undefined
  const norm = `${msg.role}:${(msg.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)}`
  return norm.length > msg.role.length + 1 ? norm : undefined
}

export const applyJudgeToState = (
  state: DynamicState,
  judge: ForkJudgeVerdict | null,
  messageCount: number,
  tokens: number,
  baseTokens: number,
  now: number,
  anchorText?: string,
): DynamicState => {
  if (!judge) return state
  const updated: DynamicState = { ...state, lastJudgeAt: now, lastJudgeTokens: tokens }
  if (judge.state === 'mid_debugging') {
    return { ...updated, phase: 'debugging' }
  }
  if (judge.state === 'waiting_external') {
    return { ...updated, phase: 'waiting' }
  }
  if (judge.state === 'task_done' || judge.state === 'milestone_saved') {
    // While a deterministic shell failure remains unresolved, never advance `lastSplit` past the failure
    // or downgrade `phase` from `debugging` to `boundary`.
    if (state.recentFailure) {
      return { ...updated, phase: 'debugging' }
    }
    return {
      ...updated,
      phase: 'boundary',
      lastSplit: {
        messageIndex: Math.max(2, messageCount),
        tokensAtSplit: Math.max(0, tokens - baseTokens),
        kind: 'judge',
        summary: judge.focus.slice(0, maxSummaryChars),
        at: now,
        ...(anchorText ? { anchorText } : {}),
      },
    }
  }
  return updated
}

/**
 * Whether to run a fast timeout-bounded Haiku handoff call (`runForkHandoff`) right before
 * a pointer-mode boundary compaction: needed when `pointerMode` and `sidecarJudge` are on and
 * either `userSteps` have not been verified by the model/judge or the focus is under 200 chars.
 */
export const shouldSynthesizeForkFocus = (
  isPointerMode: boolean,
  effectiveMark: Mark | null,
  _cache: CacheStatus,
  sidecarJudge: boolean,
  hasVerifiedUserSteps = true,
): boolean =>
  isPointerMode &&
  sidecarJudge &&
  effectiveMark?.state === 'boundary' &&
  (!hasVerifiedUserSteps || effectiveMark.focus.trim().length < 200)

/**
 * Whether an idle session whose prompt cache is about to expire (`expiresAt - now <= expiringSoonMs`)
 * should pre-compact while the user is away. Compacts before the cache goes cold so:
 * - if a summary is needed, it still reads the warm cache at 0.1x instead of paying a cold write;
 * - when the user returns after expiry, they pay a cold write on ~35k instead of 150k+.
 * Never runs on delegated-agent threads, under a `busy` mark, or during an unresolved failure.
 */
export const shouldIdlePreCompact = (input: {
  currentMark: Mark | null
  state: DynamicState
  tokens: number | undefined
  thresholds: EffectiveThresholds
  isFromAgent: boolean
  partialCompact: boolean
}): { compact: boolean; partial: boolean; reason: string; splitMessageIndex?: number; keepLastUserTurns?: number } => {
  const { currentMark, state, tokens, thresholds, isFromAgent, partialCompact } = input
  if (isFromAgent || tokens === undefined || tokens < thresholds.coldBoundaryTokens) {
    return { compact: false, partial: false, reason: 'idle-below-threshold' }
  }
  const isProtected =
    currentMark?.state === 'busy' || state.recentFailure || state.phase === 'debugging' || state.phase === 'waiting'
  if (isProtected) {
    // Only trim dead pre-split tokens if we have a safe earlier split; never wipe active work.
    if (
      partialCompact &&
      state.lastSplit &&
      state.lastSplit.messageIndex >= 2 &&
      state.lastSplit.tokensAtSplit >= thresholds.minDeadTokens
    ) {
      return {
        compact: true,
        partial: true,
        reason: `idle-cache-expiry-partial(${state.lastSplit.kind})`,
        splitMessageIndex: state.lastSplit.messageIndex,
      }
    }
    return { compact: false, partial: false, reason: 'idle-protected' }
  }
  if (state.commitInTurn || currentMark?.state === 'boundary' || state.phase === 'boundary') {
    return { compact: true, partial: false, reason: 'idle-cache-expiry-boundary' }
  }
  if (
    partialCompact &&
    state.lastSplit &&
    state.lastSplit.messageIndex >= 2 &&
    state.lastSplit.tokensAtSplit >= thresholds.minDeadTokens
  ) {
    return {
      compact: true,
      partial: true,
      reason: `idle-cache-expiry-partial(${state.lastSplit.kind})`,
      splitMessageIndex: state.lastSplit.messageIndex,
    }
  }
  // Even without an explicit split, if context is past partialTriggerTokens and idle until expiry,
  // partial-compacting older turns while keeping the last user turn verbatim saves the cold cache write.
  if (partialCompact && tokens >= thresholds.partialTriggerTokens) {
    return {
      compact: true,
      partial: true,
      reason: 'idle-cache-expiry-keep-latest',
      keepLastUserTurns: 1,
    }
  }
  return { compact: false, partial: false, reason: 'idle-no-boundary' }
}

// --- Core dynamic compaction decision ---

export type DynamicDecision = {
  action: 'none' | 'compact_full' | 'compact_partial'
  reason: string
  /** Effective mark to pass into compaction (manual mark, or synthesized from commit/judge/topicShift). */
  effectiveMark: Mark | null
  /** Next persisted mark after the turn ends. */
  nextMark: Mark | null
  resume: boolean
  /** For `compact_partial`: message index or trailing user turns to preserve verbatim via `handle`. */
  splitMessageIndex?: number
  keepLastUserTurns?: number
  anchorText?: string
  /** When true (protected busy/debugging/waiting trim), skip instead of falling through to full compaction if no safe split exists. */
  skipOnMissingSplit?: boolean
  /** True only when the model or sidecar judge inspected open user steps; otherwise pointer mode summarizes and appends the handoff. */
  hasVerifiedUserSteps?: boolean
}

/**
 * Decides what to do at the end of a main turn in `dynamicMode`.
 *
 * Priority order:
 * 1. Aborted turn: never compacts; drops boundary mark, keeps busy mark.
 * 2. Manual `busy` mark: never full-wipes; MAY run surgical partial compaction ONLY if
 *    `partialCompact` is on and a safe earlier split has >= `minDeadTokens` behind it.
 * 3. Active unresolved failure (`recentFailure` or judge `mid_debugging`): protects the failing
 *    step from full wipe! If a safe earlier split exists before the failure with >= `minDeadTokens`
 *    behind it and `tokens >= partialTriggerTokens`, trims the dead prefix via partial compaction.
 * 4. Clean boundary (manual `boundary`, deterministic `commitInTurn`, judge `task_done`/`milestone_saved`,
 *    or `pendingTopicShift` with `unrelated`/`summary_only`):
 *    - Compacts from `coldBoundaryTokens` when cache is cold/expiring, or `warmBoundaryTokens` when warm.
 *    - If a `pendingTopicShift` marked a split before the newest turn, uses `compact_partial` to
 *      drop the finished old topic while keeping the new topic's turn verbatim via `handle`!
 * 5. Active work with an earlier safe split (`lastSplit`) and large dead prefix (`tokens >= partialTriggerTokens`
 *    and `deadTokens >= minDeadTokens`): runs `compact_partial` to shed dead Task A tokens without
 *    interrupting active Task B.
 * 6. Dynamic soft limit (`tokens >= thresholds.softTokens`): compacts (partial if a safe split exists,
 *    else full) unless protected by `busy` or active `recentFailure`.
 */
export const dynamicTurnDecision = (input: {
  currentMark: Mark | null
  state: DynamicState
  tokens: number | undefined
  isAborted: boolean
  thresholds: EffectiveThresholds
  cache: CacheStatus
  judge: ForkJudgeVerdict | null
  partialCompact: boolean
}): DynamicDecision => {
  const { currentMark, state, tokens, isAborted, thresholds, cache, judge, partialCompact } = input
  const nextMark = currentMark?.state === 'boundary' ? null : currentMark

  if (isAborted || tokens === undefined) {
    return { action: 'none', reason: isAborted ? 'aborted' : 'unknown-tokens', effectiveMark: currentMark, nextMark, resume: false }
  }

  const deadBeforeSplit = state.lastSplit ? state.lastSplit.tokensAtSplit : 0
  const hasRichSplit =
    partialCompact &&
    state.lastSplit !== null &&
    state.lastSplit.messageIndex >= 2 &&
    deadBeforeSplit >= thresholds.minDeadTokens

  const boundaryCutoff = cache.isExpiringSoon ? thresholds.coldBoundaryTokens : thresholds.warmBoundaryTokens

  // 1. Explicit `busy` mark: never full-wipe while active; automatically superseded only if a
  //    NEWER confirmed topic shift started a new task or a NEWER commit succeeded with no subsequent failure
  //    (prevents stale forgotten `busy` marks from driving the session into autoCompactWindow, while an
  //    earlier commit/topic shift can never cancel a `busy` mark set after it).
  const busySetAt = state.busySetAt ?? 0
  const commitSupersedes = state.commitInTurn && (busySetAt === 0 || (state.lastSplit !== null && state.lastSplit.at > busySetAt))
  const shiftSupersedes =
    state.pendingTopicShift !== null &&
    (state.pendingTopicShift.relevance === 'unrelated' || state.pendingTopicShift.relevance === 'summary_only') &&
    state.pendingTopicShift.at > busySetAt
  const isStaleBusy =
    currentMark?.state === 'busy' &&
    !state.recentFailure &&
    state.phase !== 'debugging' &&
    (commitSupersedes || shiftSupersedes)
  if (currentMark?.state === 'busy' && !isStaleBusy) {
    if (hasRichSplit && tokens >= thresholds.partialTriggerTokens) {
      return {
        action: 'compact_partial',
        reason: `busy-partial-trim(${state.lastSplit!.kind}, dead~${thousands(deadBeforeSplit)})`,
        effectiveMark: {
          state: 'boundary',
          focus: state.lastSplit!.summary || currentMark.focus,
          ...(judge?.userSteps ? { userSteps: judge.userSteps } : {}),
          resume: false,
        },
        nextMark: currentMark, // keep busy mark!
        resume: false,
        splitMessageIndex: state.lastSplit!.messageIndex,
        keepLastUserTurns: 1,
        anchorText: state.lastSplit!.anchorText,
        skipOnMissingSplit: true,
        hasVerifiedUserSteps: false,
      }
    }
    return { action: 'none', reason: 'busy-protected', effectiveMark: currentMark, nextMark: currentMark, resume: false }
  }

  // 2. Active debugging / unresolved shell failure: ALWAYS checked before boundary compaction so
  //    an active debugging stretch is never wiped full-context! Only a protected partial trim of an
  //    earlier split (with `skipOnMissingSplit: true`) may run.
  const isDebugging = state.recentFailure || state.phase === 'debugging' || judge?.state === 'mid_debugging'
  if (isDebugging) {
    if (hasRichSplit && tokens >= thresholds.partialTriggerTokens) {
      return {
        action: 'compact_partial',
        reason: `debugging-partial-trim(${state.lastSplit!.kind}, dead~${thousands(deadBeforeSplit)})`,
        effectiveMark: {
          state: 'boundary',
          focus: judge?.focus || state.lastSplit!.summary || '',
          ...(judge?.userSteps ? { userSteps: judge.userSteps } : {}),
          resume: false,
        },
        nextMark: null,
        resume: false,
        splitMessageIndex: state.lastSplit!.messageIndex,
        keepLastUserTurns: 1,
        anchorText: state.lastSplit!.anchorText,
        skipOnMissingSplit: true,
        hasVerifiedUserSteps: false,
      }
    }
    return { action: 'none', reason: 'debugging-protected', effectiveMark: null, nextMark: null, resume: false }
  }

  // 3. Explicit `boundary` mark (respects lower cache-aware threshold!)
  if (currentMark?.state === 'boundary') {
    if (tokens >= boundaryCutoff) {
      // Only allow pointer-only replacement when the model explicitly stated `userSteps` (either open steps or "none").
      const explicitUserSteps = typeof currentMark.userSteps === 'string' && currentMark.userSteps.trim().length > 0
      return {
        action: 'compact_full',
        reason: cache.isExpiringSoon ? 'manual-boundary-cold-cache' : 'manual-boundary',
        effectiveMark: currentMark,
        nextMark: null,
        resume: currentMark.resume === true,
        hasVerifiedUserSteps: explicitUserSteps,
      }
    }
    return { action: 'none', reason: 'boundary-below-threshold', effectiveMark: currentMark, nextMark: null, resume: false }
  }

  // 4. Waiting on external event (CI / user verification): don't disrupt unless huge dead prefix behind split
  if (judge?.state === 'waiting_external') {
    if (hasRichSplit && tokens >= thresholds.partialTriggerTokens) {
      return {
        action: 'compact_partial',
        reason: `waiting-partial-trim(${state.lastSplit!.kind})`,
        effectiveMark: { state: 'boundary', focus: judge.focus, ...(judge.userSteps ? { userSteps: judge.userSteps } : {}), resume: false },
        nextMark: null,
        resume: false,
        splitMessageIndex: state.lastSplit!.messageIndex,
        keepLastUserTurns: 1,
        anchorText: state.lastSplit!.anchorText,
        skipOnMissingSplit: true,
        hasVerifiedUserSteps: false,
      }
    }
    return { action: 'none', reason: 'waiting-external', effectiveMark: null, nextMark: null, resume: false }
  }

  // 5. Topic shift detected at the start of this turn: drop the finished old task and keep this turn verbatim!
  //    Confirmed `unrelated` topic shifts can drop dead earlier context from `floorTokens` (no re-reading
  //    penalty for an unrelated task), whereas `summary_only` phases wait for `boundaryCutoff`.
  const topicShift = state.pendingTopicShift
  const topicShiftCutoff = topicShift?.relevance === 'unrelated' ? thresholds.floorTokens : boundaryCutoff
  if (topicShift && (topicShift.relevance === 'unrelated' || topicShift.relevance === 'summary_only') && tokens >= topicShiftCutoff) {
    if (hasRichSplit && state.lastSplit?.kind === 'topic_shift') {
      return {
        action: 'compact_partial',
        reason: `topic-shift-partial(${topicShift.relevance})`,
        effectiveMark: { state: 'boundary', focus: judge?.focus || state.lastSplit.summary || topicShift.reason, ...(judge?.userSteps ? { userSteps: judge.userSteps } : {}), resume: false },
        nextMark: null,
        resume: false,
        splitMessageIndex: state.lastSplit.messageIndex,
        keepLastUserTurns: 1,
        anchorText: state.lastSplit.anchorText,
        hasVerifiedUserSteps: false,
      }
    }
    // Even without an exact recorded index, keep the newest 1 user turn verbatim when partialCompact is on
    if (partialCompact) {
      return {
        action: 'compact_partial',
        reason: `topic-shift-keep-latest(${topicShift.relevance})`,
        effectiveMark: { state: 'boundary', focus: judge?.focus || topicShift.reason, ...(judge?.userSteps ? { userSteps: judge.userSteps } : {}), resume: false },
        nextMark: null,
        resume: false,
        keepLastUserTurns: 1,
        hasVerifiedUserSteps: false,
      }
    }
    return {
      action: 'compact_full',
      reason: `topic-shift-full(${topicShift.relevance})`,
      effectiveMark: { state: 'boundary', focus: judge?.focus || topicShift.reason, ...(judge?.userSteps ? { userSteps: judge.userSteps } : {}), resume: false },
      nextMark: null,
      resume: false,
      hasVerifiedUserSteps: false,
    }
  }

  // 6. Deterministic commit boundary in this turn (even with zero manual `mark`!)
  if (state.commitInTurn && tokens >= boundaryCutoff) {
    return {
      action: 'compact_full',
      reason: cache.isExpiringSoon ? 'auto-commit-boundary-cold-cache' : 'auto-commit-boundary',
      effectiveMark: {
        state: 'boundary',
        focus: judge?.focus || state.lastSplit?.summary || 'Work committed; continue from the latest commit and user request.',
        ...(judge?.userSteps ? { userSteps: judge.userSteps } : {}),
        resume: false,
      },
      nextMark: null,
      resume: false,
      hasVerifiedUserSteps: false,
    }
  }

  // 7. Sidecar judge detected a non-commit task boundary or milestone
  if (judge && (judge.state === 'task_done' || judge.state === 'milestone_saved') && tokens >= boundaryCutoff) {
    const synthesized: Mark = {
      state: 'boundary',
      focus: judge.focus,
      ...(judge.userSteps ? { userSteps: judge.userSteps } : {}),
      resume: false,
    }
    if (partialCompact && judge.keepFromLastUserTurns > 0) {
      return {
        action: 'compact_partial',
        reason: `judge-${judge.state}-partial(keep=${judge.keepFromLastUserTurns})`,
        effectiveMark: synthesized,
        nextMark: null,
        resume: false,
        keepLastUserTurns: judge.keepFromLastUserTurns,
        hasVerifiedUserSteps: false,
      }
    }
    return {
      action: 'compact_full',
      reason: cache.isExpiringSoon ? `judge-${judge.state}-cold-cache` : `judge-${judge.state}`,
      effectiveMark: synthesized,
      nextMark: null,
      resume: false,
      hasVerifiedUserSteps: false,
    }
  }

  // 8. Mid-work surgical partial compaction when an earlier clean split left large dead weight,
  //    or when stale tool outputs dominate (>55% toolResultTokens) at/above partialTriggerTokens.
  if (hasRichSplit && tokens >= thresholds.partialTriggerTokens) {
    return {
      action: 'compact_partial',
      reason: `dead-weight-partial(${state.lastSplit!.kind}, dead~${thousands(deadBeforeSplit)})`,
      effectiveMark: { state: 'boundary', focus: judge?.focus || state.lastSplit!.summary || '', ...(judge?.userSteps ? { userSteps: judge.userSteps } : {}), resume: false },
      nextMark: null,
      resume: false,
      splitMessageIndex: state.lastSplit!.messageIndex,
      keepLastUserTurns: 1,
      anchorText: state.lastSplit!.anchorText,
      hasVerifiedUserSteps: false,
    }
  }
  if (partialCompact && thresholds.isToolBloat && tokens >= thresholds.partialTriggerTokens && state.turnsSinceCompact >= 2) {
    return {
      action: 'compact_partial',
      reason: 'tool-bloat-keep-latest',
      effectiveMark: { state: 'boundary', focus: judge?.focus || 'Trimmed stale tool outputs from earlier turns; newest turn kept verbatim.', ...(judge?.userSteps ? { userSteps: judge.userSteps } : {}), resume: false },
      nextMark: null,
      resume: false,
      keepLastUserTurns: 1,
      hasVerifiedUserSteps: false,
    }
  }

  // 9. Dynamic soft limit fallback
  if (tokens >= thresholds.softTokens) {
    const softMark: Mark | null =
      judge?.focus || judge?.userSteps
        ? { state: 'boundary', focus: judge.focus, ...(judge.userSteps ? { userSteps: judge.userSteps } : {}), resume: false }
        : null
    if (partialCompact) {
      return {
        action: 'compact_partial',
        reason: 'dynamic-soft-keep-latest',
        effectiveMark: softMark,
        nextMark: null,
        resume: false,
        keepLastUserTurns: 1,
        hasVerifiedUserSteps: false,
      }
    }
    return {
      action: 'compact_full',
      reason: 'dynamic-soft-full',
      effectiveMark: softMark,
      nextMark: null,
      resume: false,
      hasVerifiedUserSteps: false,
    }
  }

  return { action: 'none', reason: 'below-thresholds', effectiveMark: null, nextMark: null, resume: false }
}

// --- Surgical partial compaction message splitter ---

/** Whether a message starts a clean user turn (not a tool_result-only row). */
const isUserTurnStart = (msg: Pick<SessionMessage, 'role' | 'text' | 'toolResults'>): boolean =>
  msg.role === 'user' && (msg.text ?? '').trim() !== '' && !(msg.toolResults && msg.toolResults.length > 0)

/** True when any tool_use in `oldSlice` has a matching tool_result in `keptSlice`. */
const hasCrossedToolIds = (oldSlice: readonly SessionMessage[], keptSlice: readonly SessionMessage[]): boolean => {
  const oldUseIds = new Set<string>()
  for (const m of oldSlice) {
    for (const u of m.toolUses ?? []) {
      const id = (u as { tool_use_id?: unknown }).tool_use_id
      if (typeof id === 'string' && id !== '') oldUseIds.add(id)
    }
  }
  if (oldUseIds.size === 0) return false
  for (const m of keptSlice) {
    for (const r of m.toolResults ?? []) {
      if (typeof r.tool_use_id === 'string' && oldUseIds.has(r.tool_use_id)) return true
    }
  }
  return false
}

/**
 * Finds a safe split index in `e.messages` so:
 * - If `anchorText` is provided, verifies the split anchor still exists in `messages` (resolving any shift
 *   or returning null if an external rewrite removed the anchored section);
 * - `messages.slice(0, index)` (compacted prefix) has >= 2 messages and meaningful weight (>=30% chars);
 * - `messages.slice(index)` (kept verbatim tail) starts on a clean user turn, ZERO `tool_use_id`s cross
 *   the cut, and EVERY kept message carries an engine `handle`.
 * Returns null if no safe partial split exists.
 */
export const safeSplitIndex = (
  messages: readonly SessionMessage[],
  target: { splitMessageIndex?: number; keepLastUserTurns?: number; anchorText?: string; skipOnMissingSplit?: boolean },
): number | null => {
  if (messages.length < 4) return null
  const userTurnIndices: number[] = []
  for (let i = 0; i < messages.length; i++) {
    if (isUserTurnStart(messages[i]!)) userTurnIndices.push(i)
  }
  if (userTurnIndices.length < 2) return null

  let resolvedSplit = target.splitMessageIndex
  if (target.anchorText && resolvedSplit !== undefined) {
    const prevAnchor = messageAnchor(messages[resolvedSplit - 1])
    if (prevAnchor !== target.anchorText) {
      // Search for the anchor in case messages shifted; if missing, transcript was rewritten.
      const found = messages.findIndex(m => messageAnchor(m) === target.anchorText)
      if (found === -1) return null
      resolvedSplit = found + 1
    }
  }

  const weight = (slice: readonly SessionMessage[]) =>
    slice.reduce((sum, m) => sum + (m.text?.length ?? 0) + (m.toolUses?.reduce((t, u) => t + (u.text?.length ?? 0) + 100, 0) ?? 0), 0)

  const isAcceptableCandidate = (candidate: number): boolean => {
    if (candidate < 2 || candidate >= messages.length) return false
    const oldSlice = messages.slice(0, candidate)
    const kept = messages.slice(candidate)
    if (!kept.every(m => typeof m.handle === 'string' && m.handle.length > 0)) return false
    if (hasCrossedToolIds(oldSlice, kept)) return false
    const oldWeight = weight(oldSlice)
    const totalWeight = oldWeight + weight(kept)
    if (totalWeight > 0 && oldWeight / totalWeight < 0.3 && candidate < 6) return false
    return true
  }

  // Protected trim (`busy`, `debugging`, `waiting`, `idle-protected`): require a verifiable anchor
  // AND NEVER advance past the verified end of the finished prefix (`resolvedSplit`), or active
  // debugging work could be summarized away.
  if (target.skipOnMissingSplit) {
    if (!target.anchorText || resolvedSplit === undefined || resolvedSplit < 2 || resolvedSplit >= messages.length) return null
    for (let i = userTurnIndices.length - 1; i >= 0; i--) {
      const candidate = userTurnIndices[i]!
      if (candidate > resolvedSplit) continue
      if (isAcceptableCandidate(candidate)) return candidate
    }
    return null
  }

  let startPos = -1
  if (resolvedSplit !== undefined && resolvedSplit >= 2 && resolvedSplit < messages.length) {
    startPos = userTurnIndices.findIndex(idx => idx >= resolvedSplit!)
    if (startPos === -1) {
      // Nearest clean user turn at or before resolvedSplit (never index 0).
      for (let i = userTurnIndices.length - 1; i >= 0; i--) {
        if (userTurnIndices[i]! >= 2 && userTurnIndices[i]! <= resolvedSplit!) {
          startPos = i
          break
        }
      }
    }
  }
  if (startPos === -1 && target.keepLastUserTurns !== undefined && target.keepLastUserTurns > 0) {
    const keep = Math.min(target.keepLastUserTurns, userTurnIndices.length - 1)
    startPos = userTurnIndices.length - keep
  }
  if (startPos === -1) return null

  // For non-protected cuts, scan forward so a cut crossed by a tool_use/tool_result pair advances to the next clean turn.
  for (let pos = startPos; pos < userTurnIndices.length; pos++) {
    const candidate = userTurnIndices[pos]!
    if (isAcceptableCandidate(candidate)) return candidate
  }

  return null
}

/** Label line for a partial compaction message (pointer or summary). */
export const partialLabel = (tokens: number, droppedCount: number, keptCount: number, reason: string, isPointer: boolean) =>
  `Compacted earlier work (${droppedCount} messages; kept ${keptCount} recent messages verbatim) by the compact-timing plugin at ${thousands(tokens)} tokens (${reason})${isPointer ? ', in pointer mode' : ''}.`

// --- State sanitization for transcript-bound restore (`lasts: "transcript"`) ---

export const restoredDynamicState = (value: unknown): DynamicState => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyDynamicState
  const raw = value as Record<string, unknown>
  const phase: WorkPhase =
    raw.phase === 'idle' || raw.phase === 'working' || raw.phase === 'debugging' || raw.phase === 'waiting' || raw.phase === 'boundary'
      ? raw.phase
      : 'idle'
  const safeNum = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0)
  const rawSplit = raw.lastSplit && typeof raw.lastSplit === 'object' && !Array.isArray(raw.lastSplit) ? (raw.lastSplit as Record<string, unknown>) : null
  const splitKind = rawSplit?.kind
  const lastSplit: SplitPoint | null =
    rawSplit && (splitKind === 'commit' || splitKind === 'topic_shift' || splitKind === 'judge' || splitKind === 'mark')
      ? {
          messageIndex: safeNum(rawSplit.messageIndex),
          tokensAtSplit: safeNum(rawSplit.tokensAtSplit),
          kind: splitKind,
          summary: typeof rawSplit.summary === 'string' ? rawSplit.summary.slice(0, maxSummaryChars) : '',
          at: safeNum(rawSplit.at),
          ...(typeof rawSplit.anchorText === 'string' && rawSplit.anchorText.length > 0 ? { anchorText: rawSplit.anchorText.slice(0, 100) } : {}),
        }
      : null
  const stretchKeywords = Array.isArray(raw.stretchKeywords)
    ? raw.stretchKeywords.filter((k): k is string => typeof k === 'string' && k.length > 0 && k.length <= 40).slice(-maxKeywords)
    : []
  const restored: DynamicState = {
    phase,
    recentFailure: raw.recentFailure === true,
    lastSplit,
    stretchKeywords,
    // Pending topic shift and per-turn commit flag belong only to the turn in progress.
    pendingTopicShift: null,
    lastActivityAt: safeNum(raw.lastActivityAt),
    lastJudgeAt: safeNum(raw.lastJudgeAt),
    lastJudgeTokens: safeNum(raw.lastJudgeTokens),
    turnsSinceCompact: safeNum(raw.turnsSinceCompact),
    commitInTurn: false,
    ...(safeNum(raw.busySetAt) > 0 ? { busySetAt: safeNum(raw.busySetAt) } : {}),
  }
  return JSON.stringify(restored).length <= maxKeptChars ? restored : emptyDynamicState
}

/** Convenience helper to build `effectiveThresholds` directly from `$.session.usage({ breakdown: 'summary' })`. */
export const thresholdsFromUsage = (limits: Limits, usage: SessionUsage | undefined): EffectiveThresholds =>
  effectiveThresholds(limits, {
    window: usage?.context.window,
    autoCompactThreshold: usage?.context.breakdown?.autoCompactThreshold,
    breakdown: usage?.context.breakdown,
  })

// --- Shared runtime orchestrators (used by both compact-timing and compact-timing-code-mode) ---

/** Ephemeral specification for one pending partial compaction; cleared after `/compact` finishes. */
export type PendingPartial = {
  splitMessageIndex?: number
  keepLastUserTurns?: number
  anchorText?: string
  reason: string
  tokens: number
  /** Protected partial (busy/debugging/waiting): skip instead of full-wiping if no safe split exists. */
  skipOnMissingSplit?: boolean
  /** True when open user steps were not verified by the model or sidecar judge: summarize + handoff instead of pointer-only. */
  forceSummary?: boolean
} | null

export type DynamicCells = {
  dyn: Cell<DynamicState>
  partial: Cell<PendingPartial>
}

const idleTimers = new Map<string, Timer>()
const idleTimerGen = new Map<string, number>()
const inFlightPartialSpecs = new Map<string, PendingPartial>()
const consumedCommitKeys = new Map<string, Set<string>>()
const compactingSessions = new Set<string>()
const delegatedThreadPrefix = 'thread:delegated-task:'
let nextTimerGen = 0
let lastEventOrder = 0

function nextEventOrder(floor = 0): number {
  lastEventOrder = Math.max(Date.now(), lastEventOrder + 1, floor)
  return lastEventOrder
}

/** Captures a synchronous causal sequence number at the hook boundary BEFORE any `await`. */
export const captureDynamicEventOrder = (): number => nextEventOrder()

/** Dynamic reflog query that includes full commit hashes (`%H`) so same-second same-subject commits stay distinct. */
export const dynamicReflogArguments = ['reflog', '-n', '20', '--no-show-signature', '--date=unix', '--format=%H%x09%gd%x09%gs']

/** Strips the leading `%H\t` hash column (SHA-1 40-char or SHA-256 64-char) from `dynamicReflogArguments` output. */
export const stripDynamicReflogHashes = (stdout: string): string =>
  stdout
    .split('\n')
    .map(line => line.replace(/^[0-9a-f]{7,64}\t/i, ''))
    .join('\n')

/** Extracts the commit hash from git's `[branch <hash>] ...` confirmation line (SHA-1 or SHA-256), if present. */
export const extractCommittedHash = (text: string | undefined): string | null => {
  if (!text) return null
  const m = /^\[[^\]\n]+ ([0-9a-f]{7,64})\] /m.exec(text)
  return m?.[1] ? m[1].toLowerCase() : null
}

/** Unfolds Bash backslash-newline continuations (`\\\n`) outside single quotes (deleting them, as Bash does). */
function unfoldLineContinuations(command: string): string {
  let out = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      out += ch
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') {
      if (command[i + 1] === '\n') {
        i += 1
        continue
      }
      if (command[i + 1] === '\r' && command[i + 2] === '\n') {
        i += 2
        continue
      }
      if (i + 1 < command.length) {
        out += ch + command[++i]!
        continue
      }
    }
    if (ch === '"' && quote === '"') {
      quote = null
    } else if (quote === null && (ch === "'" || ch === '"')) {
      quote = ch
    }
    out += ch
  }
  return out
}

/** Replaces single- and double-quoted shell literals with empty placeholders. */
const stripQuotedShellLiterals = (command: string): string =>
  command.replace(/"(?:[^"\\]|\\[\s\S])*"|'[^']*'/g, '""')

/** Splits a shell command into top-level segments respecting quotes and line continuations. */
function splitShellSegments(command: string): string[] | null {
  const unfolded = unfoldLineContinuations(command)
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < unfolded.length; i++) {
    const ch = unfolded[i]!
    if (quote === "'") {
      current += ch
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      current += ch
      if (ch === '\\' && i + 1 < unfolded.length) {
        current += unfolded[++i]!
      } else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (ch === '\\' && i + 1 < unfolded.length) {
      current += ch + unfolded[++i]!
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '\r' || ch === '\n' || ch === ';') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }
    if (ch === '&' && unfolded[i + 1] === '&') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      i++
      continue
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      if (unfolded[i + 1] === '|') i++
      continue
    }
    current += ch
  }
  if (quote !== null) return null // unclosed quote
  if (current.trim()) segments.push(current.trim())
  return segments
}

/** Tokenizes a single shell segment into unquoted argv words (null on unclosed quote). */
function tokenizeShellSegment(segment: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < segment.length) {
        current += segment[++i]!
      } else if (ch === '"') {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      inToken = true
      current += segment[++i]!
      continue
    }
    if (ch === "'" || ch === '"') {
      inToken = true
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    inToken = true
    current += ch
  }
  if (quote !== null) return null
  if (inToken) tokens.push(current)
  return tokens
}

const gitGlobalFlagsWithValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'])
const gitCommitFlagsWithValue = new Set([
  '-m', '--message', '-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message',
  '-t', '--template', '--fixup', '--squash', '--author', '--date', '--cleanup', '--trailer', '--pathspec-from-file',
])

const gitCommitShortValueLetters = new Set(['m', 'F', 'C', 'c', 't'])

/** True when a short option token (e.g. `-m`, `-qm`, `-am`) consumes the next argv token as its argument. */
function shortClusterTakesNextArg(tok: string): boolean {
  if (!/^-[a-zA-Z]+$/.test(tok)) return false
  for (let idx = 1; idx < tok.length; idx++) {
    if (gitCommitShortValueLetters.has(tok[idx]!)) {
      // Only consumes the NEXT token when this value-taking flag is the last char in the cluster
      // (otherwise the remaining chars of `tok` ARE its value, e.g. `-mq` has message `q`).
      return idx === tok.length - 1
    }
  }
  return false
}

/** Classifies one shell segment as `'dry-run'`, `'commit'`, or `'other'` using real quote-aware token parsing. */
function classifyGitCommitSegment(segment: string): 'dry-run' | 'commit' | 'other' {
  const tokens = tokenizeShellSegment(segment)
  if (!tokens || tokens.length < 2) return 'other'
  let i = 0
  // Skip leading env assignments (e.g. `GIT_AUTHOR_NAME=x git commit ...`).
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++
  if (tokens[i]?.toLowerCase() !== 'git') return 'other'
  i++
  while (i < tokens.length) {
    const tok = tokens[i]!
    if (tok === '--') return 'other'
    if (gitGlobalFlagsWithValue.has(tok)) {
      i += 2
      continue
    }
    if (tok.startsWith('-')) {
      i++
      continue
    }
    break
  }
  if (tokens[i] !== 'commit') return 'other'
  i++
  let sawDryRun = false
  while (i < tokens.length) {
    const tok = tokens[i]!
    if (tok === '--') break
    // Git accepts unambiguous long-option prefixes (`--dry`, `--dry-r`, `--dry-run`) and `--no-dry-run` negation (last wins).
    if (tok.startsWith('--dry') && '--dry-run'.startsWith(tok)) {
      sawDryRun = true
      i++
      continue
    }
    if (tok.startsWith('--no-dry') && '--no-dry-run'.startsWith(tok)) {
      sawDryRun = false
      i++
      continue
    }
    if (gitCommitFlagsWithValue.has(tok) || shortClusterTakesNextArg(tok)) {
      i += 2
      continue
    }
    i++
  }
  return sawDryRun ? 'dry-run' : 'commit'
}

/**
 * True only when a shell command's `git commit` invocations are ALL dry-runs (`--dry-run`, including
 * quoted `'--dry-run'` and flags after `\\\n` continuations), never matching `--dry-run` inside a
 * `-m` commit message and never discarding a compound command like `git commit --dry-run && git commit -m real`.
 */
export const isDryRunCommit = (command: string): boolean => {
  const segments = splitShellSegments(command)
  if (!segments) return false
  let commitCount = 0
  let dryRunCount = 0
  for (const seg of segments) {
    const kind = classifyGitCommitSegment(seg)
    if (kind === 'dry-run') {
      commitCount++
      dryRunCount++
    } else if (kind === 'commit') {
      commitCount++
    }
  }
  return commitCount > 0 && commitCount === dryRunCount
}

function isCommitHashConsumed(consumed: ReadonlySet<string>, hash: string): boolean {
  const h = hash.toLowerCase()
  for (const seen of consumed) {
    if (seen === h || h.startsWith(seen) || seen.startsWith(h)) return true
  }
  return false
}

/** Records a confirmed commit hash (from git output or reflog) as consumed for this session so later calls cannot reuse it. */
export async function markDynamicCommitHashConsumed($: EngineInterface, hash: string | null): Promise<void> {
  if (!hash) return
  const sid = await sessionKey($)
  let set = consumedCommitKeys.get(sid)
  if (!set) {
    set = new Set<string>()
    consumedCommitKeys.set(sid, set)
  }
  set.add(hash.toLowerCase())
}

/** Clears consumed commit hashes for a session (called on `session.end`). */
export async function clearDynamicCommitHashes($: EngineInterface): Promise<void> {
  const sid = await sessionKey($)
  consumedCommitKeys.delete(sid)
}

/**
 * Consumes a single unique, unconsumed commit entry from `reflog` attributable to `command`
 * within `[startedAt, endedAt]`. Uses full commit hashes (`%H`) when present so two same-second
 * commits with identical subjects stay distinct while a non-committing retry cannot reuse an
 * already-consumed commit (including one previously confirmed by git output).
 */
export async function consumeDynamicReflogCommit(
  $: EngineInterface,
  reflog: { exitCode: number; stdout: string } | { error: string } | null,
  startedAt: number,
  endedAt: number,
  command: string,
  requireSubjectMatch = true,
): Promise<boolean> {
  if (!reflog || 'error' in reflog || reflog.exitCode !== 0 || isDryRunCommit(command)) return false
  if (requireSubjectMatch && commitSubjects(command).length === 0) return false
  const sid = await sessionKey($)
  let consumed = consumedCommitKeys.get(sid)
  if (!consumed) {
    consumed = new Set<string>()
    consumedCommitKeys.set(sid, consumed)
  }
  const lines = reflog.stdout.split('\n').map(l => l.trimEnd()).filter(Boolean)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const hashMatch = /^([0-9a-f]{7,64})\t(.*)$/i.exec(line)
    const key = hashMatch ? hashMatch[1]!.toLowerCase() : `2col:${i}:${line}`
    const legacyLine = hashMatch ? hashMatch[2]! : line
    if (hashMatch ? isCommitHashConsumed(consumed, key) : consumed.has(key)) continue
    if (isCommitLogged({ exitCode: 0, stdout: legacyLine }, startedAt, endedAt, requireSubjectMatch ? command : undefined)) {
      consumed.add(key)
      return true
    }
  }
  return false
}

async function sessionKey($: EngineInterface): Promise<string> {
  return $.session.id().catch(() => 'default')
}

function bumpTimerGen(sid: string): number {
  const next = ++nextTimerGen
  idleTimerGen.set(sid, next)
  return next
}

/** Cancels any armed idle cache-expiry pre-compaction timer for this session and invalidates in-flight callbacks. */
export async function cancelIdleCacheTimer($: EngineInterface, retire = false): Promise<void> {
  const id = await sessionKey($)
  idleTimers.get(id)?.cancel()
  idleTimers.delete(id)
  if (retire) idleTimerGen.delete(id)
  else bumpTimerGen(id)
}

/**
 * Reads both compaction ownership (`ownCompact`) and `pendingPartial` for `session.compact`.
 * Uses dispatch-scoped in-memory tracking (`inFlightPartialSpecs`) so a state read error on either
 * `ownCompact` or `pendingPartial` never turns a protected partial compaction into a full summary,
 * and signals `mustSkip` when an owned or protected compaction cannot be attributed safely.
 */
export async function readDynamicCompactContext(
  $: EngineInterface,
  cells: Pick<TurnCells, 'ownCompact'>,
  dynCells: DynamicCells,
): Promise<{ isOwn: boolean; spec: PendingPartial; mustSkipReason: string | null }> {
  const sid = await sessionKey($)
  const hasInFlight = inFlightPartialSpecs.has(sid)
  const inFlightSpec = inFlightPartialSpecs.get(sid) ?? null
  const [ownRead, partialRead] = await Promise.all([
    cells.ownCompact.read().then(
      value => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: null }),
    ),
    dynCells.partial.read().then(
      value => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: null }),
    ),
  ])
  const isOwn = hasInFlight || (ownRead.ok && ownRead.value === 'pending')
  const spec = partialRead.ok ? partialRead.value : hasInFlight ? inFlightSpec : null
  if (isOwn && !partialRead.ok && !hasInFlight) {
    return { isOwn: true, spec: null, mustSkipReason: 'could not read pending partial compaction spec' }
  }
  if (!ownRead.ok && !hasInFlight && (!partialRead.ok || partialRead.value?.skipOnMissingSplit)) {
    return { isOwn: false, spec: null, mustSkipReason: 'could not verify compaction ownership' }
  }
  return { isOwn, spec, mustSkipReason: null }
}

/** Fail-closed check for whether this session/request belongs to another agent (T3 delegated thread or stored `fromAgent`). */
export async function isAgentOrigin($: EngineInterface, cells: Pick<TurnCells, 'fromAgent'>): Promise<boolean> {
  const envResult = await $.env.get('T3CODE_THREAD_ID').then(
    value => ({ ok: true as const, value }),
    () => ({ ok: false as const, value: undefined }),
  )
  // Fail closed when either the environment or stored origin flag cannot be verified.
  if (!envResult.ok) return true
  if (envResult.value?.startsWith(delegatedThreadPrefix)) return true
  return cells.fromAgent.read().catch(() => true)
}

/** Directory-change segment allowed before/between read-only inspection commands (e.g. `cd /tmp && git status`). */
const cdSegmentRe = /^\s*(?:cd|Set-Location|sl|pushd|popd)(?:\s+(?:"[^"]*"|'[^']*'|\S+))*\s*$/i
const readOnlySimpleCmds = new Set([
  'ls', 'dir', 'pwd', 'cat', 'head', 'tail', 'stat', 'wc', 'file', 'tree',
  'which', 'where', 'whereis', 'type', 'echo', 'printf', 'env', 'printenv',
  'id', 'whoami', 'uname', 'date', 'ps', 'df', 'du', 'free', 'readlink',
  'realpath', 'basename', 'dirname', 'rg', 'grep', 'ag', 'fd',
  'get-childitem', 'gci', 'get-content', 'gc', 'get-location', 'gl',
  'get-item', 'gi', 'get-itemproperty', 'gp', 'select-string', 'sls',
  'test-path', 'get-date', 'get-process', 'get-service', 'get-variable', 'write-output',
])
const readOnlyGitSubcommands = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'describe', 'blame', 'grep', 'shortlog',
])
const findMutatingFlags = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'])
const gitBranchMutatingFlags = new Set([
  '-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy',
  '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description',
])

function isReadOnlySegment(segment: string): boolean {
  if (cdSegmentRe.test(segment)) return true
  if (classifyGitCommitSegment(segment) === 'dry-run') return true
  const tokens = tokenizeShellSegment(segment)
  if (!tokens || tokens.length === 0) return false
  let i = 0
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++
  const cmd = tokens[i]?.toLowerCase()
  if (!cmd) return false
  if (readOnlySimpleCmds.has(cmd)) return true
  if (cmd === 'find') {
    return !tokens.slice(i + 1).some(tok => findMutatingFlags.has(tok.toLowerCase()))
  }
  if (cmd === 'git') {
    let j = i + 1
    while (j < tokens.length) {
      const tok = tokens[j]!
      if (gitGlobalFlagsWithValue.has(tok)) {
        j += 2
        continue
      }
      if (tok.startsWith('-')) {
        j++
        continue
      }
      break
    }
    const sub = tokens[j]?.toLowerCase()
    if (!sub) return false
    if (readOnlyGitSubcommands.has(sub)) return true
    const rest = tokens.slice(j + 1)
    if (sub === 'stash') return rest[0]?.toLowerCase() === 'list'
    if (sub === 'reflog') {
      if (rest.length === 0) return true
      const first = rest[0]!.toLowerCase()
      return first === 'show' || first === 'exists' || first.startsWith('-')
    }
    if (sub === 'remote') {
      let k = 0
      while (k < rest.length && (rest[k] === '-v' || rest[k] === '--verbose')) k++
      if (k === rest.length) return true
      const remoteSub = rest[k]!.toLowerCase()
      return remoteSub === 'show' || remoteSub === 'get-url'
    }
    if (sub === 'tag') {
      if (rest.length === 0) return true
      const tagMutatingFlags = new Set(['-d', '--delete', '-a', '--annotate', '-s', '--sign', '-u', '--local-user', '-m', '--message', '-F', '--file', '-f', '--force'])
      if (rest.some(tok => tagMutatingFlags.has(tok) || /^-[a-zA-Z]*[dasumFf]/.test(tok))) return false
      const tagQueryWithValue = new Set(['--points-at', '--contains', '--no-contains', '--merged', '--no-merged', '--sort', '--format'])
      const tagQueryFlags = new Set(['-l', '--list', '-i', '--ignore-case', '--column', '--no-column'])
      let k = 0
      while (k < rest.length) {
        const tok = rest[k]!
        if (tok === '-l' || tok === '--list') return true // pattern args after --list are read-only
        if (tok === '-n') {
          // `-n` takes an OPTIONAL numeric line count (never consumes a following flag like `--list`).
          k += /^\d+$/.test(rest[k + 1] ?? '') ? 2 : 1
          continue
        }
        if (tagQueryWithValue.has(tok)) {
          k += 2
          continue
        }
        if (tagQueryFlags.has(tok) || /^--(?:points-at|contains|no-contains|merged|no-merged|sort|format)=/.test(tok) || /^-n\d+$/.test(tok)) {
          k++
          continue
        }
        return false
      }
      return true
    }
    if (sub === 'branch') {
      if (rest.length === 0) return true
      if (rest.some(tok => gitBranchMutatingFlags.has(tok) || /^-[a-zA-Z]*[dDmMcCf]/.test(tok))) return false
      // Allow listing/query flags only (reject positional branch creation like `git branch new-branch`).
      const branchQueryFlags = new Set(['-a', '--all', '-r', '--remotes', '-l', '--list', '-v', '-vv', '--verbose', '--show-current', '--merged', '--no-merged', '--contains', '--no-contains', '--points-at', '--sort', '--format'])
      let k = 0
      while (k < rest.length) {
        const tok = rest[k]!
        if (tok === '--list' || tok === '-l') return true // pattern args after --list are read-only
        if (tok === '--contains' || tok === '--no-contains' || tok === '--merged' || tok === '--no-merged' || tok === '--points-at' || tok === '--sort' || tok === '--format') {
          k += 2
          continue
        }
        if (branchQueryFlags.has(tok) || /^--(?:sort|format|contains|no-contains|merged|no-merged|points-at)=/.test(tok)) {
          k++
          continue
        }
        return false
      }
      return true
    }
  }
  return false
}

export const isReadOnlyShellCommand = (command: string): boolean => {
  const trimmed = command.trim()
  if (!trimmed) return true
  // Reject command substitutions which could run arbitrary mutating commands inside an inspection line.
  if (/\$\(|`/.test(trimmed)) return false
  // Unfold continuations, strip quoted literals ONLY for redirection detection (so `git log --grep='x > y'` passes).
  const unfolded = unfoldLineContinuations(trimmed)
  const unquoted = stripQuotedShellLiterals(unfolded)
  if (/(?:^|[^\\])["']/.test(unquoted.replace(/""/g, ''))) return false
  const withoutHarmlessRedirs = unquoted.replace(/\b\d*>&\d+\b|\b\d*&?>>?\s*\/dev\/null\b/g, '')
  if (/>/.test(withoutHarmlessRedirs)) return false
  // Strip harmless redirections from the unfolded command before segmenting & tokenizing each segment.
  const cleaned = unfolded.replace(/\b\d*>&\d+\b|\b\d*&?>>?\s*\/dev\/null\b/g, '')
  const segments = splitShellSegments(cleaned)
  return segments !== null && segments.length > 0 && segments.every(isReadOnlySegment)
}

/** `/compact` arguments for dynamic compactions: keeps known `userSteps` verbatim in summary mode too. */
export const dynamicCompactArgs = (current: Mark | null, tokens: number): string => {
  const base = pluginCompactArgs(current, tokens)
  const steps = current?.userSteps?.trim()
  return steps ? `${base}\n\nOpen user steps to preserve verbatim:\n${steps}` : base
}

/** Records an explicit `busy` mark timestamp (captured synchronously at the hook boundary) so causal order holds in both directions. */
export async function onDynamicBusyMarked($: EngineInterface, dynCells: DynamicCells, eventAt?: number): Promise<void> {
  const capturedOrder = eventAt ?? nextEventOrder()
  await dynCells.dyn
    .update(prev => {
      const hasNewerCommit = prev.commitInTurn && (prev.lastSplit?.at ?? 0) > capturedOrder
      const hasNewerShift = prev.pendingTopicShift !== null && prev.pendingTopicShift.at > capturedOrder
      return {
        ...prev,
        busySetAt: Math.max(prev.busySetAt ?? 0, capturedOrder),
        commitInTurn: hasNewerCommit ? prev.commitInTurn : false,
        pendingTopicShift: hasNewerShift ? prev.pendingTopicShift : null,
        phase: hasNewerCommit ? prev.phase : prev.phase === 'boundary' ? 'working' : prev.phase,
      }
    })
    .catch(() => undefined)
}

/** Resets turn-scoped `phase` when a new turn begins while preserving unresolved debugging protection. */
export async function onDynamicTurnStart($: EngineInterface, dynCells: DynamicCells): Promise<void> {
  await cancelIdleCacheTimer($)
  await dynCells.dyn
    .update(prev => ({
      ...prev,
      phase: prev.recentFailure || prev.phase === 'debugging' ? 'debugging' : 'working',
      commitInTurn: false,
    }))
    .catch(() => undefined)
}

/**
 * Invalidates stale split offsets after ANY completed main-conversation compaction.
 * External manual `/compact` preserves unresolved debugging and waiting protection (`recentFailure`,
 * `phase: 'debugging' | 'waiting'`, `busySetAt`), matching how `logic.ts` keeps a `busy` mark across manual `/compact`.
 */
export async function onDynamicCompactionSettled(
  dynCells: DynamicCells,
  opts: { isPartial: boolean; preserveProtection: boolean; now: number },
): Promise<void> {
  await dynCells.dyn
    .update(prev => {
      if (opts.isPartial) {
        return { ...prev, lastSplit: null, pendingTopicShift: null, turnsSinceCompact: 0, commitInTurn: false, lastActivityAt: opts.now }
      }
      if (opts.preserveProtection) {
        return {
          ...emptyDynamicState,
          recentFailure: prev.recentFailure,
          phase:
            prev.recentFailure || prev.phase === 'debugging'
              ? 'debugging'
              : prev.phase === 'waiting'
                ? 'waiting'
                : 'working',
          ...(prev.busySetAt ? { busySetAt: prev.busySetAt } : {}),
          lastActivityAt: opts.now,
        }
      }
      return { ...emptyDynamicState, lastActivityAt: opts.now }
    })
    .catch(() => undefined)
}

/** Reads `$.session.usage({ breakdown: 'summary' })`, falling back to plain `$.session.usage()`. */
export async function readUsageWithBreakdown($: EngineInterface): Promise<SessionUsage | undefined> {
  try {
    const withBreakdown = await $.session.usage({ breakdown: 'summary' })
    if (withBreakdown) return withBreakdown
  } catch {
    // Fall back to plain usage when a host or test mock does not accept breakdown args.
  }
  return $.session.usage().catch(() => undefined)
}

/** Runs a budgeted Haiku JSON completion; returns null on timeout, refusal, or parse error. */
export async function runHaikuJson<T>(
  $: EngineInterface,
  prompt: string,
  schema: Record<string, unknown>,
  parse: (text: string) => T | null,
  timeoutMs: number,
): Promise<T | null> {
  try {
    const reply = await $.model.complete({
      model: 'haiku',
      prompt,
      schema,
      effort: 'low',
      maxTokens: 256,
      timeoutMs,
    })
    if (!reply.isAnswered || !reply.text) return null
    return parse(reply.text)
  } catch {
    return null
  }
}

const handoffSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    focus: { type: 'string' },
    userSteps: { type: 'string' },
  },
  required: ['focus', 'userSteps'],
  additionalProperties: false,
}

const handoffEnrichPrompt = (messages: readonly Pick<SessionMessage, 'role' | 'text' | 'toolUses'>[]) =>
  [
    'Write a structured compaction handoff strictly as JSON matching {"focus":"...","userSteps":"..."}.',
    '- focus (250-900 chars): goal, what is done, next step, open decisions, what was ruled out and why, key file paths.',
    '- userSteps: every open step, command or question given to the user that they have not yet reported done or answered (commands exact), or "".',
    '',
    'Recent conversation excerpt (newest last):',
    ...messages.slice(-12).map((msg, idx) => {
      const text = (msg.text ?? '').trim().slice(0, 500)
      const tools = (msg.toolUses ?? [])
        .slice(-6)
        .map(u => `${u.tool}${u.isError ? '(ERR)' : ''}`)
        .join(', ')
      return `[${idx + 1} ${msg.role}]${tools ? ` tools=[${tools}]` : ''} ${text}`
    }),
  ].join('\n')

/**
 * Timeout-bounded Haiku handoff enrichment (`$.model.complete` with `timeoutMs: 6000`):
 * upgrades a thin boundary focus and extracts visible `userSteps` without risking an unbounded
 * `$.model.fork` hang. Because it reads a clipped recent excerpt, it enriches the focus/steps for
 * summaries and handoffs without claiming completeness of older open user steps.
 */
export async function runForkHandoff(
  $: EngineInterface,
  currentMark: Mark,
  messages?: readonly Pick<SessionMessage, 'role' | 'text' | 'toolUses'>[],
): Promise<{ mark: Mark; verifiedUserSteps: boolean }> {
  try {
    const msgs = messages ?? (await $.session.messages().catch(() => [] as SessionMessage[]))
    if (msgs.length === 0) return { mark: currentMark, verifiedUserSteps: false }
    const reply = await $.model.complete({
      model: 'haiku',
      prompt: handoffEnrichPrompt(msgs),
      schema: handoffSchema,
      effort: 'low',
      maxTokens: 512,
      timeoutMs: 6000,
    })
    if (!reply.isAnswered || !reply.text) return { mark: currentMark, verifiedUserSteps: false }
    const obj = extractJsonObject(reply.text)
    if (!obj || typeof obj.focus !== 'string' || typeof obj.userSteps !== 'string') return { mark: currentMark, verifiedUserSteps: false }
    const focus = obj.focus.trim().length > currentMark.focus.trim().length ? obj.focus.trim().slice(0, 2000) : currentMark.focus
    const userSteps = obj.userSteps.trim() && !currentMark.userSteps ? obj.userSteps.trim().slice(0, 800) : currentMark.userSteps
    return { mark: { ...currentMark, focus, ...(userSteps ? { userSteps } : {}) }, verifiedUserSteps: false }
  } catch {
    return { mark: currentMark, verifiedUserSteps: false }
  }
}

/**
 * Records deterministic shell outcomes (confirmed commit, failure with error text, or substantive
 * non-read-only success) into `DynamicState`. Read-only inspection commands (`ls`, `git status`, etc.)
 * never clear an active debugging failure.
 */
export async function recordShellOutcome(
  $: EngineInterface,
  dynCells: DynamicCells,
  outcome: { isConfirmedCommit: boolean; isFailureWithText: boolean; isSuccess: boolean; command?: string; tokens?: number; summary?: string; eventAt?: number },
): Promise<void> {
  // Use causal order captured at the hook boundary (or synchronously before any await) so a delayed update never overwrites a newer `busy` mark.
  const eventAt = outcome.eventAt ?? nextEventOrder()
  let msgCount: number | undefined
  let anchorText: string | undefined
  if (outcome.isConfirmedCommit) {
    const msgs = await $.session.messages().catch(() => [] as SessionMessage[])
    if (msgs.length > 0) {
      msgCount = msgs.length
      anchorText = messageAnchor(msgs[msgs.length - 1])
    }
  }
  const canClearFailure = outcome.isSuccess && (outcome.command === undefined || !isReadOnlyShellCommand(outcome.command))
  await dynCells.dyn
    .update(previous => {
      if (outcome.isConfirmedCommit) {
        if ((previous.busySetAt ?? 0) >= eventAt) return previous
        return {
          ...previous,
          commitInTurn: true,
          recentFailure: false,
          phase: 'boundary',
          lastSplit: {
            messageIndex: Math.max(2, msgCount ?? (previous.lastSplit?.messageIndex ?? 2)),
            tokensAtSplit: Math.max(0, (outcome.tokens ?? 0) - 35_000),
            kind: 'commit',
            summary: (outcome.summary ?? 'Committed work').slice(0, maxSummaryChars),
            at: eventAt,
            ...(anchorText ? { anchorText } : {}),
          },
          stretchKeywords: [],
        }
      }
      if (outcome.isFailureWithText) {
        return { ...previous, recentFailure: true, phase: 'debugging' }
      }
      if (canClearFailure && (previous.recentFailure || previous.phase === 'debugging')) {
        return { ...previous, recentFailure: false, phase: 'working' }
      }
      return previous
    })
    .catch(() => undefined)
}

/**
 * Dynamic `prompt.submit` step: resets per-turn flags and stale `boundary` phase, screens incoming
 * user prompts for topic shifts at >= `floorTokens`, optionally confirms via fast Haiku JSON completion,
 * records an anchored `topic_shift` split point ONLY when relevance is `unrelated` or `summary_only`,
 * and returns an optional concise context note.
 */
export async function onDynamicPromptSubmit(
  $: EngineInterface,
  promptText: string,
  dynCells: DynamicCells,
  limits: Limits,
  config: DynamicConfig,
  isFromAgent: boolean,
  capturedEventAt?: number,
): Promise<string | null> {
  if (!config.dynamicMode) return null
  // Use causal order captured at the prompt.submit hook boundary BEFORE any await so a delayed topic verdict never supersedes a newer `busy` mark.
  const eventAt = capturedEventAt ?? nextEventOrder()
  // Cancel any armed idle pre-compaction timer immediately before prompt scoring runs (prompt.submit precedes turn.start).
  await cancelIdleCacheTimer($)
  // Clear per-turn flags and reset stale `boundary`/`waiting` phase while preserving unresolved debugging protection
  // (unless a newer `busy` mark already arrived after this prompt entered).
  await dynCells.dyn
    .update(prev => {
      if ((prev.busySetAt ?? 0) >= eventAt) return prev
      return {
        ...prev,
        phase: prev.recentFailure || prev.phase === 'debugging' ? 'debugging' : 'working',
        commitInTurn: false,
        pendingTopicShift: null,
      }
    })
    .catch(() => undefined)
  if (isFromAgent) return null
  const [usage, state, now] = await Promise.all([
    readUsageWithBreakdown($),
    dynCells.dyn.read().catch(() => emptyDynamicState),
    $.clock.now().catch(() => Date.now()),
  ])
  const tokens = usage?.context.tokens
  const thresholds = thresholdsFromUsage(limits, usage)
  const cache = readCacheStatus(usage?.promptCache, now)
  const candidate = topicShiftCandidate(promptText, state, tokens, thresholds, now, cache)
  if (!candidate.shouldScore) return null

  let verdict: TopicShiftVerdict | null = null
  let messages: SessionMessage[] | null = null
  if (config.sidecarJudge) {
    messages = await $.session.messages().catch(() => [] as SessionMessage[])
    const lastSnippet = lastReply(messages).slice(-600)
    verdict = await runHaikuJson(
      $,
      topicShiftPrompt(state.stretchKeywords, lastSnippet, promptText),
      topicShiftSchema,
      text => parseTopicShiftVerdict(text, eventAt),
      3000,
    )
  }
  if (!verdict && candidate.deterministicShift) {
    verdict = { relevance: 'summary_only', isNewTask: true, reason: candidate.reason, at: eventAt }
  }
  // Strictly gate split creation on relevance: `full_verbatim` or `recent_verbatim` must NOT mark a dead prefix split.
  if (!verdict || (verdict.relevance !== 'unrelated' && verdict.relevance !== 'summary_only')) {
    return null
  }
  const currentMessages = messages ?? (await $.session.messages().catch(() => [] as SessionMessage[]))
  const msgCount = currentMessages.length
  const anchorText = msgCount >= 2 ? messageAnchor(currentMessages[msgCount - 1]) : undefined
  let applied = false
  await dynCells.dyn
    .update(prev => {
      // If a `busy` mark was set after this prompt arrived, do not arm `pendingTopicShift` to supersede it.
      if ((prev.busySetAt ?? 0) >= eventAt) return prev
      applied = true
      return {
        ...prev,
        pendingTopicShift: { ...verdict!, at: eventAt },
        ...(msgCount >= 2
          ? {
              lastSplit: {
                messageIndex: msgCount,
                tokensAtSplit: Math.max(0, (tokens ?? 0) - 35_000),
                kind: 'topic_shift' as const,
                summary: `Prior topic ended before new task (${verdict!.reason})`.slice(0, maxSummaryChars),
                at: eventAt,
                ...(anchorText ? { anchorText } : {}),
              },
            }
          : {}),
        stretchKeywords: extractStretchKeywords(promptText),
      }
    })
    .catch(() => undefined)

  if (!applied) return null
  const boundaryCutoff = cache.isExpiringSoon ? thresholds.coldBoundaryTokens : thresholds.warmBoundaryTokens
  const topicShiftCutoff = verdict.relevance === 'unrelated' ? thresholds.floorTokens : boundaryCutoff
  if ((tokens ?? 0) >= topicShiftCutoff) {
    return `compact-timing: detected a topic shift (${verdict.relevance}: ${verdict.reason || 'new task'}) at ${thousands(tokens ?? 0)} tokens. Earlier work is marked for ${config.partialCompact ? 'surgical partial compaction at turn end (keeping this new task verbatim)' : 'compaction at turn end'}.`
  }
  return config.partialCompact
    ? `compact-timing: detected a topic shift (${verdict.relevance}: ${verdict.reason || 'new task'}) at ${thousands(tokens ?? 0)} tokens. Earlier work is recorded as a split point for future partial compaction once context reaches ${thousands(thresholds.partialTriggerTokens)} (or at turn end if this turn reaches ${thousands(topicShiftCutoff)}).`
    : `compact-timing: detected a topic shift (${verdict.relevance}: ${verdict.reason || 'new task'}) at ${thousands(tokens ?? 0)} tokens. Below the ${thousands(topicShiftCutoff)} compaction threshold, so nothing will compact unless this turn reaches it.`
}

/** Why a dynamic compaction without listed user steps makes a summary, for the message added after it. */
const forcedSummary = (reason: string) =>
  reason.startsWith('manual-boundary') ? 'the mark did not list the open user steps' : `the plugin chose this point itself (${reason})`

/** Shared compaction runner used by both turn-end and idle cache-expiry pre-compaction. */
async function executeDynamicCompact(
  $: EngineInterface,
  cells: TurnCells,
  dynCells: DynamicCells,
  plugin: string,
  opts: {
    effectiveMark: Mark | null
    tokens: number
    usage: SessionUsage
    reason: string
    partialSpec: PendingPartial
    resume: boolean
    isIdle?: boolean
    idleGuard?: () => boolean
    forceSummary?: boolean
    pointerStep?: PointerStep
  },
): Promise<boolean> {
  const sid = await sessionKey($)
  if (compactingSessions.has(sid)) return false
  compactingSessions.add(sid)
  try {
    if (opts.idleGuard && !opts.idleGuard()) return false
    const fromAgentNow = await isAgentOrigin($, cells)
    if (opts.isIdle && fromAgentNow) return false
    const isResumeShown = opts.resume && !fromAgentNow
    const kind = opts.partialSpec ? 'partially compacting' : 'compacting'
    // Prepare pointer parts first (before arming `pending` or toasting) so an idle guard can still abort cleanly.
    // A forced summary gets them too: they are added after it.
    const forced = opts.forceSummary ? forcedSummary(opts.reason) : undefined
    const isPrepared = opts.pointerStep ? await opts.pointerStep.prepare(opts.effectiveMark, opts.tokens, opts.usage, forced) : false
    let outcome: OwnCompact = null
    let dispatched = false
    try {
      if (opts.idleGuard && !opts.idleGuard()) return false
      inFlightPartialSpecs.set(sid, opts.partialSpec)
      // On an idle timer callback, the plugin's own `command.run` hook may be skipped; pre-arm `pending`
      // only inside this cleanup block and re-verify `idleGuard` right before dispatch.
      await cells.ownCompact.update((): OwnCompact => (opts.isIdle ? 'pending' : null))
      await dynCells.partial.update((): PendingPartial => opts.partialSpec)
      if (opts.idleGuard && !opts.idleGuard()) return false
      $.ui.toast(`${plugin}: ${kind} at ${thousands(opts.tokens)} tokens (${opts.reason})${isResumeShown ? ', then resuming' : ''}`)
      dispatched = true
      await $.command.run({ command: 'compact', args: dynamicCompactArgs(opts.effectiveMark, opts.tokens) })
    } finally {
      inFlightPartialSpecs.delete(sid)
      await cells.ownCompact
        .update(previous => {
          outcome = previous
          return null
        })
        .catch(() => undefined)
      await dynCells.partial.update((): PendingPartial => null).catch(() => undefined)
      if (opts.pointerStep) await opts.pointerStep.clear().catch(() => undefined)
    }
    if (!dispatched) return false
    const failure = ownCompactFailure(outcome)
    if (failure !== null) {
      if (opts.isIdle) $.ui.log(`${plugin}: ${failure}`)
      else report($, `${plugin}: ${failure}`)
      return false
    }
    const settled = outcome as OwnCompact
    const isPointer = typeof settled === 'object' && settled?.isPointer === true
    const summaryWhy = typeof settled === 'object' ? settled?.summaryReason : undefined
    if (opts.pointerStep && summaryWhy) $.ui.log(`${plugin}: pointer mode made a summary and added the pointer's parts after it, because ${summaryWhy}`)
    else if (opts.pointerStep && isPrepared && !isPointer) $.ui.log(`${plugin}: pointer mode fell back to a summary for this compaction`)
    if (!opts.resume) return true
    if (await isAgentOrigin($, cells)) {
      $.ui.log(`${plugin}: no resume, since the request came from another agent, which takes the end of the turn as the answer`)
      return true
    }
    let count = 0
    await cells.resumes.update(previous => (count = previous + 1))
    if (count > maxResumes) {
      report($, `${plugin}: stopped after ${maxResumes} automatic resumes in a row; type "continue" to go on`)
      return true
    }
    void $.prompt.submit({ text: resumePrompt(opts.effectiveMark?.focus ?? '', isPointer) }).catch(error =>
      report($, `${plugin}: resume prompt failed (${error instanceof Error ? error.message : String(error)})`),
    )
    return true
  } finally {
    compactingSessions.delete(sid)
  }
}

/**
 * Dynamic end-of-turn controller: replaces fixed-threshold `compactAtTurnEnd` when `dynamicMode` is on.
 */
export async function compactDynamicAtTurnEnd(
  $: EngineInterface,
  cells: TurnCells,
  dynCells: DynamicCells,
  plugin: string,
  limits: Limits,
  isAborted: boolean,
  config: DynamicConfig,
  pointerStep?: PointerStep,
): Promise<void> {
  try {
    const [usage, now] = await Promise.all([readUsageWithBreakdown($), $.clock.now().catch(() => Date.now())])
    const tokens = usage?.context.tokens
    const thresholds = thresholdsFromUsage(limits, usage)
    const cache = readCacheStatus(usage?.promptCache, now)
    let dyn = await dynCells.dyn.read().catch(() => emptyDynamicState)
    const currentMark = await cells.mark.read().catch(() => null)

    // Optional fast Haiku turn-end classifier when no mark/commit already told us the state.
    let judge: ForkJudgeVerdict | null = null
    let cachedMessages: SessionMessage[] | undefined
    if (!isAborted && config.sidecarJudge && shouldRunTurnJudge(currentMark, dyn, tokens, thresholds, cache, now)) {
      cachedMessages = await $.session.messages().catch(() => [] as SessionMessage[])
      if (cachedMessages.length >= 2) {
        judge = await runHaikuJson($, buildJudgeDigest(cachedMessages), forkJudgeSchema, parseForkJudgeVerdict, 6000)
        const anchor = messageAnchor(cachedMessages[cachedMessages.length - 1])
        dyn = applyJudgeToState(dyn, judge, cachedMessages.length, tokens ?? 0, 35_000, now, anchor)
      }
    }

    let decision = dynamicTurnDecision({
      currentMark,
      state: dyn,
      tokens,
      isAborted,
      thresholds,
      cache,
      judge,
      partialCompact: config.partialCompact,
    })

    // Atomically update persisted mark (respects marks set concurrently).
    await cells.mark.update(previous => {
      if (previous !== currentMark) {
        decision = dynamicTurnDecision({
          currentMark: previous,
          state: dyn,
          tokens,
          isAborted,
          thresholds,
          cache,
          judge,
          partialCompact: config.partialCompact,
        })
      }
      return decision.nextMark
    })

    // Update dynamic tracker for next turn (keywords from last reply + activity timestamp).
    const lastMsgs = decision.action === 'none' ? cachedMessages ?? (await $.session.messages().catch(() => [] as SessionMessage[])) : []
    const replyKws = lastMsgs.length > 0 ? extractStretchKeywords(lastReply(lastMsgs).slice(-800), 12) : []
    await dynCells.dyn
      .update(prev => ({
        ...prev,
        ...(judge ? { lastJudgeAt: dyn.lastJudgeAt, lastJudgeTokens: dyn.lastJudgeTokens, phase: dyn.phase, lastSplit: dyn.lastSplit } : {}),
        stretchKeywords: mergeKeywords(prev.stretchKeywords, replyKws),
        lastActivityAt: now,
        turnsSinceCompact: prev.turnsSinceCompact + 1,
        commitInTurn: false,
        pendingTopicShift: null,
      }))
      .catch(() => undefined)

    if (decision.action === 'none' || tokens === undefined || !usage) return

    let effectiveMark = decision.effectiveMark
    let hasVerifiedUserSteps = decision.hasVerifiedUserSteps === true
    // Timeout-bounded Haiku handoff enrichment when pointer mode needs a richer focus or verified userSteps.
    if (effectiveMark && shouldSynthesizeForkFocus(pointerStep !== undefined, effectiveMark, cache, config.sidecarJudge, hasVerifiedUserSteps)) {
      const enriched = await runForkHandoff($, effectiveMark, cachedMessages)
      effectiveMark = enriched.mark
      if (enriched.verifiedUserSteps) hasVerifiedUserSteps = true
    }

    // Never allow pointer-only replacement to bypass the summarizer unless open userSteps were verified.
    const forceSummary = pointerStep !== undefined && !hasVerifiedUserSteps

    const partialSpec: PendingPartial =
      decision.action === 'compact_partial'
        ? {
            ...(decision.splitMessageIndex !== undefined ? { splitMessageIndex: decision.splitMessageIndex } : {}),
            ...(decision.keepLastUserTurns !== undefined ? { keepLastUserTurns: decision.keepLastUserTurns } : {}),
            ...(decision.anchorText ? { anchorText: decision.anchorText } : {}),
            ...(decision.skipOnMissingSplit ? { skipOnMissingSplit: true } : {}),
            ...(forceSummary ? { forceSummary: true } : {}),
            reason: decision.reason,
            tokens,
          }
        : null

    await executeDynamicCompact($, cells, dynCells, plugin, {
      effectiveMark,
      tokens,
      usage,
      reason: decision.reason,
      partialSpec,
      resume: decision.resume,
      forceSummary,
      pointerStep,
    })
  } catch (error) {
    report($, `${plugin}: dynamic end of turn failed (${error instanceof Error ? error.message : String(error)})`)
  }
}

/**
 * Arms a one-shot idle pre-compaction timer (`expiresAt - 120s`) whenever `promptCache` updates.
 * Uses a per-session generation counter so concurrent arms never leak timers and any turn start
 * invalidates in-flight callbacks even after async reads.
 */
export async function armIdleCacheTimer(
  $: EngineInterface,
  cells: TurnCells,
  dynCells: DynamicCells,
  plugin: string,
  limits: Limits,
  config: DynamicConfig,
  isInTurn: () => boolean,
  pointerStep?: PointerStep,
): Promise<void> {
  if (!config.dynamicMode) return
  const sid = await sessionKey($)
  const myGen = bumpTimerGen(sid)
  idleTimers.get(sid)?.cancel()
  idleTimers.delete(sid)
  const isCurrent = () => !isInTurn() && idleTimerGen.get(sid) === myGen

  const [usage, now] = await Promise.all([readUsageWithBreakdown($), $.clock.now().catch(() => Date.now())])
  if (!isCurrent()) return
  const expiresAt = usage?.promptCache?.expiresAt
  if (!usage?.promptCache?.isWarm || expiresAt === undefined) return
  // Only on a 1-hour cache: on a 5-minute one the fixed lead would compact after about 3 minutes idle,
  // while the user may still be reading the reply.
  if (usage.promptCache.ttl !== '1h') return
  const leadMs = 120_000
  const delayMs = expiresAt - leadMs - now
  if (delayMs <= 5_000) return

  let timer: Timer
  try {
    timer = $.clock.after(delayMs, () => {
      void (async () => {
        if (idleTimers.get(sid) === timer) idleTimers.delete(sid)
        if (!isCurrent()) return
        try {
          const [freshUsage, freshNow, currentMark, dyn, fromAgentNow] = await Promise.all([
            readUsageWithBreakdown($),
            $.clock.now().catch(() => Date.now()),
            cells.mark.read().catch(() => null),
            dynCells.dyn.read().catch(() => emptyDynamicState),
            isAgentOrigin($, cells),
          ])
          if (!freshUsage || !isCurrent()) return
          // Only pre-compact while the cache is still warm AND within the expiring-soon window
          // (skip if already cold or if another request renewed the cache past our window).
          const freshCache = readCacheStatus(freshUsage.promptCache, freshNow)
          if (!freshCache.isWarm || !freshCache.isExpiringSoon || freshUsage.promptCache?.ttl !== '1h') return
          const thresholds = thresholdsFromUsage(limits, freshUsage)
          const idle = shouldIdlePreCompact({
            currentMark,
            state: dyn,
            tokens: freshUsage.context.tokens,
            thresholds,
            isFromAgent: fromAgentNow,
            partialCompact: config.partialCompact,
          })
          if (!idle.compact || freshUsage.context.tokens === undefined) return
          const isProtectedIdle =
            currentMark?.state === 'busy' || dyn.recentFailure || dyn.phase === 'debugging' || dyn.phase === 'waiting'
          // Idle pre-compaction allows pointer-only ONLY when an explicit boundary mark stated `userSteps`;
          // otherwise summarize so open user commands are never dropped.
          const hasExplicitBoundarySteps =
            currentMark?.state === 'boundary' &&
            typeof currentMark.userSteps === 'string' &&
            currentMark.userSteps.trim().length > 0
          const forceSummary = pointerStep !== undefined && !hasExplicitBoundarySteps
          const partialSpec: PendingPartial = idle.partial
            ? {
                ...(idle.splitMessageIndex !== undefined ? { splitMessageIndex: idle.splitMessageIndex } : {}),
                ...(idle.keepLastUserTurns !== undefined ? { keepLastUserTurns: idle.keepLastUserTurns } : {}),
                ...(dyn.lastSplit?.anchorText && idle.splitMessageIndex !== undefined ? { anchorText: dyn.lastSplit.anchorText } : {}),
                ...(isProtectedIdle ? { skipOnMissingSplit: true } : {}),
                ...(forceSummary ? { forceSummary: true } : {}),
                reason: idle.reason,
                tokens: freshUsage.context.tokens,
              }
            : null
          const effectiveMark: Mark | null =
            currentMark?.state === 'boundary'
              ? currentMark
              : { state: 'boundary', focus: dyn.lastSplit?.summary || `Pre-compacted before prompt cache expiry (${idle.reason}).`, resume: false }
          await executeDynamicCompact($, cells, dynCells, plugin, {
            effectiveMark,
            tokens: freshUsage.context.tokens,
            usage: freshUsage,
            reason: idle.reason,
            partialSpec,
            resume: false,
            isIdle: true,
            idleGuard: isCurrent,
            forceSummary,
            pointerStep,
          })
        } catch {
          // Idle pre-compaction is opportunistic; never disturb the user on failure.
        }
      })()
    })
  } catch {
    return
  }
  if (!isCurrent()) {
    timer.cancel()
    return
  }
  idleTimers.set(sid, timer)
}

/**
 * Handles `session.compact` for both plugins when `pendingPartial` is armed (surgical `handle`-preserving
 * partial compaction). When `pendingPartial.skipOnMissingSplit` is true and no safe split exists,
 * vetoes the compaction (`{ skip }`) rather than falling through to a full wipe of protected work.
 */
export async function applyPartialCompaction(
  e: SessionCompactInput,
  next: Parameters<Hook<'session.compact'>>[2],
  cells: TurnCells,
  pendingPartial: PendingPartial,
  opts: {
    markTool: string
    isPointerMode: boolean
    isAdaptive: boolean
    pointerParts: PointerParts | null
    committedCallIds: readonly string[]
  },
): Promise<SessionCompactResult | null> {
  if (!pendingPartial || e.agentId !== undefined || e.trigger !== 'manual') return null
  const split = safeSplitIndex(e.messages, pendingPartial)
  if (split === null) {
    if (pendingPartial.skipOnMissingSplit) {
      const skipped: SessionCompactResult = { skip: 'protected step has no safe partial split' }
      await settleCompaction(e, skipped, cells, {})
      return skipped
    }
    return null
  }

  const oldSlice = e.messages.slice(0, split)
  const keptSlice = e.messages.slice(split)
  const allowPointerOnly = opts.isPointerMode && opts.pointerParts !== null && !pendingPartial.forceSummary
  const label = partialLabel(pendingPartial.tokens, oldSlice.length, keptSlice.length, pendingPartial.reason, allowPointerOnly)

  let pointed: SessionCompactResult | null = null
  let handoff: { reason: string; text: string } | null = null

  if (opts.isPointerMode && opts.pointerParts) {
    const reason = pendingPartial.forceSummary
      ? (opts.pointerParts.forced ?? 'the open user steps were not listed')
      : opts.isAdaptive
        ? summaryReason(opts.pointerParts.focus, oldSlice, opts.markTool)
        : null
    if (reason === null) {
      const fullPtr = pointerText(opts.pointerParts, lastReply(oldSlice), workPart(oldSlice, opts.markTool, opts.committedCallIds))
      const body = fullPtr.includes('\n\n') ? fullPtr.slice(fullPtr.indexOf('\n\n')) : `\n\n${fullPtr}`
      pointed = {
        messages: [{ role: 'user', text: `${label}${body}`, toolUses: [] }, ...keptSlice],
      }
    } else {
      handoff = { reason, text: handoffText(opts.pointerParts, reason) }
    }
  }

  const summarized = pointed ?? (await next(await markInstructions({ ...e, messages: oldSlice }, cells.mark, opts.markTool)))
  if (summarized.skip !== undefined) {
    await settleCompaction(e, summarized, cells, {})
    return summarized
  }

  let result: SessionCompactResult
  let pointerOutcome: PointerOutcome = pointed !== null ? { isPointer: true } : {}
  if (pointed !== null) {
    result = pointed
  } else {
    const [summary, ...engineKept] = summarized.messages
    // Drop any engine `handle` on the summary message so our prepended partial-compaction label takes effect,
    // and omit stale `tokensAfter` (which counted only the prefix summary without `keptSlice`).
    const summaryMsg = summary
      ? { role: summary.role, text: `${label}\n\n${summary.text}`, toolUses: summary.toolUses }
      : { role: 'user' as const, text: label, toolUses: [] }
    const middle = handoff !== null ? [{ role: 'user' as const, text: handoff.text, toolUses: [] }] : []
    const { tokensAfter: _omitAfter, ...restSummarized } = summarized
    result = { ...restSummarized, messages: [summaryMsg, ...middle, ...engineKept, ...keptSlice] }
    if (handoff !== null) pointerOutcome = { summaryReason: handoff.reason }
  }
  await settleCompaction(e, result, cells, pointerOutcome)
  return result
}
