import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'

import {
  applyJudgeToState,
  dynamicCompactArgs,
  dynamicTurnDecision,
  effectiveThresholds,
  emptyDynamicState,
  extractStretchKeywords,
  forkJudgeSchema,
  hasToolResultBloat,
  isDryRunCommit,
  isReadOnlyShellCommand,
  keywordOverlap,
  mergeKeywords,
  parseForkJudgeVerdict,
  parseTopicShiftVerdict,
  readCacheStatus,
  restoredDynamicState,
  runForkHandoff,
  safeSplitIndex,
  shouldIdlePreCompact,
  shouldRunTurnJudge,
  shouldSynthesizeForkFocus,
  topicShiftCandidate,
  topicShiftSchema,
  type CacheStatus,
  type DynamicState,
} from '../hooks/register'

const limits = { boundaryTokens: 200_000, softTokens: 300_000 }
const startedAt = Date.UTC(2026, 11, 1, 8, 0)
const transcript = '/home/user/.claude/projects/repo/dyn.jsonl'

const warmCache: CacheStatus = { isWarm: true, remainingMs: 1_800_000, isExpiringSoon: false, ttlMs: 3_600_000 }
const coldCache: CacheStatus = { isWarm: false, remainingMs: 0, isExpiringSoon: true, ttlMs: 3_600_000 }
const expiringCache: CacheStatus = { isWarm: true, remainingMs: 90_000, isExpiringSoon: true, ttlMs: 3_600_000 }

const msg = (role: 'user' | 'assistant', text: string, handle?: string, extra?: Partial<SessionMessage>): SessionMessage => ({
  role,
  text,
  toolUses: [],
  ...(handle ? { handle } : {}),
  ...extra,
})

// --- Pure unit tests ---

test('effectiveThresholds adapts to 200k, 400k, and tool-bloat windows while staying bounded by user limits', () => {
  const t400 = effectiveThresholds(limits, { autoCompactThreshold: 400_000 })
  expect(t400.floorTokens).toBe(120_000)
  expect(t400.coldBoundaryTokens).toBe(180_000)
  expect(t400.warmBoundaryTokens).toBe(200_000)
  expect(t400.partialTriggerTokens).toBe(240_000)
  expect(t400.nudgeTokens).toBe(280_000)
  expect(t400.softTokens).toBe(300_000)
  expect(t400.minDeadTokens).toBe(72_000)
  expect(t400.isToolBloat).toBe(false)

  // Smaller 200k model window compresses thresholds proportionally while preserving ordering.
  const t200 = effectiveThresholds(limits, { window: 200_000 })
  expect(t200.ceiling).toBe(160_000)
  expect(t200.floorTokens).toBeLessThan(t200.coldBoundaryTokens)
  expect(t200.coldBoundaryTokens).toBeLessThan(t200.warmBoundaryTokens)
  expect(t200.warmBoundaryTokens).toBeLessThan(t400.warmBoundaryTokens)
  expect(t200.softTokens).toBeLessThan(t400.softTokens)

  // High tool-result bloat (>55% of message tokens) lowers boundary/partial thresholds by 10%.
  const bloated = effectiveThresholds(limits, {
    autoCompactThreshold: 400_000,
    breakdown: {
      autoCompactThreshold: 400_000,
      messageBreakdown: {
        toolCallTokens: 5_000,
        toolResultTokens: 90_000,
        assistantMessageTokens: 15_000,
        userMessageTokens: 2_000,
        attachmentTokens: 0,
        redirectedContextTokens: 0,
        unattributedTokens: 0,
        toolCallsByType: [],
        attachmentsByType: [],
      },
    } as never,
  })
  expect(bloated.isToolBloat).toBe(true)
  expect(bloated.coldBoundaryTokens).toBe(162_000)
  expect(bloated.warmBoundaryTokens).toBe(180_000)
  expect(bloated.partialTriggerTokens).toBe(216_000)
  expect(bloated.nudgeTokens).toBe(252_000)
  expect(hasToolResultBloat(undefined)).toBe(false)

  // Verify ordering and reachable minDeadTokens across 500k, 1M, custom limits, and bloated 200k windows.
  const checkLadder = (t: ReturnType<typeof effectiveThresholds>) => {
    expect(t.floorTokens).toBeLessThanOrEqual(t.coldBoundaryTokens)
    expect(t.coldBoundaryTokens).toBeLessThanOrEqual(t.warmBoundaryTokens)
    expect(t.warmBoundaryTokens).toBeLessThanOrEqual(t.partialTriggerTokens)
    expect(t.partialTriggerTokens).toBeLessThanOrEqual(t.nudgeTokens)
    expect(t.nudgeTokens).toBeLessThanOrEqual(t.softTokens)
    expect(t.minDeadTokens).toBeLessThan(t.warmBoundaryTokens - 35_000)
  }

  const t500 = effectiveThresholds(limits, { autoCompactThreshold: 500_000 })
  checkLadder(t500)
  expect(t500.floorTokens).toBe(150_000)
  expect(t500.warmBoundaryTokens).toBe(200_000)
  expect(t500.minDeadTokens).toBe(90_000)

  const t1m = effectiveThresholds(limits, { autoCompactThreshold: 1_000_000 })
  checkLadder(t1m)
  expect(t1m.warmBoundaryTokens).toBe(200_000)
  expect(t1m.minDeadTokens).toBe(99_000)
  // On a 1M ceiling with default 200k boundary, a split recorded below 200k (~155k dead) must still be trimmable during debugging!
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, recentFailure: true, lastSplit: { messageIndex: 6, tokensAtSplit: 155_000, kind: 'commit', summary: 'Task 1', at: 1 } },
      tokens: 320_000,
      isAborted: false,
      thresholds: t1m,
      cache: warmCache,
      judge: null,
      partialCompact: true,
    }),
  ).toMatchObject({ action: 'compact_partial', splitMessageIndex: 6 })

  const tCustom120 = effectiveThresholds({ boundaryTokens: 120_000, softTokens: 200_000 }, { autoCompactThreshold: 400_000 })
  checkLadder(tCustom120)
  expect(tCustom120.warmBoundaryTokens).toBe(120_000)
  expect(tCustom120.softTokens).toBe(200_000)

  const tCustom50 = effectiveThresholds({ boundaryTokens: 50_000, softTokens: 80_000 }, { autoCompactThreshold: 400_000 })
  checkLadder(tCustom50)
  expect(tCustom50.floorTokens).toBe(50_000)
  expect(tCustom50.softTokens).toBe(80_000)

  const bloated200 = effectiveThresholds(limits, {
    window: 200_000,
    breakdown: {
      messageBreakdown: {
        toolCallTokens: 5_000,
        toolResultTokens: 60_000,
        assistantMessageTokens: 10_000,
        userMessageTokens: 2_000,
        attachmentTokens: 0,
        redirectedContextTokens: 0,
        unattributedTokens: 0,
        toolCallsByType: [],
        attachmentsByType: [],
      },
    } as never,
  })
  checkLadder(bloated200)
  expect(bloated200.isToolBloat).toBe(true)
  expect(bloated200.warmBoundaryTokens).toBeLessThan(t200.warmBoundaryTokens)
})

test('readCacheStatus tells warm, expiring-soon, and cold caches apart', () => {
  const now = 1_000_000
  expect(readCacheStatus(undefined, now)).toEqual({ isWarm: true, remainingMs: undefined, isExpiringSoon: false, ttlMs: 300_000 })
  expect(readCacheStatus({ isWarm: true, ttl: '1h', expiresAt: now + 600_000 }, now)).toEqual({
    isWarm: true,
    remainingMs: 600_000,
    isExpiringSoon: false,
    ttlMs: 3_600_000,
  })
  expect(readCacheStatus({ isWarm: true, ttl: '1h', expiresAt: now + 120_000 }, now)).toEqual({
    isWarm: true,
    remainingMs: 120_000,
    isExpiringSoon: true,
    ttlMs: 3_600_000,
  })
  expect(readCacheStatus({ isWarm: false, ttl: '5m', expiresAt: now - 10_000 }, now)).toEqual({
    isWarm: false,
    remainingMs: 0,
    isExpiringSoon: true,
    ttlMs: 300_000,
  })
})

