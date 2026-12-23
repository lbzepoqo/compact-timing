import type {
  EngineInterface,
  SessionContextBreakdown,
  SessionMessage,
  SessionPromptCache,
  SessionUsage,
} from 'claude-code'
import type { Cell, Limits, Mark, OwnCompact, PointerStep, TurnCells } from './logic'
import {
  commitSubjects,
  compactedAtMark,
  compactedAtSoftLimit,
  isCommitLogged,
  lastReply,
  maxKeptChars,
  maxResumes,
  ownCompactFailure,
  pluginCompactArgs,
  report,
  resumePrompt,
  thousands,
} from './logic'

/**
 * Dynamic, cache-aware compaction policy shared by `compact-timing` and
 * `compact-timing-code-mode`. Pure functions here are tested both by unit tests
 * and by the offline transcript replay harness (`scripts/eval-replay.ts`).
 */

export type DynamicConfig = {
  dynamicMode: boolean
  sidecarJudge: boolean
}

export type WorkPhase = 'working' | 'debugging'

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
  stretchKeywords: string[]
  pendingTopicShift: TopicShiftVerdict | null
  lastActivityAt: number
  lastJudgeAt: number
  lastJudgeTokens: number
  commitInTurn: boolean
  /** Causal order of the last confirmed commit, to compare with `busySetAt`. */
  commitAt?: number
  /** Timestamp when an explicit `busy` mark was last set, so earlier commits/topic shifts cannot supersede a newer `busy`. */
  busySetAt?: number
}

