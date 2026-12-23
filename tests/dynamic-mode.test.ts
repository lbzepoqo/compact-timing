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
  expect(t400.nudgeTokens).toBe(280_000)
  expect(t400.softTokens).toBe(300_000)

  // Smaller 200k model window compresses thresholds proportionally while preserving ordering.
  const t200 = effectiveThresholds(limits, { window: 200_000 })
  expect(t200.ceiling).toBe(160_000)
  expect(t200.floorTokens).toBeLessThan(t200.coldBoundaryTokens)
  expect(t200.coldBoundaryTokens).toBeLessThan(t200.warmBoundaryTokens)
  expect(t200.warmBoundaryTokens).toBeLessThan(t400.warmBoundaryTokens)
  expect(t200.softTokens).toBeLessThan(t400.softTokens)

  // High tool-result bloat (>55% of message tokens) lowers boundary and nudge thresholds by 10%.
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
  expect(bloated.coldBoundaryTokens).toBe(162_000)
  expect(bloated.warmBoundaryTokens).toBe(180_000)
  expect(bloated.nudgeTokens).toBe(252_000)
  expect(hasToolResultBloat(undefined)).toBe(false)

  // Verify ordering across 500k, 1M, custom limits, and bloated 200k windows.
  const checkLadder = (t: ReturnType<typeof effectiveThresholds>) => {
    expect(t.floorTokens).toBeLessThanOrEqual(t.coldBoundaryTokens)
    expect(t.coldBoundaryTokens).toBeLessThanOrEqual(t.warmBoundaryTokens)
    expect(t.warmBoundaryTokens).toBeLessThanOrEqual(t.nudgeTokens)
    expect(t.nudgeTokens).toBeLessThanOrEqual(t.softTokens)
  }

  const t500 = effectiveThresholds(limits, { autoCompactThreshold: 500_000 })
  checkLadder(t500)
  expect(t500.floorTokens).toBe(150_000)
  expect(t500.warmBoundaryTokens).toBe(200_000)

  const t1m = effectiveThresholds(limits, { autoCompactThreshold: 1_000_000 })
  checkLadder(t1m)
  expect(t1m.warmBoundaryTokens).toBe(200_000)

  const tCustom120 = effectiveThresholds({ boundaryTokens: 120_000, softTokens: 200_000 }, { autoCompactThreshold: 400_000 })
  checkLadder(tCustom120)
  expect(tCustom120.warmBoundaryTokens).toBe(120_000)
  expect(tCustom120.softTokens).toBe(200_000)

  const tCustom50 = effectiveThresholds({ boundaryTokens: 50_000, softTokens: 80_000 }, { autoCompactThreshold: 400_000 })
  checkLadder(tCustom50)
  expect(tCustom50.floorTokens).toBe(50_000)
  expect(tCustom50.softTokens).toBe(80_000)

  // A smaller `autoCompactWindow` on a large model cuts long turns only: the boundaries stay where they were.
  const t300 = effectiveThresholds(limits, { window: 1_000_000, autoCompactThreshold: 267_000 })
  checkLadder(t300)
  expect(t300.floorTokens).toBe(120_000)
  expect(t300.coldBoundaryTokens).toBe(180_000)
  expect(t300.warmBoundaryTokens).toBe(200_000)
  expect(t300.nudgeTokens).toBe(213_600)
  expect(t300.softTokens).toBe(240_300)
  // One below the boundaries brings them down under it.
  const t150 = effectiveThresholds(limits, { window: 1_000_000, autoCompactThreshold: 150_000 })
  checkLadder(t150)
  expect(t150.softTokens).toBeLessThan(150_000)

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

  expect(parseForkJudgeVerdict('{"state":"task_done","focus":"Done","userSteps":""}')).toEqual({
    state: 'task_done',
    focus: 'Done',
    userSteps: '',
  })
  expect(parseForkJudgeVerdict('{"state":"mid_debugging","focus":"Err","userSteps":"run test"}')).toEqual({
    state: 'mid_debugging',
    focus: 'Err',
    userSteps: 'run test',
  })
  expect(parseForkJudgeVerdict('{"state":"unknown"}')).toBe(null)
})