test('topicShiftCandidate pre-filters short/same-topic prompts and catches explicit switches and low-overlap shifts', () => {
  const thresholds = effectiveThresholds(limits, { autoCompactThreshold: 400_000 })
  const now = 1_000_000_000
  const state: DynamicState = {
    ...emptyDynamicState,
    stretchKeywords: extractStretchKeywords('parser lexer tokenizer ast grammar'),
    lastActivityAt: now - 60_000,
  }
  // Below floor: never scores.
  expect(topicShiftCandidate('Now let us switch to Discord channels', state, 50_000, thresholds, now, warmCache).shouldScore).toBe(false)
  // Same topic: skips scoring.
  expect(topicShiftCandidate('Fix the parser tokenizer edge case', state, 150_000, thresholds, now, warmCache).shouldScore).toBe(false)
  // Explicit switch phrase: deterministic shift.
  expect(topicShiftCandidate('Now let us switch to deploying nginx', state, 120_000, thresholds, now, warmCache)).toMatchObject({
    shouldScore: true,
    deterministicShift: true,
  })
  // Low overlap on warm cache: candidate for Haiku scorer.
  expect(topicShiftCandidate('Inspect postgres vacuum metrics on staging', state, 120_000, thresholds, now, warmCache)).toMatchObject({
    shouldScore: true,
    deterministicShift: false,
  })
  // Low overlap after 35m idle: deterministic shift at/above floor (120k).
  expect(topicShiftCandidate('Inspect postgres vacuum metrics', { ...state, lastActivityAt: now - 35 * 60_000 }, 125_000, thresholds, now, warmCache)).toMatchObject({
    shouldScore: true,
    deterministicShift: true,
  })
  expect(Math.abs(keywordOverlap(['alpha', 'beta'], ['beta', 'gamma']) - 1 / 3)).toBeLessThan(1e-6)
  expect(mergeKeywords(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c'])
})

test('verdict parsers handle plain JSON, fenced JSON, and reject malformed replies', () => {
  expect(parseTopicShiftVerdict('{"relevance":"unrelated","isNewTask":true,"reason":"new repo"}', 100)).toEqual({
    relevance: 'unrelated',
    isNewTask: true,
    reason: 'new repo',
    at: 100,
  })
  expect(parseTopicShiftVerdict('```json\n{"relevance":"summary_only","isNewTask":true,"reason":"phase 2"}\n```', 200)?.relevance).toBe('summary_only')
  expect(parseTopicShiftVerdict('{"relevance":"bogus","isNewTask":true,"reason":"x"}', 100)).toBe(null)
  expect(parseTopicShiftVerdict('not json', 100)).toBe(null)

  expect(parseForkJudgeVerdict('{"state":"task_done","keepFromLastUserTurns":0,"focus":"Done","userSteps":""}')).toEqual({
    state: 'task_done',
    keepFromLastUserTurns: 0,
    focus: 'Done',
    userSteps: '',
  })
  expect(parseForkJudgeVerdict('{"state":"mid_debugging","keepFromLastUserTurns":99,"focus":"Err","userSteps":"run test"}')).toEqual({
    state: 'mid_debugging',
    keepFromLastUserTurns: 5,
    focus: 'Err',
    userSteps: 'run test',
  })
  expect(parseForkJudgeVerdict('{"state":"unknown"}')).toBe(null)
})

test('dynamicTurnDecision protects active debugging, trims dead pre-split weight, compacts on cold cache earlier, and clears stale busy on commit/topic shift', () => {
  const thresholds = effectiveThresholds(limits, { autoCompactThreshold: 400_000 })
  const richSplit = { messageIndex: 8, tokensAtSplit: 100_000, kind: 'commit' as const, summary: 'Task A committed', at: 1 }

  // Active debugging with NO split: never full-wipes even at 300k!
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, recentFailure: true },
      tokens: 300_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
      partialCompact: true,
    }).action,
  ).toBe('none')

  // Active debugging WITH an earlier rich split: surgically partial-trims dead Task A while keeping Task B verbatim!
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, recentFailure: true, lastSplit: richSplit },
      tokens: 250_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
      partialCompact: true,
    }),
  ).toMatchObject({ action: 'compact_partial', splitMessageIndex: 8 })

  // Commit boundary compacts at coldBoundaryTokens (180k) when cache is expiring, holds off when warm until 200k.
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, commitInTurn: true },
      tokens: 185_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
      partialCompact: true,
    }).action,
  ).toBe('none')
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, commitInTurn: true },
      tokens: 185_000,
      isAborted: false,
      thresholds,
      cache: expiringCache,
      judge: null,
      partialCompact: true,
    }).action,
  ).toBe('compact_full')

  // Unrelated topic shift can still shed dead prior context from floorTokens (120k), while summary_only waits for boundaryCutoff.
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, pendingTopicShift: { relevance: 'unrelated', isNewTask: true, reason: 'new repo', at: 2 } },
      tokens: 140_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
      partialCompact: true,
    }),
  ).toMatchObject({ action: 'compact_partial', reason: 'topic-shift-keep-latest(unrelated)' })
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, pendingTopicShift: { relevance: 'summary_only', isNewTask: true, reason: 'phase 2', at: 2 } },
      tokens: 140_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
      partialCompact: true,
    }).action,
  ).toBe('none')

  // Stale forgotten `busy` mark is superseded after a commit with no failure (never left to hit autoCompactWindow).
  expect(
    dynamicTurnDecision({
      currentMark: { state: 'busy', focus: 'old bug', resume: false },
      state: { ...emptyDynamicState, commitInTurn: true, recentFailure: false },
      tokens: 210_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
      partialCompact: true,
    }),
  ).toMatchObject({ action: 'compact_full', nextMark: null })

  // Active `busy` mark WITHOUT commit/topic shift stays protected (only partial-trims dead prefix if richSplit exists).
  expect(
    dynamicTurnDecision({
      currentMark: { state: 'busy', focus: 'active bug', resume: false },
      state: emptyDynamicState,
      tokens: 300_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
      partialCompact: true,
    }),
  ).toMatchObject({ action: 'none', nextMark: { state: 'busy', focus: 'active bug', resume: false } })
})

test('safeSplitIndex snaps to a clean user turn, never splits tool_use/tool_result, and requires engine handles', () => {
  const messages: SessionMessage[] = [
    msg('user', 'Task 1: build the parser ' + 'a'.repeat(400), 'h0'),
    msg('assistant', 'Built it ' + 'b'.repeat(400), 'h1'),
    msg('user', '', 'h2', { toolResults: [{ tool_use_id: 't1', text: 'ok', isError: false }] as never }),
    msg('assistant', 'Committed ' + 'c'.repeat(200), 'h3'),
    msg('user', 'Task 2: debug the crash', 'h4'),
    msg('assistant', 'Checking stack trace', 'h5'),
  ]
  // Index 2 is a tool_result row; snaps forward to index 4 (Task 2 user turn).
  expect(safeSplitIndex(messages, { splitMessageIndex: 2 })).toBe(4)
  // Keeping last 1 user turn lands on index 4.
  expect(safeSplitIndex(messages, { keepLastUserTurns: 1 })).toBe(4)
  // Missing handle on a kept message refuses partial split (falls back to full compaction).
  const missingHandle = messages.map((m, i) => (i === 5 ? { ...m, handle: undefined } : m))
  expect(safeSplitIndex(missingHandle, { keepLastUserTurns: 1 })).toBe(null)
})