export const emptyDynamicState: DynamicState = {
  phase: 'working',
  recentFailure: false,
  stretchKeywords: [],
  pendingTopicShift: null,
  lastActivityAt: 0,
  lastJudgeAt: 0,
  lastJudgeTokens: 0,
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
  /** Dynamic soft limit when no boundary exists. */
  softTokens: number
  /** Long-turn size nudge threshold (earlier than autoCompactThreshold so turns don't collide with it). */
  nudgeTokens: number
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
  // The timing limits scale with the model's own window, not with a smaller `autoCompactWindow` the user chose: that one
  // only cuts a turn that never ends, and lowering it must not bring every boundary down with it. They stay below it.
  const modelWindow = windowOrCeiling?.window
  const scale = modelWindow && modelWindow > 0 ? Math.max(ceiling, Math.min(Math.round(modelWindow * 0.8), Math.max(limits.softTokens + 100_000, 400_000))) : ceiling
  const below = (share: number, tokens: number) => Math.min(tokens, Math.round(ceiling * share))
  const bloatFactor = hasToolResultBloat(windowOrCeiling?.breakdown) ? 0.9 : 1.0
  const baseTokens = windowOrCeiling?.baseTokens ?? 35_000

  // Keep dynamic thresholds safely above the ~100k early-compaction churn zone on 400k+ windows
  // while scaling down proportionally on 200k windows and staying bounded by the user's limits.
  const scaledFloor = Math.min(absoluteFloorTokens, Math.round(scale * 0.4))
  const floorTokens = below(0.45, Math.min(
    limits.boundaryTokens,
    Math.max(scaledFloor, Math.min(baseTokens + 40_000, Math.round(scale * 0.4)), Math.round(scale * 0.3)),
  ))
  const coldBoundaryTokens = Math.max(floorTokens, below(0.675, Math.min(limits.boundaryTokens, Math.round(scale * 0.45 * bloatFactor))))
  const warmBoundaryTokens = Math.max(coldBoundaryTokens, below(0.75, Math.min(limits.boundaryTokens, Math.round(scale * 0.5 * bloatFactor))))
  const softTokens = Math.max(warmBoundaryTokens, below(0.9, Math.min(limits.softTokens, Math.round(scale * 0.75))))
  const nudgeTokens = Math.max(warmBoundaryTokens, Math.min(softTokens, below(0.8, Math.round(scale * 0.7 * bloatFactor))))

  return {
    ceiling,
    floorTokens,
    coldBoundaryTokens,
    warmBoundaryTokens,
    softTokens,
    nudgeTokens,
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
    focus: { type: 'string' },
    userSteps: { type: 'string' },
  },
  required: ['state', 'focus', 'userSteps'],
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
    '{"state":"task_done"|"milestone_saved"|"mid_debugging"|"active_work"|"waiting_external","focus":"...","userSteps":"..."}',
    'Rules:',
    '- task_done: current request/task is complete or answered; safe to compact everything.',
    '- milestone_saved: major step finished and saved (commit/plan/file/PR), further steps remain.',
    '- mid_debugging: active error/test failure investigation whose exact output exists only in this conversation.',
    '- active_work: multi-step edit/investigation currently mid-flight.',
    '- waiting_external: waiting on CI, user verification, or a running background task.',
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
  return {
    state: obj.state as ForkJudgeState,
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
  // An unresolved failure blocks compaction whatever the judge says.
  if (state.recentFailure) return false
  // Never run on short sessions below floor.
  if (tokens < thresholds.floorTokens) return false
  // Cooldown: skip re-judging tiny back-and-forth follow-ups (<12k growth within 90s).
  if (state.lastJudgeAt > 0 && tokens - state.lastJudgeTokens < 12_000 && now - state.lastJudgeAt < 90_000) return false
  return true
}

/** Updates `DynamicState` with a turn-end judge verdict: when it ran, and whether the work is mid-debugging. */
export const applyJudgeToState = (state: DynamicState, judge: ForkJudgeVerdict | null, tokens: number, now: number): DynamicState => {
  if (!judge) return state
  const updated: DynamicState = { ...state, lastJudgeAt: now, lastJudgeTokens: tokens }
  if (judge.state === 'active_work') return updated
  // A deterministic shell failure that remains unresolved outranks the judge.
  return { ...updated, phase: judge.state === 'mid_debugging' || state.recentFailure ? 'debugging' : 'working' }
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

// --- Core dynamic compaction decision ---

export type DynamicDecision = {
  action: 'none' | 'compact'
  reason: string
  /** Effective mark to pass into compaction (manual mark, or synthesized from commit/judge/topicShift). */
  effectiveMark: Mark | null
  /** Next persisted mark after the turn ends. */
  nextMark: Mark | null
  resume: boolean
  /** True only when the model or sidecar judge inspected open user steps; otherwise pointer mode summarizes and appends the handoff. */
  hasVerifiedUserSteps?: boolean
}

/**
 * Decides what to do at the end of a main turn in `dynamicMode`.
 *
 * Priority order:
 * 1. Aborted turn: never compacts; drops a boundary mark, keeps a busy mark.
 * 2. Manual `busy` mark: never compacts, unless a newer commit or topic shift made the mark stale.
 * 3. Unresolved failure (`recentFailure` or judge `mid_debugging`): never compacts.
 * 4. Manual `boundary` mark: from `coldBoundaryTokens` when the cache is cold or expiring, `warmBoundaryTokens` when warm.
 * 5. Judge `waiting_external`: compacts only from `softTokens`.
 * 6. Topic shift: `unrelated` from `floorTokens`, `summary_only` from the cutoff in 4.
 * 7. Commit in this turn, or judge `task_done`/`milestone_saved`: from the cutoff in 4.
 * 8. Dynamic soft limit (`softTokens`).
 */
export const dynamicTurnDecision = (input: {
  currentMark: Mark | null
  state: DynamicState
  tokens: number | undefined
  isAborted: boolean
  thresholds: EffectiveThresholds
  cache: CacheStatus
  judge: ForkJudgeVerdict | null
}): DynamicDecision => {
  const { currentMark, state, tokens, isAborted, thresholds, cache, judge } = input
  const nextMark = currentMark?.state === 'boundary' ? null : currentMark

  if (isAborted || tokens === undefined) {
    return { action: 'none', reason: isAborted ? 'aborted' : 'unknown-tokens', effectiveMark: currentMark, nextMark, resume: false }
  }

  const boundaryCutoff = cache.isExpiringSoon ? thresholds.coldBoundaryTokens : thresholds.warmBoundaryTokens

  // 1. Explicit `busy` mark: never full-wipe while active; automatically superseded only if a
  //    NEWER confirmed topic shift started a new task or a NEWER commit succeeded with no subsequent failure
  //    (prevents stale forgotten `busy` marks from driving the session into autoCompactWindow, while an
  //    earlier commit/topic shift can never cancel a `busy` mark set after it).
  const busySetAt = state.busySetAt ?? 0
  const commitSupersedes = state.commitInTurn && (busySetAt === 0 || (state.commitAt ?? 0) > busySetAt)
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
    return { action: 'none', reason: 'busy-protected', effectiveMark: currentMark, nextMark: currentMark, resume: false }
  }

  // 2. Active debugging / unresolved shell failure: ALWAYS checked before boundary compaction so
  //    an active debugging stretch is never wiped.
  const isDebugging = state.recentFailure || state.phase === 'debugging' || judge?.state === 'mid_debugging'
  if (isDebugging) {
    return { action: 'none', reason: 'debugging-protected', effectiveMark: null, nextMark: null, resume: false }
  }

  // 3. Explicit `boundary` mark (respects lower cache-aware threshold!)
  if (currentMark?.state === 'boundary') {
    if (tokens >= boundaryCutoff) {
      // Only allow pointer-only replacement when the model explicitly stated `userSteps` (either open steps or "none").
      const explicitUserSteps = typeof currentMark.userSteps === 'string' && currentMark.userSteps.trim().length > 0
      return {
        action: 'compact',
        reason: cache.isExpiringSoon ? 'manual-boundary-cold-cache' : 'manual-boundary',
        effectiveMark: currentMark,
        nextMark: null,
        resume: currentMark.resume === true,
        hasVerifiedUserSteps: explicitUserSteps,
      }
    }
    return { action: 'none', reason: 'boundary-below-threshold', effectiveMark: currentMark, nextMark: null, resume: false }
  }

  // 4. Waiting on external event (CI / user verification): don't disrupt below the soft limit
  if (judge?.state === 'waiting_external' && tokens < thresholds.softTokens) {
    return { action: 'none', reason: 'waiting-external', effectiveMark: null, nextMark: null, resume: false }
  }

  // 5. Topic shift detected at the start of this turn: the finished old task can go.
  //    Confirmed `unrelated` topic shifts compact from `floorTokens` (no re-reading penalty for an
  //    unrelated task), whereas `summary_only` phases wait for `boundaryCutoff`.
  const topicShift = state.pendingTopicShift
  const topicShiftCutoff = topicShift?.relevance === 'unrelated' ? thresholds.floorTokens : boundaryCutoff
  if (topicShift && (topicShift.relevance === 'unrelated' || topicShift.relevance === 'summary_only') && tokens >= topicShiftCutoff) {
    return {
      action: 'compact',
      reason: `topic-shift-${topicShift.relevance}`,
      effectiveMark: { state: 'boundary', focus: judge?.focus || topicShift.reason, ...(judge?.userSteps ? { userSteps: judge.userSteps } : {}), resume: false },
      nextMark: null,
      resume: false,
      hasVerifiedUserSteps: false,
    }
  }

  // 6. Deterministic commit boundary in this turn (even with zero manual `mark`!)
  if (state.commitInTurn && tokens >= boundaryCutoff) {
    return {
      action: 'compact',
      reason: cache.isExpiringSoon ? 'auto-commit-boundary-cold-cache' : 'auto-commit-boundary',
      effectiveMark: {
        state: 'boundary',
        focus: judge?.focus || 'Work committed; continue from the latest commit and user request.',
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
    return {
      action: 'compact',
      reason: cache.isExpiringSoon ? `judge-${judge.state}-cold-cache` : `judge-${judge.state}`,
      effectiveMark: synthesized,
      nextMark: null,
      resume: false,
      hasVerifiedUserSteps: false,
    }
  }

  // 8. Dynamic soft limit fallback
  if (tokens >= thresholds.softTokens) {
    const softMark: Mark | null =
      judge?.focus || judge?.userSteps
        ? { state: 'boundary', focus: judge.focus, ...(judge.userSteps ? { userSteps: judge.userSteps } : {}), resume: false }
        : null
    return {
      action: 'compact',
      reason: 'dynamic-soft',
      effectiveMark: softMark,
      nextMark: null,
      resume: false,
      hasVerifiedUserSteps: false,
    }
  }

  return { action: 'none', reason: 'below-thresholds', effectiveMark: null, nextMark: null, resume: false }
}

// --- State sanitization for transcript-bound restore (`lasts: "transcript"`) ---

export const restoredDynamicState = (value: unknown): DynamicState => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyDynamicState
  const raw = value as Record<string, unknown>
  // A session from before partial compaction was removed can bring back other phases and more fields; they are dropped.
  const phase: WorkPhase = raw.phase === 'debugging' ? 'debugging' : 'working'
  const safeNum = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0)
  const stretchKeywords = Array.isArray(raw.stretchKeywords)
    ? raw.stretchKeywords.filter((k): k is string => typeof k === 'string' && k.length > 0 && k.length <= 40).slice(-maxKeywords)
    : []
  const restored: DynamicState = {
    phase,
    recentFailure: raw.recentFailure === true,
    stretchKeywords,
    // Pending topic shift and per-turn commit flag belong only to the turn in progress.
    pendingTopicShift: null,
    lastActivityAt: safeNum(raw.lastActivityAt),
    lastJudgeAt: safeNum(raw.lastJudgeAt),
    lastJudgeTokens: safeNum(raw.lastJudgeTokens),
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

export type DynamicCells = {
  dyn: Cell<DynamicState>
}

const consumedCommitKeys = new Map<string, Set<string>>()
const delegatedThreadPrefix = 'thread:delegated-task:'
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

const isManualBoundary = (reason: string) => reason.startsWith('manual-boundary')

/** Where a dynamic compaction ran, for the summary's label: at the model's mark, at the soft limit, or at a point the plugin chose. */
const compactedWhere = (reason: string) =>
  isManualBoundary(reason) ? compactedAtMark : reason === 'dynamic-soft' ? compactedAtSoftLimit : `at a point the plugin chose (${reason})`

/** `/compact` arguments for dynamic compactions: keeps known `userSteps` verbatim in summary mode too. */
export const dynamicCompactArgs = (current: Mark | null, tokens: number, reason: string): string => {
  const base = pluginCompactArgs(current, tokens, compactedWhere(reason))
  const steps = current?.userSteps?.trim()
  return steps ? `${base}\n\nOpen user steps to preserve verbatim:\n${steps}` : base
}

/** Records an explicit `busy` mark timestamp (captured synchronously at the hook boundary) so causal order holds in both directions. */
export async function onDynamicBusyMarked(dynCells: DynamicCells, eventAt?: number): Promise<void> {
  const capturedOrder = eventAt ?? nextEventOrder()
  await dynCells.dyn
    .update(prev => {
      const hasNewerCommit = prev.commitInTurn && (prev.commitAt ?? 0) > capturedOrder
      const hasNewerShift = prev.pendingTopicShift !== null && prev.pendingTopicShift.at > capturedOrder
      return {
        ...prev,
        busySetAt: Math.max(prev.busySetAt ?? 0, capturedOrder),
        commitInTurn: hasNewerCommit ? prev.commitInTurn : false,
        pendingTopicShift: hasNewerShift ? prev.pendingTopicShift : null,
      }
    })
    .catch(() => undefined)
}

/** Resets turn-scoped `phase` when a new turn begins while preserving unresolved debugging protection. */
export async function onDynamicTurnStart(dynCells: DynamicCells): Promise<void> {
  await dynCells.dyn
    .update(prev => ({
      ...prev,
      phase: prev.recentFailure || prev.phase === 'debugging' ? 'debugging' : 'working',
      commitInTurn: false,
    }))
    .catch(() => undefined)
}

/**
 * Starts the state over after ANY completed main-conversation compaction.
 * External manual `/compact` preserves unresolved debugging protection (`recentFailure`,
 * `phase: 'debugging'`, `busySetAt`), matching how `logic.ts` keeps a `busy` mark across manual `/compact`.
 */
export async function onDynamicCompactionSettled(
  dynCells: DynamicCells,
  opts: { preserveProtection: boolean; now: number },
): Promise<void> {
  await dynCells.dyn
    .update(prev => {
      if (opts.preserveProtection) {
        return {
          ...emptyDynamicState,
          recentFailure: prev.recentFailure,
          phase: prev.recentFailure || prev.phase === 'debugging' ? 'debugging' : 'working',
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
  dynCells: DynamicCells,
  outcome: { isConfirmedCommit: boolean; isFailureWithText: boolean; isSuccess: boolean; command?: string; eventAt?: number },
): Promise<void> {
  // Use causal order captured at the hook boundary (or synchronously before any await) so a delayed update never overwrites a newer `busy` mark.
  const eventAt = outcome.eventAt ?? nextEventOrder()
  const canClearFailure = outcome.isSuccess && (outcome.command === undefined || !isReadOnlyShellCommand(outcome.command))
  await dynCells.dyn
    .update(previous => {
      if (outcome.isConfirmedCommit) {
        if ((previous.busySetAt ?? 0) >= eventAt) return previous
        return {
          ...previous,
          commitInTurn: true,
          recentFailure: false,
          phase: 'working',
          commitAt: eventAt,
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
 * Dynamic `prompt.submit` step: resets per-turn flags, screens incoming
 * user prompts for topic shifts at >= `floorTokens`, optionally confirms via fast Haiku JSON completion,
 * arms `pendingTopicShift` ONLY when relevance is `unrelated` or `summary_only`, and returns an optional concise context note.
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
  // Clear per-turn flags while preserving unresolved debugging protection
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
  if (config.sidecarJudge) {
    const messages = await $.session.messages().catch(() => [] as SessionMessage[])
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
  // `full_verbatim` or `recent_verbatim` must NOT arm a compaction.
  if (!verdict || (verdict.relevance !== 'unrelated' && verdict.relevance !== 'summary_only')) {
    return null
  }
  let applied = false
  await dynCells.dyn
    .update(prev => {
      // If a `busy` mark was set after this prompt arrived, do not arm `pendingTopicShift` to supersede it.
      if ((prev.busySetAt ?? 0) >= eventAt) return prev
      applied = true
      return {
        ...prev,
        pendingTopicShift: { ...verdict!, at: eventAt },
        stretchKeywords: extractStretchKeywords(promptText),
      }
    })
    .catch(() => undefined)

  if (!applied) return null
  const boundaryCutoff = cache.isExpiringSoon ? thresholds.coldBoundaryTokens : thresholds.warmBoundaryTokens
  const topicShiftCutoff = verdict.relevance === 'unrelated' ? thresholds.floorTokens : boundaryCutoff
  if ((tokens ?? 0) >= topicShiftCutoff) {
    return `compact-timing: detected a topic shift (${verdict.relevance}: ${verdict.reason || 'new task'}) at ${thousands(tokens ?? 0)} tokens. This conversation is marked for compaction at turn end.`
  }
  return `compact-timing: detected a topic shift (${verdict.relevance}: ${verdict.reason || 'new task'}) at ${thousands(tokens ?? 0)} tokens. Below the ${thousands(topicShiftCutoff)} compaction threshold, so nothing will compact unless this turn reaches it.`
}

/** Why a dynamic compaction without listed user steps makes a summary, for the message added after it. */
const forcedSummary = (reason: string) =>
  isManualBoundary(reason) ? 'the mark did not list the open user steps' : `the plugin chose this point itself (${reason})`

/** Runs the plugin's own `/compact` for a dynamic decision, then resumes when the mark asked for it. */
async function executeDynamicCompact(
  $: EngineInterface,
  cells: TurnCells,
  plugin: string,
  opts: {
    effectiveMark: Mark | null
    tokens: number
    usage: SessionUsage
    reason: string
    resume: boolean
    forceSummary: boolean
    hasNewPrompt: () => boolean
    pointerStep?: PointerStep
  },
): Promise<void> {
  const isResumeShown = opts.resume && !(await isAgentOrigin($, cells))
  // A forced summary gets the pointer's parts too: they are added after it.
  const forced = opts.forceSummary ? forcedSummary(opts.reason) : undefined
  const isPrepared = opts.pointerStep ? await opts.pointerStep.prepare(opts.effectiveMark, opts.tokens, opts.usage, forced) : false
  let outcome: OwnCompact = null
  try {
    await cells.ownCompact.update((): OwnCompact => null)
    // `/compact` would run after the new prompt's turn, or take the prompt with it.
    if (opts.hasNewPrompt()) return
    $.ui.toast(`${plugin}: compacting at ${thousands(opts.tokens)} tokens (${opts.reason})${isResumeShown ? ', then resuming' : ''}`)
    await $.command.run({ command: 'compact', args: dynamicCompactArgs(opts.effectiveMark, opts.tokens, opts.reason) })
  } finally {
    await cells.ownCompact
      .update(previous => {
        outcome = previous
        return null
      })
      .catch(() => undefined)
    if (opts.pointerStep) await opts.pointerStep.clear().catch(() => undefined)
  }
  const failure = ownCompactFailure(outcome)
  if (failure !== null) {
    report($, `${plugin}: ${failure}`)
    return
  }
  const settled = outcome as OwnCompact
  const isPointer = typeof settled === 'object' && settled?.isPointer === true
  const summaryWhy = typeof settled === 'object' ? settled?.summaryReason : undefined
  if (opts.pointerStep && summaryWhy) $.ui.log(`${plugin}: pointer mode made a summary and added the pointer's parts after it, because ${summaryWhy}`)
  else if (opts.pointerStep && isPrepared && !isPointer) $.ui.log(`${plugin}: pointer mode fell back to a summary for this compaction`)
  if (!opts.resume || opts.hasNewPrompt()) return
  if (await isAgentOrigin($, cells)) {
    $.ui.log(`${plugin}: no resume, since the request came from another agent, which takes the end of the turn as the answer`)
    return
  }
  let count = 0
  // A new prompt set the count back to 0 and goes on with its own request, so it is not counted up again.
  await cells.resumes.update(previous => (opts.hasNewPrompt() ? previous : (count = previous + 1)))
  if (opts.hasNewPrompt()) return
  if (count > maxResumes) {
    report($, `${plugin}: stopped after ${maxResumes} automatic resumes in a row; type "continue" to go on`)
    return
  }
  void $.prompt.submit({ text: resumePrompt(opts.effectiveMark?.focus ?? '', isPointer) }).catch(error =>
    report($, `${plugin}: resume prompt failed (${error instanceof Error ? error.message : String(error)})`),
  )
}

/**
 * Dynamic end-of-turn controller: replaces fixed-threshold `compactAtTurnEnd` when `dynamicMode` is on.
 * `hasNewPrompt` says whether a prompt arrived since the turn ended: its turn decides then, with its own state.
 */
export async function compactDynamicAtTurnEnd(
  $: EngineInterface,
  cells: TurnCells,
  dynCells: DynamicCells,
  plugin: string,
  limits: Limits,
  isAborted: boolean,
  config: DynamicConfig,
  hasNewPrompt: () => boolean,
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
        dyn = applyJudgeToState(dyn, judge, tokens ?? 0, now)
      }
    }

    if (hasNewPrompt()) {
      // The finished turn's `boundary` mark ends with it; a mark the new turn set stays.
      const ended = JSON.stringify(currentMark)
      if (currentMark?.state === 'boundary') await cells.mark.update(previous => (JSON.stringify(previous) === ended ? null : previous))
      return
    }

    let decision = dynamicTurnDecision({
      currentMark,
      state: dyn,
      tokens,
      isAborted,
      thresholds,
      cache,
      judge,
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
        })
      }
      return decision.nextMark
    })

    // Update dynamic tracker for next turn (keywords from last reply + activity timestamp).
    const lastMsgs = decision.action === 'none' ? cachedMessages ?? (await $.session.messages().catch(() => [] as SessionMessage[])) : []
    const replyKws = lastMsgs.length > 0 ? extractStretchKeywords(lastReply(lastMsgs).slice(-800), 12) : []
    await dynCells.dyn
      .update(prev => hasNewPrompt() ? prev : ({
        ...prev,
        ...(judge ? { lastJudgeAt: dyn.lastJudgeAt, lastJudgeTokens: dyn.lastJudgeTokens, phase: dyn.phase } : {}),
        stretchKeywords: mergeKeywords(prev.stretchKeywords, replyKws),
        lastActivityAt: now,
        commitInTurn: false,
        pendingTopicShift: null,
      }))
      .catch(() => undefined)

    // A new prompt also saves the handoff call and the git reads, since `/compact` would be dropped anyway.
    if (decision.action === 'none' || tokens === undefined || !usage || hasNewPrompt()) return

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

    await executeDynamicCompact($, cells, plugin, {
      effectiveMark,
      tokens,
      usage,
      reason: decision.reason,
      resume: decision.resume,
      forceSummary,
      hasNewPrompt,
      pointerStep,
    })
  } catch (error) {
    report($, `${plugin}: dynamic end of turn failed (${error instanceof Error ? error.message : String(error)})`)
  }
}