test('dynamicTurnDecision protects active debugging, compacts on cold cache earlier, and clears stale busy on commit/topic shift', () => {
  const thresholds = effectiveThresholds(limits, { autoCompactThreshold: 400_000 })

  // Active debugging: never full-wipes even at 300k!
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, recentFailure: true },
      tokens: 300_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
    }).action,
  ).toBe('none')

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
    }).action,
  ).toBe('compact')

  // Unrelated topic shift compacts from floorTokens (120k), while summary_only waits for boundaryCutoff.
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, pendingTopicShift: { relevance: 'unrelated', isNewTask: true, reason: 'new repo', at: 2 } },
      tokens: 140_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
    }),
  ).toMatchObject({ action: 'compact', reason: 'topic-shift-unrelated' })
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: { ...emptyDynamicState, pendingTopicShift: { relevance: 'summary_only', isNewTask: true, reason: 'phase 2', at: 2 } },
      tokens: 140_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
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
    }),
  ).toMatchObject({ action: 'compact', nextMark: null })

  // Active `busy` mark WITHOUT commit/topic shift stays protected.
  expect(
    dynamicTurnDecision({
      currentMark: { state: 'busy', focus: 'active bug', resume: false },
      state: emptyDynamicState,
      tokens: 300_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: null,
    }),
  ).toMatchObject({ action: 'none', nextMark: { state: 'busy', focus: 'active bug', resume: false } })
})