test('shouldRunTurnJudge, applyJudgeToState, shouldSynthesizeForkFocus, and shouldIdlePreCompact obey cost and safety gates', () => {
  const thresholds = effectiveThresholds(limits, { autoCompactThreshold: 400_000 })
  const now = 5_000_000
  expect(shouldRunTurnJudge(null, emptyDynamicState, 110_000, thresholds, warmCache, now)).toBe(false)
  expect(shouldRunTurnJudge({ state: 'boundary', focus: '', resume: false }, emptyDynamicState, 150_000, thresholds, warmCache, now)).toBe(false)
  expect(shouldRunTurnJudge(null, { ...emptyDynamicState, commitInTurn: true }, 150_000, thresholds, warmCache, now)).toBe(false)
  expect(shouldRunTurnJudge(null, emptyDynamicState, 130_000, thresholds, warmCache, now)).toBe(true)
  // Cooldown suppresses repeated judging on small growth.
  expect(shouldRunTurnJudge(null, { ...emptyDynamicState, lastJudgeAt: now - 30_000, lastJudgeTokens: 130_000 }, 135_000, thresholds, warmCache, now)).toBe(false)

  const afterJudge = applyJudgeToState(emptyDynamicState, { state: 'task_done', keepFromLastUserTurns: 0, focus: 'Finished audit', userSteps: '' }, 10, 130_000, 35_000, now)
  expect(afterJudge.lastSplit).toMatchObject({ messageIndex: 10, kind: 'judge', summary: 'Finished audit' })

  expect(shouldSynthesizeForkFocus(true, { state: 'boundary', focus: 'short', resume: false }, warmCache, true, true)).toBe(true)
  expect(shouldSynthesizeForkFocus(true, { state: 'boundary', focus: 'x'.repeat(240), resume: false }, coldCache, true, false)).toBe(true)
  expect(shouldSynthesizeForkFocus(true, { state: 'boundary', focus: 'x'.repeat(240), resume: false }, warmCache, true, true)).toBe(false)
  expect(shouldSynthesizeForkFocus(true, { state: 'boundary', focus: 'short', resume: false }, warmCache, false, false)).toBe(false)

  // Idle pre-compaction: never runs for delegated agents, below coldBoundaryTokens, or on unmarked mid-task below partialTriggerTokens.
  expect(shouldIdlePreCompact({ currentMark: null, state: emptyDynamicState, tokens: 250_000, thresholds, isFromAgent: true, partialCompact: true }).compact).toBe(false)
  expect(shouldIdlePreCompact({ currentMark: null, state: emptyDynamicState, tokens: 170_000, thresholds, isFromAgent: false, partialCompact: true }).compact).toBe(false)
  expect(shouldIdlePreCompact({ currentMark: null, state: emptyDynamicState, tokens: 210_000, thresholds, isFromAgent: false, partialCompact: true }).compact).toBe(false)
  expect(shouldIdlePreCompact({ currentMark: null, state: { ...emptyDynamicState, phase: 'boundary' }, tokens: 185_000, thresholds, isFromAgent: false, partialCompact: true })).toMatchObject({
    compact: true,
    partial: false,
    reason: 'idle-cache-expiry-boundary',
  })
  expect(shouldIdlePreCompact({ currentMark: null, state: emptyDynamicState, tokens: 250_000, thresholds, isFromAgent: false, partialCompact: true })).toMatchObject({
    compact: true,
    partial: true,
    keepLastUserTurns: 1,
  })
})

test('restoredDynamicState sanitizes corrupt restored values and drops turn-ephemeral fields', () => {
  expect(restoredDynamicState(null)).toEqual(emptyDynamicState)
  expect(restoredDynamicState('bad')).toEqual(emptyDynamicState)
  const restored = restoredDynamicState({
    phase: 'debugging',
    recentFailure: true,
    lastSplit: { messageIndex: 6, tokensAtSplit: 90_000, kind: 'commit', summary: 'Fix', at: 123 },
    stretchKeywords: ['alpha', 42, 'beta'],
    pendingTopicShift: { relevance: 'unrelated', isNewTask: true, reason: 'stale', at: 1 },
    commitInTurn: true,
    turnsSinceCompact: 3,
  })
  expect(restored.phase).toBe('debugging')
  expect(restored.recentFailure).toBe(true)
  expect(restored.lastSplit?.messageIndex).toBe(6)
  expect(restored.stretchKeywords).toEqual(['alpha', 'beta'])
  expect(restored.pendingTopicShift).toBe(null)
  expect(restored.commitInTurn).toBe(false)
  expect(restored.turnsSinceCompact).toBe(3)
})

// --- Hook integration tests (with dynamicMode: true) ---

function dynamicWorld(
  on: On,
  $: Engine,
  opts: {
    tokens: number
    messages: SessionMessage[]
    messagesFn?: () => SessionMessage[] | Promise<SessionMessage[]>
    promptCache?: { isWarm: boolean; ttl: '5m' | '1h'; expiresAt?: number } | (() => { isWarm: boolean; ttl: '5m' | '1h'; expiresAt?: number } | undefined)
    haikuReply?: string
    haikuReplies?: string[]
    haikuRouter?: (prompt: string) => string | undefined
    forkReply?: string
    env?: Record<string, string | undefined>
    failEnvGet?: boolean
    summaryTokensAfter?: number
  },
) {
  const seen = {
    compactedMessages: [] as SessionMessage[][],
    compactedResults: [] as Array<{ messages?: SessionMessage[]; skip?: string; tokensAfter?: number }>,
    summarizedInputs: [] as SessionMessage[][],
    compactArgs: [] as string[],
    submittedPrompts: [] as string[],
    haikuCalls: 0,
    haikuTimeouts: [] as Array<number | undefined>,
    forkCalls: 0,
    toasts: [] as string[],
  }
  const replyQueue = opts.haikuReplies ? [...opts.haikuReplies] : undefined
  on('tool.register', (_, e) => ({ value: { tool: `mcp__compact-timing__${e.name}` } }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-dyn-1' }) as never)
  on('session.cwd', () => ({ value: '/repo' }) as never)
  if (opts.failEnvGet) {
    on('env.get', () => ({ deny: 'env unavailable' }) as never)
  } else {
    on('env.get', (_, e) => ({ value: opts.env?.[e.name] }) as never)
  }
  on('session.usage', () => {
    const cacheVal = typeof opts.promptCache === 'function' ? opts.promptCache() : opts.promptCache
    return {
      value: {
        startedAt,
        context: {
          tokens: opts.tokens,
          window: 1_000_000,
          percent: Math.round(opts.tokens / 10_000),
          breakdown: { autoCompactThreshold: 400_000, rawMaxTokens: 400_000 },
        },
        rateLimits: [],
        ...(cacheVal ? { promptCache: cacheVal } : {}),
      },
    } as never
  })
  on('session.messages', async () => ({ value: opts.messagesFn ? await opts.messagesFn() : opts.messages }) as never)
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }) as never)
  on('ui.toast', (_, e) => {
    if (e.text) seen.toasts.push(e.text)
    return { value: undefined } as never
  })
  on('ui.log', () => ({ value: undefined }) as never)
  on('model.complete', (_, e) => {
    seen.haikuCalls++
    seen.haikuTimeouts.push((e as { timeoutMs?: number }).timeoutMs)
    const prompt = String((e as { prompt?: unknown }).prompt ?? '')
    const nextText = opts.haikuRouter ? opts.haikuRouter(prompt) : replyQueue ? replyQueue.shift() : opts.haikuReply
    return { value: nextText ? { isAnswered: true, text: nextText } : { isAnswered: false, reason: 'empty-reply' } } as never
  })
  on('model.fork', () => {
    seen.forkCalls++
    return { value: opts.forkReply ? { isAnswered: true, text: opts.forkReply } : { isAnswered: false, reason: 'nothing-to-fork' } } as never
  })
  on('command.run', async (_, e) => {
    if (e.command === 'compact') {
      seen.compactArgs.push(e.args ?? '')
      const res = (await $.session.compact({ trigger: 'manual', instructions: e.args, messages: opts.messages } as never)) as {
        messages?: SessionMessage[]
        skip?: string
        tokensAfter?: number
      }
      seen.compactedResults.push(res)
      if (res && res.skip === undefined && Array.isArray(res.messages)) {
        seen.compactedMessages.push([...res.messages])
      }
      return { text: 'Compacted' } as never
    }
    return { text: '' } as never
  })
  on('session.compact', (_, e) => {
    seen.summarizedInputs.push([...e.messages])
    return {
      messages: [{ role: 'user', text: `SUMMARY(${e.messages.length})`, toolUses: [] }],
      ...(opts.summaryTokensAfter !== undefined ? { tokensAfter: opts.summaryTokensAfter } : {}),
    } as never
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', (_, e) => ({ text: e.answer ?? '' }))
  on('prompt.submit', (_, e) => {
    seen.submittedPrompts.push(e.text)
    return { text: e.text, context: e.context, origin: e.origin } as never
  })
  on('session.measure', (_, e) => ({ changed: e.changed }) as never)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  on('classic.SessionStart', () => ({}) as never)
  on('classic.UserPromptSubmit', () => ({}) as never)
  on('tool.call', (_, e) => {
    if (e.tool === 'Bash') {
      const cmd = String((e as { command?: string }).command ?? '')
      if (cmd.includes('fail-test')) return { result: 'Exit code 1\nAssertionError: expected 2 to be 3', text: 'Exit code 1\nAssertionError: expected 2 to be 3', isError: true } as never
      if (cmd.startsWith('echo ')) return { result: cmd.slice(5), text: cmd.slice(5), isError: false } as never
      if (cmd.includes('git commit')) return { result: '[main 1234567] Fix bug\n 1 file changed', text: '[main 1234567] Fix bug\n 1 file changed', isError: false } as never
      return { result: 'ok', text: 'ok', isError: false } as never
    }
    return { result: 'ok', text: '', isError: false } as never
  })
  return seen
}

const finishTurn = ($: Engine) => $.turn.complete({ reason: 'answer', answer: 'Done.', durationMs: 1, isAborted: false, turnId: 't1' })

test('dynamic mode: auto-commits compact at warmBoundaryTokens with zero manual mark calls', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const messages = [msg('user', 'Fix parser', 'h0'), msg('assistant', 'Committed', 'h1')]
  const seen = dynamicWorld(on, $, { tokens: 210_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Fix parser"', tool_use_id: 'c1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(1)
  expect(seen.haikuCalls).toBe(0)
})

test('dynamic mode: active shell failure protects against full wipe without manual busy mark', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const messages = [msg('user', 'Debug crash', 'h0'), msg('assistant', 'Running test', 'h1')]
  const seen = dynamicWorld(on, $, { tokens: 260_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'bun test fail-test', tool_use_id: 'f1' } as never)
  await finishTurn($)
  // Protected from soft-limit full wipe because recentFailure is true and there is no earlier split!
  expect(seen.compactedMessages).toHaveLength(0)
})

test('dynamic mode: surgical partial compaction keeps Task 2 verbatim via handle and routes topic-shift, judge, and handoff cleanly', { options: { dynamicMode: true, pointerMode: true, sidecarJudge: true } }, async ($, on) => {
  const messages: SessionMessage[] = [
    msg('user', 'Task 1: build the lexer and parser ' + 'x'.repeat(500), 'h0'),
    msg('assistant', 'Built and tested parser ' + 'y'.repeat(500), 'h1'),
    msg('user', 'Check edge cases in lexer ' + 'z'.repeat(400), 'h2'),
    msg('assistant', 'All lexer tests pass ' + 'w'.repeat(400), 'h3'),
    msg('user', 'Now switch to debugging the Discord bot crash', 'h4'),
    msg('assistant', 'Inspecting stack trace from Discord gateway', 'h5'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 160_000,
    messages,
    promptCache: { isWarm: true, ttl: '1h', expiresAt: Date.now() + 1_800_000 },
    haikuRouter: prompt => {
      if (prompt.includes('relevance')) {
        return JSON.stringify({ relevance: 'unrelated', isNewTask: true, reason: 'switched from lexer to Discord bot' })
      }
      if (prompt.includes('task_done')) {
        return JSON.stringify({ state: 'active_work', keepFromLastUserTurns: 1, focus: 'Starting Discord crash investigation.', userSteps: 'Run `systemctl status bot`' })
      }
      if (prompt.includes('structured compaction handoff')) {
        return JSON.stringify({ focus: 'Lexer finished and verified. ' + 'k'.repeat(220), userSteps: 'Run `systemctl status bot`' })
      }
      return undefined
    },
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.classic.SessionStart({ source: 'startup', transcript_path: transcript })
  // Submit a topic-shift prompt
  const submitted = await $.prompt.submit({ text: 'Now switch to debugging the Discord bot crash', wait: false, origin: { kind: 'composer' } } as never)
  expect((submitted.context ?? []).join('\n')).toContain('detected a topic shift')
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(1)
  expect(seen.forkCalls).toBe(0)
  expect(seen.haikuTimeouts.every(t => typeof t === 'number' && t > 0 && t <= 6000)).toBe(true)
  // Automatic topic shift summarizes only the 4-message prefix (preserving unclipped older userSteps) and keeps [h4, h5] verbatim!
  expect(seen.summarizedInputs).toHaveLength(1)
  expect(seen.summarizedInputs[0]).toHaveLength(4)
  expect(seen.compactArgs[0]).toContain('systemctl status bot')
  const installed = seen.compactedMessages[0]!
  expect(installed[0]?.text).toContain('Compacted earlier work (4 messages; kept 2 recent messages verbatim)')
  expect(installed[0]?.text).toContain('SUMMARY(4)')
  expect(installed[1]?.text).toContain('because the plugin chose this point itself (topic-shift')
  expect(installed.slice(2).map(m => m.handle)).toEqual(['h4', 'h5'])
  expect(installed[2]?.text).toBe('Now switch to debugging the Discord bot crash')
})

test('dynamic mode: summary_only topic shift below boundaryCutoff records split without promising turn-end compaction', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const messages: SessionMessage[] = [
    msg('user', 'Task 1: parser work ' + 'x'.repeat(500), 'h0'),
    msg('assistant', 'Finished parser ' + 'y'.repeat(500), 'h1'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 145_000, // above floorTokens (120k) but below warmBoundaryTokens (200k)
    messages,
    promptCache: { isWarm: true, ttl: '1h', expiresAt: Date.now() + 1_800_000 },
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  const submitted = await $.prompt.submit({ text: 'Now let us switch to checking nginx logs', wait: false, origin: { kind: 'composer' } } as never)
  const note = (submitted.context ?? []).join('\n')
  expect(note).toContain('recorded as a split point for future partial compaction once context reaches 240k')
  expect(note).not.toContain('marked for surgical partial compaction at turn end')
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('dynamic mode: Haiku turn-end judge detects a non-commit boundary and carries userSteps into summary args', { options: { dynamicMode: true, sidecarJudge: true } }, async ($, on) => {
  const messages = [
    msg('user', 'Audit the nginx config and summarize security findings', 'h0'),
    msg('assistant', 'Here are the 3 nginx findings and recommended headers.', 'h1'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 210_000,
    messages,
    haikuReply: JSON.stringify({
      state: 'task_done',
      keepFromLastUserTurns: 0,
      focus: 'Completed nginx audit; user has the 3 findings.',
      userSteps: 'Run `sudo nginx -t && sudo systemctl reload nginx` after applying headers.',
    }),
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await finishTurn($)
  expect(seen.haikuCalls).toBe(1)
  expect(seen.compactedMessages).toHaveLength(1)
  expect(seen.compactArgs[0]).toContain('sudo nginx -t && sudo systemctl reload nginx')
})

test('dynamic mode: idle cache-expiry pre-compacts before expiry, omits stale tokensAfter, and cancels on turn.start', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Done ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2 follow-up', 'h2'),
    msg('assistant', 'Working on Task 2', 'h3'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 250_000,
    messages,
    promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 3_600_000 },
    summaryTokensAfter: 9_000,
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.measure({ changed: ['promptCache'] } as never)
  // Advance 30m: timer has not fired yet (fires at 58m = 3,480,000ms).
  await clock.advance(1_800_000)
  expect(seen.compactedMessages).toHaveLength(0)
  // Advance past 58m: idle pre-compaction fires and keeps Task 2 verbatim via handle!
  await clock.advance(1_700_000)
  expect(seen.compactedMessages).toHaveLength(1)
  expect(seen.summarizedInputs[0]).toHaveLength(2)
  expect(seen.compactedMessages[0]?.slice(-2).map(m => m.handle)).toEqual(['h2', 'h3'])
  expect(seen.compactedResults[0]?.tokensAfter).toBeUndefined()
  expect(seen.toasts.some(t => t.includes('did not run'))).toBe(false)
})

test('dynamic mode: idle pre-compaction stays off on a 5-minute prompt cache', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  // With a 5-minute TTL a fixed 2-minute lead would compact after 3 minutes idle, while the user may still be reading.
  const clock = mock.clock(on, { now: 1_000_000 })
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Done ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2 follow-up', 'h2'),
    msg('assistant', 'Working on Task 2', 'h3'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 250_000,
    messages,
    promptCache: { isWarm: true, ttl: '5m', expiresAt: 1_000_000 + 300_000 },
    summaryTokensAfter: 9_000,
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.measure({ changed: ['promptCache'] } as never)
  await clock.advance(290_000)
  expect(seen.compactedMessages).toHaveLength(0)
})

// --- Regression tests for cross-family review findings ---

test('regression: recentFailure beats manual boundary mark, and protected partial with missing handles skips instead of full-wiping', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const thresholds = effectiveThresholds(limits, { autoCompactThreshold: 400_000 })
  // Pure policy: recentFailure wins over an explicit boundary mark.
  expect(
    dynamicTurnDecision({
      currentMark: { state: 'boundary', focus: 'Done', resume: false },
      state: { ...emptyDynamicState, recentFailure: true },
      tokens: 200_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
      partialCompact: true,
    }),
  ).toMatchObject({ action: 'none', reason: 'debugging-protected' })

  // Protected debugging partial with a missing handle skips rather than falling through to full compaction!
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Committed ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2 debugging', 'h2'),
    msg('assistant', 'Failed test', undefined), // missing handle!
  ]
  const seen = dynamicWorld(on, $, { tokens: 250_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Task 1"', tool_use_id: 'c1' } as never)
  await $.tool.call({ tool: 'Bash', command: 'bun test fail-test', tool_use_id: 'f1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)
  expect(seen.compactedResults[0]?.skip).toContain('protected')
})

test('regression: safeSplitIndex rejects cuts crossed by tool_use_id and rejects missing anchorText after rewrite', () => {
  const crossed: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Running tool ' + 'b'.repeat(500), 'h1', {
      toolUses: [{ tool_use_id: 'tu-1', tool: 'Bash', input: { command: 'echo hi' } }],
    }),
    msg('user', 'Interleaved user note before tool result', 'h2'),
    msg('user', '', 'h3', { toolResults: [{ tool_use_id: 'tu-1', text: 'hi', isError: false }] }),
    msg('assistant', 'Tool finished', 'h4'),
    msg('user', 'Task 2 clean turn', 'h5'),
    msg('assistant', 'Working on Task 2', 'h6'),
  ]
  // Index 2 would orphan tool_result `tu-1` in h3; safeSplitIndex advances to index 5!
  expect(safeSplitIndex(crossed, { splitMessageIndex: 2 })).toBe(5)
  // Without any clean turn after the tool_result, safeSplitIndex refuses the split.
  expect(safeSplitIndex(crossed.slice(0, 5), { splitMessageIndex: 2 })).toBe(null)
  // Anchor verification: when the anchored message was rewritten away, returns null.
  expect(safeSplitIndex(crossed, { splitMessageIndex: 5, anchorText: 'user:something completely gone' })).toBe(null)
})

test('regression: dynamicCompactArgs preserves userSteps, and unverified automatic pointer boundary forces summary', { options: { dynamicMode: true, pointerMode: true, sidecarJudge: false } }, async ($, on) => {
  expect(dynamicCompactArgs({ state: 'boundary', focus: 'Done', userSteps: 'Run `npm run migrate`', resume: false }, 150_000)).toContain(
    'Run `npm run migrate`',
  )
  // Auto-commit in pointer mode with sidecarJudge: false has unverified userSteps -> must summarize, never pointer-only!
  const messages = [
    msg('user', 'Deploy schema change', 'h0'),
    msg('assistant', 'Committed! Please run `psql -f migrate.sql` on prod.', 'h1'),
  ]
  const seen = dynamicWorld(on, $, { tokens: 210_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.classic.SessionStart({ source: 'startup', transcript_path: transcript })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Add migration"', tool_use_id: 'c1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(1)
  expect(seen.summarizedInputs).toHaveLength(1)
  expect(seen.compactedMessages[0]?.[0]?.text).not.toContain('in pointer mode')
  // The pointer's parts come after the summary, and do not claim the model set a mark.
  const handoff = seen.compactedMessages[0]?.[1]?.text ?? ''
  expect(handoff).toContain('because the plugin chose this point itself (auto-commit-boundary)')
  expect(handoff).toContain(transcript)
  expect(handoff).toContain('Not listed: see the summary.')
  expect(handoff).toContain('trust the summary')
  expect(handoff).not.toContain('You wrote the focus')
})

test('regression: a forced summary is never replaced by the pointer alone with adaptivePointer off', { options: { dynamicMode: true, pointerMode: true, adaptivePointer: false, sidecarJudge: false } }, async ($, on) => {
  const messages = [msg('user', 'Run setup', 'h0'), msg('assistant', 'Done! Run `npm run seed`', 'h1')]
  const seen = dynamicWorld(on, $, { tokens: 210_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.classic.SessionStart({ source: 'startup', transcript_path: transcript })
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'boundary', tool_use_id: 'm1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages[0]?.[0]?.text).toContain('SUMMARY(')
  expect(seen.compactedMessages[0]?.[1]?.text).toContain(transcript)
})

test('regression: delegated T3CODE_THREAD_ID blocks idle pre-compaction even if state read fails', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Done ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2', 'h2'),
    msg('assistant', 'Done 2', 'h3'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 250_000,
    messages,
    promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 3_600_000 },
    env: { T3CODE_THREAD_ID: 'thread:delegated-task:abc123' },
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.measure({ changed: ['promptCache'] } as never)
  await clock.advance(3_550_000)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression: concurrent idle timer arms and mid-flight turn.start never leak or fire stale compactions', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Done ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2', 'h2'),
    msg('assistant', 'Done 2', 'h3'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 250_000,
    messages,
    promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 3_600_000 },
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  // Two concurrent session.measure arms followed by turn.start: both must be invalidated.
  await Promise.all([
    $.session.measure({ changed: ['promptCache'] } as never),
    $.session.measure({ changed: ['promptCache'] } as never),
  ])
  await $.turn.start({ turnId: 't-new' } as never)
  await clock.advance(3_600_000)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression: read-only shell commands never clear recentFailure, and echo git commit under busy never creates a commit boundary', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  expect(isReadOnlyShellCommand('git status && ls -la')).toBe(true)
  expect(isReadOnlyShellCommand('bun test')).toBe(false)
  expect(isReadOnlyShellCommand('git status && rm -rf tmp')).toBe(false)

  const messages = [msg('user', 'Debug crash', 'h0'), msg('assistant', 'Checking', 'h1')]
  const seen = dynamicWorld(on, $, { tokens: 260_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'bun test fail-test', tool_use_id: 'f1' } as never)
  // Running `git status` and `ls` while debugging must NOT clear debugging protection!
  await $.tool.call({ tool: 'Bash', command: 'git status', tool_use_id: 'r1' } as never)
  await $.tool.call({ tool: 'Bash', command: 'ls -la', tool_use_id: 'r2' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)

  // Under a busy mark, `echo "git commit -m fake"` must NOT supersede busy or trigger an automatic commit boundary!
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'busy', focus: 'active investigation', tool_use_id: 'm1' } as never)
  await $.tool.call({ tool: 'Bash', command: 'echo "git commit -m fake"', tool_use_id: 'e1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression: stale boundary phase resets on turn.start, full_verbatim never splits, and external compaction clears lastSplit', { options: { dynamicMode: true, sidecarJudge: true } }, async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Committed ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2: inspect parser', 'h2'),
    msg('assistant', 'Reading parser', 'h3'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 185_000, // between coldBoundaryTokens (180k) and warmBoundaryTokens (200k)
    messages,
    promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 3_600_000 },
    haikuReply: JSON.stringify({ relevance: 'full_verbatim', isNewTask: true, reason: 'needs full earlier context' }),
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  // Turn 1: commit below warmBoundaryTokens sets phase='boundary' and records lastSplit.
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Task 1"', tool_use_id: 'c1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)

  // External manual compaction clears lastSplit so stale indices cannot survive.
  await $.session.compact({ trigger: 'manual', instructions: '', messages } as never)

  // Turn 2 starts: resets phase='working'; full_verbatim prompt creates NO split.
  await $.turn.start({ turnId: 't2' } as never)
  const sub = await $.prompt.submit({ text: 'Now let us switch to inspecting the parser output carefully', wait: false, origin: { kind: 'composer' } } as never)
  expect((sub.context ?? []).join('\n')).not.toContain('detected a topic shift')
  await finishTurn($)
  // Advance past cache expiry: at 185k (< partialTriggerTokens 240k), with phase='working' and lastSplit=null,
  // idle pre-compaction must NOT full-wipe active work!
  await clock.advance(3_550_000)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression (re-review #1): turn.start during suspended pendingPartial write and prompt.submit both abort idle compaction', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Done ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2', 'h2'),
    msg('assistant', 'Working', 'h3'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 250_000,
    messages,
    promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 3_600_000 },
  })
  let paused = false
  const gate: { release?: () => void; notifyHit?: () => void } = {}
  const hitWriteReady = new Promise<void>(resolve => {
    gate.notifyHit = resolve
  })
  let hitWrite = false
  on('state.set', { plugin: 'compact-timing' }, async (_, e, next) => {
    if (!paused && e.key === 'pendingPartial' && e.value !== null) {
      paused = true
      hitWrite = true
      gate.notifyHit?.()
      await new Promise<void>(resolve => {
        gate.release = resolve
      })
    }
    return next(e)
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.measure({ changed: ['promptCache'] } as never)
  const advancePromise = clock.advance(3_500_000)
  // Wait for the idle callback to pause on pendingPartial write, then start a new turn and release the write.
  await hitWriteReady
  expect(hitWrite).toBe(true)
  await $.turn.start({ turnId: 't-interrupt' } as never)
  gate.release?.()
  await advancePromise
  expect(seen.compactedMessages).toHaveLength(0)

  // Separately, prompt.submit cancels an armed idle timer immediately before turn.start even runs.
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1, isAborted: false, turnId: 't-interrupt' })
  await $.prompt.submit({ text: 'Continue with step 2', wait: false, origin: { kind: 'composer' } } as never)
  await clock.advance(3_550_000)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression (re-review #2 & polish): judge mid_debugging/waiting_external protect idle compaction, external manual compact preserves debugging, and cold cache skips idle', { options: { dynamicMode: true, sidecarJudge: true } }, async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const messages: SessionMessage[] = [
    msg('user', 'Debug single-turn crash', 'h0'),
    msg('assistant', 'Tracing segfault in allocator', 'h1'),
  ]
  let cacheWarm = true
  const seen = dynamicWorld(on, $, {
    tokens: 250_000,
    messages,
    promptCache: () => ({ isWarm: cacheWarm, ttl: '1h', expiresAt: 1_000_000 + 3_600_000 }),
    haikuReply: JSON.stringify({ state: 'mid_debugging', keepFromLastUserTurns: 1, focus: 'Tracing segfault', userSteps: '' }),
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)
  // Advance to idle pre-compact window: judge's persisted debugging phase MUST protect this single-turn session!
  await clock.advance(3_500_000)
  expect(seen.compactedMessages).toHaveLength(0)

  // External manual `/compact` clears split but preserves unresolved deterministic failure protection.
  await $.tool.call({ tool: 'Bash', command: 'bun test fail-test', tool_use_id: 'f1' } as never)
  await $.session.compact({ trigger: 'manual', instructions: '', messages } as never)
  // Even if tokens hit 260k, unresolved failure protection still holds after external manual compaction!
  const thresholds = effectiveThresholds(limits, { autoCompactThreshold: 400_000 })
  expect(
    shouldIdlePreCompact({
      currentMark: null,
      state: { ...emptyDynamicState, phase: 'waiting' },
      tokens: 140_000,
      thresholds,
      isFromAgent: false,
      partialCompact: true,
    }).compact,
  ).toBe(false)

  // Cold cache on fresh read skips idle pre-compaction even when unprotected.
  cacheWarm = false
  await $.tool.call({ tool: 'Bash', command: 'bun test', tool_use_id: 'pass1' } as never)
  await $.session.measure({ changed: ['promptCache'] } as never)
  await clock.advance(3_500_000)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression (re-review #3): earlier confirmed commit or topic shift never cancels a busy mark set after it', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const messages = [
    msg('user', 'Commit step 1 then start tricky debugging', 'h0'),
    msg('assistant', 'Committed, now marking busy for deep trace', 'h1'),
  ]
  const seen = dynamicWorld(on, $, { tokens: 160_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Step 1"', tool_use_id: 'c1' } as never)
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'busy', focus: 'deep race trace', tool_use_id: 'm1' } as never)
  await finishTurn($)
  // The fresh busy mark set AFTER the commit MUST survive and block full compaction!
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression (re-review #4): protected safeSplitIndex never advances past finished prefix, and unreadable pendingPartial skips', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  // Pure splitter: crossed tool_use_id across split=2 with skipOnMissingSplit=true MUST return null (never advance to index 5 and wipe active debugging!)
  const crossed: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Running tool ' + 'b'.repeat(500), 'h1', {
      toolUses: [{ tool_use_id: 'tu-1', tool: 'Bash', input: { command: 'echo hi' } }],
    }),
    msg('user', 'Active debugging trace', 'h2'),
    msg('user', '', 'h3', { toolResults: [{ tool_use_id: 'tu-1', text: 'hi', isError: false }] }),
    msg('assistant', 'Exact failure details', 'h4'),
    msg('user', 'Follow up', 'h5'),
    msg('assistant', 'More trace', 'h6'),
  ]
  expect(safeSplitIndex(crossed, { splitMessageIndex: 2, skipOnMissingSplit: true, anchorText: 'assistant:Running tool ' + 'b'.repeat(57) })).toBe(null)
  // Protected split without an anchor MUST be rejected even on a clean transcript.
  const clean: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Done 1 ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2', 'h2'),
    msg('assistant', 'Active debug', 'h3'),
  ]
  expect(safeSplitIndex(clean, { splitMessageIndex: 2, skipOnMissingSplit: true })).toBe(null)
  expect(safeSplitIndex(clean, { splitMessageIndex: 2, skipOnMissingSplit: true, anchorText: 'assistant:Done 1 ' + 'b'.repeat(73) })).toBe(2)

  // Unreadable `pendingPartial` on an owned compaction must skip instead of falling through to full summary!
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Done ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2 debug', 'h2'),
    msg('assistant', 'Failure trace', 'h3'),
  ]
  const seen = dynamicWorld(on, $, { tokens: 180_000, messages })
  on('state.get', { plugin: 'compact-timing' }, (_, e, next) => {
    if (e.key === 'pendingPartial') return { deny: 'storage error' } as never
    return next(e)
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  // Simulate an owned manual compaction whose pendingPartial read is denied (no in-flight spec in memory).
  await $.command.run({ command: 'compact', args: '', origin: { kind: 'plugin', name: 'compact-timing' } } as never)
  expect(seen.compactedResults[0]?.skip).toContain('could not read pending partial')
  expect(seen.summarizedInputs).toHaveLength(0)
})

test('regression (re-review #5): omitted userSteps forces summary in dynamic pointer mode, explicit userSteps allows pointer, and debugging/soft carry judge userSteps', { options: { dynamicMode: true, pointerMode: true, sidecarJudge: false } }, async ($, on) => {
  // Pure policy: debugging-partial and dynamic-soft carry judge.userSteps, and manual boundary without userSteps is unverified.
  const thresholds = effectiveThresholds(limits, { autoCompactThreshold: 400_000 })
  const richSplit = { messageIndex: 4, tokensAtSplit: 100_000, kind: 'commit' as const, summary: 'Done', at: 1 }
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, recentFailure: true, lastSplit: richSplit },
      tokens: 250_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: { state: 'mid_debugging', keepFromLastUserTurns: 1, focus: 'Err', userSteps: 'Run `db-migrate`' },
      partialCompact: true,
    }),
  ).toMatchObject({
    action: 'compact_partial',
    hasVerifiedUserSteps: false,
    effectiveMark: { userSteps: 'Run `db-migrate`' },
  })
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: emptyDynamicState,
      tokens: 310_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: { state: 'active_work', keepFromLastUserTurns: 0, focus: 'Working', userSteps: 'Run `kubectl apply`' },
      partialCompact: false,
    }),
  ).toMatchObject({
    action: 'compact_full',
    hasVerifiedUserSteps: false,
    effectiveMark: { userSteps: 'Run `kubectl apply`' },
  })

  // Integration: manual boundary WITHOUT userSteps forces summary; WITH explicit userSteps allows pointer-only!
  const messages = [msg('user', 'Run setup', 'h0'), msg('assistant', 'Done! Run `npm run seed`', 'h1')]
  const seen = dynamicWorld(on, $, { tokens: 210_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.classic.SessionStart({ source: 'startup', transcript_path: transcript })
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'boundary', focus: 'Completed setup. ' + 'x'.repeat(220), tool_use_id: 'm1' } as never)
  await finishTurn($)
  expect(seen.summarizedInputs).toHaveLength(1)
  expect(seen.compactedMessages[0]?.[0]?.text).toContain('SUMMARY(')
  const handoff = seen.compactedMessages[0]?.[1]?.text ?? ''
  expect(handoff).toContain('because the mark did not list the open user steps')
  expect(handoff).toContain('Completed setup. ' + 'x'.repeat(220))
  expect(handoff).toContain('Not listed: see the summary.')

  await $.tool.call({
    tool: 'mcp__compact-timing__mark',
    state: 'boundary',
    focus: 'Completed setup. ' + 'x'.repeat(220),
    userSteps: 'Run `npm run seed`',
    tool_use_id: 'm2',
  } as never)
  await finishTurn($)
  expect(seen.summarizedInputs).toHaveLength(1) // no new summary call: pointer-only ran!
  expect(seen.compactedMessages[1]?.[0]?.text).toContain('in pointer mode')
  expect(seen.compactedMessages[1]?.[0]?.text).toContain('Run `npm run seed`')
})

test('regression (re-review #6 & #7): git -C status / PowerShell inspection stay read-only, and rejected env.get fails closed on resume & idle', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  expect(isReadOnlyShellCommand('git -C /tmp status')).toBe(true)
  expect(isReadOnlyShellCommand('git --no-pager -C /repo log -n 5 | head -n 3')).toBe(true)
  expect(isReadOnlyShellCommand('Get-ChildItem | Select-String error')).toBe(true)
  expect(isReadOnlyShellCommand('echo hi > out.txt')).toBe(false)

  const clock = mock.clock(on, { now: 1_000_000 })
  const messages = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Done ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2', 'h2'),
    msg('assistant', 'Done 2', 'h3'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 250_000,
    messages,
    promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 3_600_000 },
    failEnvGet: true,
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  // Manual boundary with resume=true when env.get rejects MUST NOT auto-resume!
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'boundary', focus: 'Next step', resume: true, tool_use_id: 'm1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(1)
  expect(seen.submittedPrompts).toHaveLength(0)

  // Idle timer when env.get rejects MUST NOT fire!
  await $.session.measure({ changed: ['promptCache'] } as never)
  await clock.advance(3_550_000)
  expect(seen.compactedMessages).toHaveLength(1)
})