test('shouldRunTurnJudge, applyJudgeToState, and shouldSynthesizeForkFocus obey cost and safety gates', () => {
  const thresholds = effectiveThresholds(limits, { autoCompactThreshold: 400_000 })
  const now = 5_000_000
  expect(shouldRunTurnJudge(null, emptyDynamicState, 110_000, thresholds, warmCache, now)).toBe(false)
  expect(shouldRunTurnJudge({ state: 'boundary', focus: '', resume: false }, emptyDynamicState, 150_000, thresholds, warmCache, now)).toBe(false)
  expect(shouldRunTurnJudge(null, { ...emptyDynamicState, commitInTurn: true }, 150_000, thresholds, warmCache, now)).toBe(false)
  expect(shouldRunTurnJudge(null, emptyDynamicState, 130_000, thresholds, warmCache, now)).toBe(true)
  // Cooldown suppresses repeated judging on small growth.
  expect(shouldRunTurnJudge(null, { ...emptyDynamicState, lastJudgeAt: now - 30_000, lastJudgeTokens: 130_000 }, 135_000, thresholds, warmCache, now)).toBe(false)

  // An unresolved failure blocks compaction whatever the judge says, so its call is skipped at any size.
  expect(shouldRunTurnJudge(null, { ...emptyDynamicState, recentFailure: true }, 310_000, thresholds, warmCache, now)).toBe(false)

  const judged = (state: 'task_done' | 'mid_debugging' | 'waiting_external' | 'active_work') => ({ state, focus: 'f', userSteps: '' })
  const debugging: DynamicState = { ...emptyDynamicState, phase: 'debugging' }
  expect(applyJudgeToState(emptyDynamicState, judged('mid_debugging'), 130_000, now)).toMatchObject({ phase: 'debugging', lastJudgeAt: now, lastJudgeTokens: 130_000 })
  expect(applyJudgeToState(debugging, judged('task_done'), 130_000, now).phase).toBe('working')
  expect(applyJudgeToState(debugging, judged('waiting_external'), 130_000, now).phase).toBe('working')
  expect(applyJudgeToState(debugging, judged('active_work'), 130_000, now).phase).toBe('debugging')

  expect(shouldSynthesizeForkFocus(true, { state: 'boundary', focus: 'short', resume: false }, warmCache, true, true)).toBe(true)
  expect(shouldSynthesizeForkFocus(true, { state: 'boundary', focus: 'x'.repeat(240), resume: false }, coldCache, true, false)).toBe(true)
  expect(shouldSynthesizeForkFocus(true, { state: 'boundary', focus: 'x'.repeat(240), resume: false }, warmCache, true, true)).toBe(false)
  expect(shouldSynthesizeForkFocus(true, { state: 'boundary', focus: 'short', resume: false }, warmCache, false, false)).toBe(false)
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
  expect(restored.stretchKeywords).toEqual(['alpha', 'beta'])
  expect(restored.pendingTopicShift).toBe(null)
  expect(restored.commitInTurn).toBe(false)
  // The fields of the removed partial compaction, which a session from before then stored, are dropped.
  expect(Object.keys(restored).sort()).toEqual(Object.keys(emptyDynamicState).sort())
  for (const phase of ['idle', 'waiting', 'boundary']) expect(restoredDynamicState({ phase }).phase).toBe('working')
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
    haikuRouter?: (prompt: string) => string | undefined | Promise<string | undefined>
    forkReply?: string
    env?: Record<string, string | undefined>
    failEnvGet?: boolean
    onEnvGet?: () => Promise<void>
  },
) {
  const seen = {
    compactedMessages: [] as SessionMessage[][],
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
    on('env.get', async (_, e) => {
      await opts.onEnvGet?.()
      return { value: opts.env?.[e.name] } as never
    })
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
  on('model.complete', async (_, e) => {
    seen.haikuCalls++
    seen.haikuTimeouts.push((e as { timeoutMs?: number }).timeoutMs)
    const prompt = String((e as { prompt?: unknown }).prompt ?? '')
    const nextText = opts.haikuRouter ? await opts.haikuRouter(prompt) : replyQueue ? replyQueue.shift() : opts.haikuReply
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
      }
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

test('dynamic mode: a prompt sent while the turn end still decides drops that compaction and keeps its own topic shift', { options: { dynamicMode: true, sidecarJudge: true } }, async ($, on) => {
  const messages = [msg('user', 'Fix the parser bug', 'h0'), msg('assistant', 'Parser fixed', 'h1')]
  let isSent = false
  const seen = dynamicWorld(on, $, {
    tokens: 250_000,
    messages,
    haikuRouter: async prompt => {
      if (prompt.includes('"relevance"')) return JSON.stringify({ relevance: 'unrelated', isNewTask: true, reason: 'Discord bot' })
      if (isSent) return undefined
      isSent = true
      await $.prompt.submit({ text: 'Now switch to debugging the Discord bot crash', wait: false, origin: { kind: 'composer' } } as never)
      return JSON.stringify({ state: 'task_done', focus: 'Parser fixed', userSteps: '' })
    },
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await finishTurn($)
  expect(isSent).toBe(true)
  expect(seen.compactedMessages).toHaveLength(0)
  // The next turn's end still knows about the shift.
  await finishTurn($)
  expect(seen.compactArgs).toHaveLength(1)
  expect(seen.compactArgs[0]).toContain('topic-shift-unrelated')
})

test('dynamic mode: the summary label says whether the model set a mark, the soft limit was reached or the plugin chose the point', { options: { dynamicMode: true, sidecarJudge: true } }, async ($, on) => {
  const seen = dynamicWorld(on, $, {
    tokens: 310_000,
    messages: [msg('user', 'Fix parser', 'h0'), msg('assistant', 'Done', 'h1')],
    haikuReplies: ['task_done', 'active_work'].map(state => JSON.stringify({ state, focus: 'Parser fixed', userSteps: '' })),
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'boundary', focus: 'Parser fixed', tool_use_id: 'm1' } as never)
  await finishTurn($)
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Fix parser"', tool_use_id: 'c1' } as never)
  await finishTurn($)
  await finishTurn($)
  await finishTurn($)
  const label = (where: string) => `Start the summary with this line: "Compacted by the compact-timing plugin at 310k tokens, ${where}."`
  expect(seen.compactArgs.map(text => text.split('\n')[0])).toEqual([
    label('at a `boundary` mark'),
    label('at a point the plugin chose (auto-commit-boundary)'),
    label('at a point the plugin chose (judge-task_done)'),
    // The judge gave a focus, which must not make this one look like the model's mark.
    label('at the soft limit with no mark'),
  ])
})

test('dynamic mode: active shell failure protects against full wipe without manual busy mark', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const messages = [msg('user', 'Debug crash', 'h0'), msg('assistant', 'Running test', 'h1')]
  const seen = dynamicWorld(on, $, { tokens: 260_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'bun test fail-test', tool_use_id: 'f1' } as never)
  await finishTurn($)
  // Protected from soft-limit full wipe because recentFailure is true!
  expect(seen.compactedMessages).toHaveLength(0)
})

test('dynamic mode: an unrelated topic shift compacts at turn end and routes judge and handoff cleanly', { options: { dynamicMode: true, pointerMode: true, sidecarJudge: true } }, async ($, on) => {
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
        return JSON.stringify({ state: 'active_work', focus: 'Starting Discord crash investigation.', userSteps: 'Run `systemctl status bot`' })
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
  // An automatic topic shift summarizes the whole conversation, the new task's turn included.
  expect(seen.summarizedInputs).toHaveLength(1)
  expect(seen.summarizedInputs[0]).toHaveLength(6)
  expect(seen.compactArgs[0]).toContain('systemctl status bot')
  const installed = seen.compactedMessages[0]!
  expect(installed).toHaveLength(2)
  expect(installed[0]?.text).toBe('SUMMARY(6)')
  expect(installed[1]?.text).toContain('because the plugin chose this point itself (topic-shift-unrelated)')
})

test('dynamic mode: summary_only topic shift below boundaryCutoff does not promise turn-end compaction', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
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
  expect(note).toContain('Below the 200k compaction threshold, so nothing will compact unless this turn reaches it.')
  expect(note).not.toContain('marked for compaction at turn end')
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

test('dynamic mode: an idle session is left alone until its next turn, also when a finished one nears cache expiry', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  const messages = [msg('user', 'Task 1', 'h0'), msg('assistant', 'Done', 'h1')]
  const seen = dynamicWorld(on, $, { tokens: 190_000, messages, promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 3_600_000 } })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Task 1"', tool_use_id: 'c1' } as never)
  await finishTurn($)
  await $.session.measure({ changed: ['promptCache'] } as never)
  await clock.advance(3_600_000)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('dynamic mode: a stored partialCompact option and state from before its removal still load', { options: { dynamicMode: true, sidecarJudge: false, partialCompact: true } }, async ($, on) => {
  const messages = [msg('user', 'Task 1', 'h0'), msg('assistant', 'Done', 'h1')]
  const seen = dynamicWorld(on, $, { tokens: 210_000, messages })
  const oldState = {
    phase: 'boundary',
    recentFailure: false,
    lastSplit: { messageIndex: 6, tokensAtSplit: 90_000, kind: 'commit', summary: 'Fix', at: 123, anchorText: 'assistant:Done' },
    stretchKeywords: ['alpha'],
    pendingTopicShift: null,
    lastActivityAt: 5,
    lastJudgeAt: 0,
    lastJudgeTokens: 0,
    turnsSinceCompact: 3,
    commitInTurn: false,
  }
  // As a reload of the plugin inside a live session leaves it: the old shape, unchecked.
  let oldReads = 0
  let isRewritten = false
  on('state.set', { plugin: 'compact-timing' }, (_, e, next) => {
    if (e.key === 'dynamicState') isRewritten = true
    return next(e)
  })
  on('state.get', { plugin: 'compact-timing' }, (_, e, next) => {
    if (e.key !== 'dynamicState' || isRewritten) return next(e)
    oldReads++
    return { value: oldState } as never
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.turn.start({ turnId: 't1' } as never)
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Task 1"', tool_use_id: 'c1' } as never)
  await finishTurn($)
  expect(oldReads).toBeGreaterThan(0)
  expect(seen.compactedMessages).toHaveLength(1)
  expect(seen.toasts.some(text => text.includes('failed'))).toBe(false)
})

// --- Regression tests for cross-family review findings ---

test('regression: recentFailure beats manual boundary mark, also with an earlier commit behind it', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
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
    }),
  ).toMatchObject({ action: 'none', reason: 'debugging-protected' })

  // Finished work before the failure does not make a compaction safe: nothing runs.
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Committed ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2 debugging', 'h2'),
    msg('assistant', 'Failed test', 'h3'),
  ]
  const seen = dynamicWorld(on, $, { tokens: 250_000, messages })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Task 1"', tool_use_id: 'c1' } as never)
  await $.tool.call({ tool: 'Bash', command: 'bun test fail-test', tool_use_id: 'f1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)
  expect(seen.compactArgs).toHaveLength(0)
})

test('regression: dynamicCompactArgs preserves userSteps, and unverified automatic pointer boundary forces summary', { options: { dynamicMode: true, pointerMode: true, sidecarJudge: false } }, async ($, on) => {
  expect(dynamicCompactArgs({ state: 'boundary', focus: 'Done', userSteps: 'Run `npm run migrate`', resume: false }, 150_000, 'manual-boundary')).toContain(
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

test('regression: a delegated T3CODE_THREAD_ID blocks the resume, also with no stored agent origin', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const messages = [msg('user', 'Task 1', 'h0'), msg('assistant', 'Done', 'h1')]
  const seen = dynamicWorld(on, $, { tokens: 210_000, messages, env: { T3CODE_THREAD_ID: 'thread:delegated-task:abc123' } })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'boundary', focus: 'Next step', resume: true, tool_use_id: 'm1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(1)
  expect(seen.submittedPrompts).toHaveLength(0)
})

test('dynamic mode: a prompt sent just before the automatic resume cancels it', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const messages = [msg('user', 'Task 1', 'h0'), msg('assistant', 'Done', 'h1')]
  let isSent = false
  // The resume reads the thread id after its first check for a new prompt; the prompt lands in that read.
  const seen = dynamicWorld(on, $, {
    tokens: 210_000,
    messages,
    onEnvGet: async () => {
      if (isSent || seen.compactedMessages.length === 0) return
      isSent = true
      await $.prompt.submit({ text: 'Do something else', wait: false, origin: { kind: 'composer' } } as never)
    },
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'boundary', focus: 'Next step', resume: true, tool_use_id: 'm1' } as never)
  await finishTurn($)
  // The resume is not awaited, so give one the time to arrive.
  for (let step = 0; step < 1000; step++) await null
  expect(isSent).toBe(true)
  expect(seen.submittedPrompts).toEqual(['Do something else'])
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

test('regression: a commit below the cutoff does not carry into the next turn, and full_verbatim never compacts', { options: { dynamicMode: true, sidecarJudge: true } }, async ($, on) => {
  const messages: SessionMessage[] = [
    msg('user', 'Task 1 ' + 'a'.repeat(500), 'h0'),
    msg('assistant', 'Committed ' + 'b'.repeat(500), 'h1'),
    msg('user', 'Task 2: inspect parser', 'h2'),
    msg('assistant', 'Reading parser', 'h3'),
  ]
  let cacheWarm = true
  const seen = dynamicWorld(on, $, {
    tokens: 185_000, // between coldBoundaryTokens (180k) and warmBoundaryTokens (200k)
    messages,
    promptCache: () => ({ isWarm: cacheWarm, ttl: '1h', expiresAt: Date.now() + 3_600_000 }),
    haikuReply: JSON.stringify({ relevance: 'full_verbatim', isNewTask: true, reason: 'needs full earlier context' }),
  })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  // Turn 1: commit below warmBoundaryTokens compacts nothing.
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Task 1"', tool_use_id: 'c1' } as never)
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)

  // Turn 2 on a cold cache (cutoff 180k): neither the last turn's commit nor a full_verbatim prompt compacts.
  cacheWarm = false
  await $.turn.start({ turnId: 't2' } as never)
  const sub = await $.prompt.submit({ text: 'Now let us switch to inspecting the parser output carefully', wait: false, origin: { kind: 'composer' } } as never)
  expect((sub.context ?? []).join('\n')).not.toContain('detected a topic shift')
  await finishTurn($)
  expect(seen.compactedMessages).toHaveLength(0)
})

test('regression (re-review #2): judge mid_debugging blocks compaction, and a manual /compact keeps the failure protection', { options: { dynamicMode: true, sidecarJudge: true } }, async ($, on) => {
  const messages = [msg('user', 'Debug single-turn crash', 'h0'), msg('assistant', 'Tracing segfault in allocator', 'h1')]
  const verdict = (state: string) => JSON.stringify({ state, focus: 'Tracing segfault', userSteps: '' })
  const seen = dynamicWorld(on, $, { tokens: 310_000, messages, haikuReplies: [verdict('mid_debugging'), verdict('mid_debugging')] })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  // Past softTokens (300k), the verdict holds the compaction back.
  await finishTurn($)
  expect(seen.haikuCalls).toBe(1)
  expect(seen.compactedMessages).toHaveLength(0)
  await $.tool.call({ tool: 'Bash', command: 'bun test fail-test', tool_use_id: 'f1' } as never)
  await $.session.compact({ trigger: 'manual', instructions: '', messages } as never)
  // The failure outlives a typed `/compact`, and needs no judge call.
  await finishTurn($)
  expect(seen.haikuCalls).toBe(1)
  expect(seen.compactedMessages).toHaveLength(0)
  // Fixed: the judge runs again, and its own mid_debugging verdict protects too.
  await $.tool.call({ tool: 'Bash', command: 'bun test', tool_use_id: 'p1' } as never)
  await finishTurn($)
  expect(seen.haikuCalls).toBe(2)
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

test('regression (re-review #5): omitted userSteps forces summary in dynamic pointer mode, explicit userSteps allows pointer, and the soft limit carries judge userSteps', { options: { dynamicMode: true, pointerMode: true, sidecarJudge: false } }, async ($, on) => {
  // Pure policy: dynamic-soft carries judge.userSteps, and manual boundary without userSteps is unverified.
  const thresholds = effectiveThresholds(limits, { autoCompactThreshold: 400_000 })
  expect(
    dynamicTurnDecision({
      currentMark: null,
      state: emptyDynamicState,
      tokens: 310_000,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: { state: 'active_work', focus: 'Working', userSteps: 'Run `kubectl apply`' },
    }),
  ).toMatchObject({
    action: 'compact',
    hasVerifiedUserSteps: false,
    effectiveMark: { userSteps: 'Run `kubectl apply`' },
  })
  // A turn that waits on something external is left alone only below the soft limit.
  const waiting = (tokens: number) =>
    dynamicTurnDecision({
      currentMark: null,
      state: emptyDynamicState,
      tokens,
      isAborted: false,
      thresholds,
      cache: warmCache,
      judge: { state: 'waiting_external', focus: 'Waiting on CI', userSteps: '' },
    })
  expect(waiting(290_000)).toMatchObject({ action: 'none', reason: 'waiting-external' })
  expect(waiting(310_000)).toMatchObject({ action: 'compact', reason: 'dynamic-soft' })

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

test('regression (re-review #6 & #7): git -C status / PowerShell inspection stay read-only, and rejected env.get fails closed on resume', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  expect(isReadOnlyShellCommand('git -C /tmp status')).toBe(true)
  expect(isReadOnlyShellCommand('git --no-pager -C /repo log -n 5 | head -n 3')).toBe(true)
  expect(isReadOnlyShellCommand('Get-ChildItem | Select-String error')).toBe(true)
  expect(isReadOnlyShellCommand('echo hi > out.txt')).toBe(false)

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
})

test('regression (final re-review #7): shell inspection handles quoted git/cd/2>', () => {
  // #7: quoted git -C, cd && git status, and numbered output redirections
  expect(isReadOnlyShellCommand('git -C "/tmp/my repo" status')).toBe(true)
  expect(isReadOnlyShellCommand('cd /tmp && git status')).toBe(true)
  expect(isReadOnlyShellCommand('git status 2>&1')).toBe(true)
  expect(isReadOnlyShellCommand('git status 2>status.err')).toBe(false)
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