test('regression (final re-review #1): pausing first state read in prompt.submit still blocks idle compaction synchronously', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Done ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2', 'h2'),
    msg('assistant', 'Working', 'h3'),
  ]
  const seen = dynamicWorld(on, $, {
    tokens: 250_000,
    messages,
    promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 3_600_000 },
  })
  const gate: { release?: () => void; hit?: () => void } = {}
  const pausedAtRead = new Promise<void>(r => {
    gate.hit = r
  })
  let intercepted = false
  on('state.get', { plugin: 'compact-timing' }, async (_, e, next) => {
    if (!intercepted && e.key === 'resumes') {
      intercepted = true
      gate.hit?.()
      await new Promise<void>(r => {
        gate.release = r
      })
    }
    return next(e)
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.measure({ changed: ['promptCache'] } as never)
  const submitPromise = $.prompt.submit({ text: 'Continue investigating', wait: false, origin: { kind: 'composer' } } as never)
  await pausedAtRead
  await clock.advance(3_550_000)
  gate.release?.()
  await submitPromise
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression (final re-review #2): unreadable ownCompact during protected partial still runs prefix partial via dispatch ownership', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const task1 = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Committed ' + 'b'.repeat(500), 'h1'),
  ]
  const allMessages = [
    ...task1,
    msg('user', 'Task 2 debug', 'h2'),
    msg('assistant', 'Exact failure trace', 'h3'),
  ]
  let currentMessages = task1
  const seen = dynamicWorld(on, $, { tokens: 250_000, messages: allMessages, messagesFn: () => currentMessages })
  let blockOwnRead = false
  on('state.set', { plugin: 'compact-timing' }, (_, e, next) => {
    if (e.key === 'pendingPartial' && e.value !== null) blockOwnRead = true
    return next(e)
  })
  on('state.get', { plugin: 'compact-timing' }, (_, e, next) => {
    if (blockOwnRead && e.key === 'ownCompact') return { deny: 'read denied' } as never
    return next(e)
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Task 1"', tool_use_id: 'c1' } as never)
  currentMessages = allMessages
  await $.tool.call({ tool: 'Bash', command: 'bun test fail-test', tool_use_id: 'f1' } as never)
  await finishTurn($)
  // Even with `ownCompact` read denied, dispatch-scoped ownership ran the 2-message partial (NOT a 4-message full wipe)!
  expect(seen.summarizedInputs).toHaveLength(1)
  expect(seen.summarizedInputs[0]).toHaveLength(2)
  expect(seen.compactedMessages[0]?.slice(-2).map(m => m.handle)).toEqual(['h2', 'h3'])
})

test('regression (final re-review #3, #4, #6, #7): judge never moves split past failure, delayed commit/topic never erases newer busy, manual compact keeps waiting, shell inspection handles quoted git/cd/2>', { options: { dynamicMode: true, sidecarJudge: true } }, async ($, on) => {
  // #3: judge milestone_saved while recentFailure is open preserves prior split and debugging phase.
  const priorSplit = { messageIndex: 2, tokensAtSplit: 90_000, kind: 'commit' as const, summary: 'Task 1', at: 10, anchorText: 'assistant:Done' }
  const afterJudge = applyJudgeToState(
    { ...emptyDynamicState, recentFailure: true, phase: 'debugging', lastSplit: priorSplit },
    { state: 'milestone_saved', keepFromLastUserTurns: 1, focus: 'Milestone', userSteps: '' },
    8,
    180_000,
    35_000,
    50,
    'assistant:Failed',
  )
  expect(afterJudge.phase).toBe('debugging')
  expect(afterJudge.lastSplit).toEqual(priorSplit)

  // #7: quoted git -C, cd && git status, and numbered output redirections
  expect(isReadOnlyShellCommand('git -C "/tmp/my repo" status')).toBe(true)
  expect(isReadOnlyShellCommand('cd /tmp && git status')).toBe(true)
  expect(isReadOnlyShellCommand('git status 2>&1')).toBe(true)
  expect(isReadOnlyShellCommand('git status 2>status.err')).toBe(false)

  // #4: delayed commit (paused on session.messages) followed by `mark busy` MUST NOT supersede the newer `busy` mark!
  const clock = mock.clock(on, { now: 1_000_000 })
  const messages = [
    msg('user', 'Work on step 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Committed ' + 'b'.repeat(500), 'h1'),
  ]
  const commitGate: { hit?: () => void; release?: () => void } = {}
  const commitPaused = new Promise<void>(r => {
    commitGate.hit = r
  })
  let pauseOnce = true
  const seen = dynamicWorld(on, $, {
    tokens: 210_000,
    messages,
    messagesFn: async () => {
      if (pauseOnce) {
        pauseOnce = false
        commitGate.hit?.()
        await new Promise<void>(r => {
          commitGate.release = r
        })
      }
      return messages
    },
    promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 3_600_000 },
    haikuReply: JSON.stringify({ state: 'waiting_external', keepFromLastUserTurns: 0, focus: 'Waiting on CI', userSteps: '' }),
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  const commitPromise = $.tool.call({ tool: 'Bash', command: 'git commit -m "Delayed"', tool_use_id: 'c1' } as never)
  await commitPaused
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'busy', focus: 'newer busy', tool_use_id: 'm1' } as never)
  commitGate.release?.()
  await commitPromise
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)

  // #6: waiting_external survives external manual `/compact` so idle timer does not compact again.
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'boundary', focus: 'clear busy', tool_use_id: 'm2' } as never)
  await $.session.compact({ trigger: 'auto', instructions: '', messages } as never)
  await finishTurn($) // judge returns waiting_external -> phase='waiting'
  await $.session.compact({ trigger: 'manual', instructions: '', messages } as never)
  await $.session.measure({ changed: ['promptCache'] } as never)
  await clock.advance(3_550_000)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression (verification round): hook-boundary ordering, unquoted/quoted --dry-run, SHA-256 hashes, and mutating git/find commands', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  expect(isDryRunCommit('git commit --dry-run')).toBe(true)
  expect(isDryRunCommit('git commit -m Saved --dry')).toBe(true)
  expect(isDryRunCommit('git commit --dry-run --no-dry-run -m Saved')).toBe(false)
  expect(isDryRunCommit("git commit '--dry-run'")).toBe(true)
  expect(isDryRunCommit('git commit \\\n --dry-run')).toBe(true)
  expect(isDryRunCommit('git commit --dry-\\\nrun')).toBe(true)
  expect(isDryRunCommit('git commit --allow-empty -qm --dry-run')).toBe(false)
  expect(isDryRunCommit('git commit -m "Document --dry-run"')).toBe(false)
  expect(isDryRunCommit('git commit -m "fix" --dry-run')).toBe(true)
  expect(isDryRunCommit('git commit --dry-run && git commit -m "Real after preview"')).toBe(false)
  expect(isReadOnlyShellCommand("git log --grep='x > y'")).toBe(true)
  expect(isReadOnlyShellCommand('git commit --dry-run')).toBe(true)
  expect(isReadOnlyShellCommand("git commit '--dry-run'")).toBe(true)
  expect(isReadOnlyShellCommand('git status\nrm -f transient.txt')).toBe(false)
  expect(isReadOnlyShellCommand('git branch -D review-probe')).toBe(false)
  expect(isReadOnlyShellCommand('git branch new-branch')).toBe(false)
  expect(isReadOnlyShellCommand('git branch -a')).toBe(true)
  expect(isReadOnlyShellCommand('git tag --points-at HEAD')).toBe(true)
  expect(isReadOnlyShellCommand('git tag -n --list v1')).toBe(true)
  expect(isReadOnlyShellCommand('git tag -n 3 v1')).toBe(false)
  expect(isReadOnlyShellCommand('git tag -d v1.0')).toBe(false)
  expect(isReadOnlyShellCommand('git remote -v')).toBe(true)
  expect(isReadOnlyShellCommand('git remote -v set-url origin https://example.com/repo.git')).toBe(false)
  expect(isReadOnlyShellCommand("git reflog delete 'HEAD@{0}'")).toBe(false)
  expect(isReadOnlyShellCommand('git reflog -n 5')).toBe(true)
  expect(isReadOnlyShellCommand('find transient.txt -delete')).toBe(false)
  expect(isReadOnlyShellCommand('find . -name "*.ts"')).toBe(true)

  const messages = [msg('user', 'Debug failure', 'h0'), msg('assistant', 'Investigating', 'h1')]
  const seen = dynamicWorld(on, $, { tokens: 270_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'bun test fail-test', tool_use_id: 'f1' } as never)
  await $.tool.call({ tool: 'Bash', command: "git log --grep='x > y'", tool_use_id: 'r1' } as never)
  await $.tool.call({ tool: 'Bash', command: 'git commit --dry-run', tool_use_id: 'r2' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)

  // Under a busy mark, `git commit --dry-run` with a same-second reflog entry never credits a commit or clears busy!
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'busy', focus: 'stay busy', tool_use_id: 'm1' } as never)
  await $.tool.call({ tool: 'Bash', command: 'git commit --dry-run', tool_use_id: 'd1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression (verification round): Bash commit paused before usage lookup never supersedes a newer busy mark', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const messages = [msg('user', 'Commit then busy', 'h0'), msg('assistant', 'Done', 'h1')]
  const seen = { compacted: 0 }
  const gate: { hit?: () => void; release?: () => void } = {}
  const pausedAtUsage = new Promise<void>(r => {
    gate.hit = r
  })
  let pauseOnce = true
  on('tool.register', (_, e) => ({ value: { tool: `mcp__compact-timing__${e.name}` } }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-order-1' }) as never)
  on('session.cwd', () => ({ value: '/repo' }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('session.messages', () => ({ value: messages }) as never)
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', (_, e) => ({ text: e.answer ?? '' }))
  on('session.measure', (_, e) => ({ changed: e.changed }) as never)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context, origin: e.origin }) as never)
  on('session.usage', async () => {
    if (pauseOnce) {
      pauseOnce = false
      gate.hit?.()
      await new Promise<void>(r => {
        gate.release = r
      })
    }
    return {
      value: {
        startedAt,
        context: { tokens: 210_000, window: 1_000_000, percent: 21, breakdown: { autoCompactThreshold: 400_000, rawMaxTokens: 400_000 } },
        rateLimits: [],
      },
    } as never
  })
  on('command.run', async (_, e) => {
    if (e.command === 'compact') {
      seen.compacted++
      await $.session.compact({ trigger: 'manual', instructions: e.args, messages } as never)
    }
    return { text: '' } as never
  })
  on('session.compact', (_, e) => ({ messages: [{ role: 'user', text: `SUMMARY(${e.messages.length})`, toolUses: [] }] }) as never)
  on('tool.call', (_, e) => {
    if (e.tool === 'Bash') return { result: '[main abc1234] Commit 1\n 1 file changed', text: '[main abc1234] Commit 1\n 1 file changed', isError: false } as never
    return { result: 'ok', text: '', isError: false } as never
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  const commitPromise = $.tool.call({ tool: 'Bash', command: 'git commit -m "Commit 1"', tool_use_id: 'c1' } as never)
  await pausedAtUsage
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'busy', focus: 'newer busy', tool_use_id: 'm1' } as never)
  gate.release?.()
  await commitPromise
  await finishTurn($)
  expect(seen.compacted).toBe(0)
})

test('sidecar JSON schemas omit unsupported structured-output range constraints', async () => {
  const unsupported = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength'])
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      expect(unsupported.has(k)).toBe(false)
      visit(v)
    }
  }
  visit(topicShiftSchema)
  visit(forkJudgeSchema)
  let capturedHandoffSchema: unknown
  const fakeDollar = {
    model: {
      complete: async (args: { schema?: unknown }) => {
        capturedHandoffSchema = args.schema
        return { isAnswered: true, text: '{"focus":"done","userSteps":""}' }
      },
    },
  } as unknown as Parameters<typeof runForkHandoff>[0]
  await runForkHandoff(fakeDollar, { state: 'boundary', focus: 'f', resume: false }, [msg('user', 'hi'), msg('assistant', 'ok')])
  expect(capturedHandoffSchema).toBeDefined()
  visit(capturedHandoffSchema)
})
