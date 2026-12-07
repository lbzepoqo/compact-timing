#!/usr/bin/env bun
/**
 * Deterministic read-only transcript replay benchmark for compact-timing.
 *
 * Reads historical Claude Code JSONL transcripts (default: last 30 days up to a
 * pinned cutoff) and evaluates compaction policies on:
 *   1. Net weighted input-equivalent tokens (cache-read, cache-write by real 5m/1h
 *      TTL and observed timestamps, uncached input, summarizer cost, and ALL
 *      sidecar judge call costs).
 *   2. Mistimed compactions:
 *      - mid-debugging full cuts (wiping an unresolved failing shell sequence)
 *      - blind fallbacks (soft-limit no-mark or auto-compact hard-limit cuts)
 *      - missed non-commit boundaries / topic shifts held >=5 steps above threshold
 *   3. Zero-cooperation detection accuracy when all manual `mark` calls are stripped.
 *
 * Never modifies any transcript file.
 */

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  hasCommittedLine,
  isCommitCall,
  requestSource,
  shouldCompact,
  splitPrompt,
  turnEnd,
  writtenPath,
  type Limits,
  type Mark,
} from '../code-mode/hooks/logic'
import {
  applyJudgeToState,
  dynamicTurnDecision,
  effectiveThresholds,
  emptyDynamicState,
  extractStretchKeywords,
  isDryRunCommit,
  isReadOnlyShellCommand,
  mergeKeywords,
  shouldIdlePreCompact,
  shouldRunTurnJudge,
  shouldSynthesizeForkFocus,
  topicShiftCandidate,
  type CacheStatus,
  type DynamicState,
  type ForkJudgeVerdict,
} from '../code-mode/hooks/dynamic'

// --- CLI options ---
const args = process.argv.slice(2)
const arg = (name: string, fallback: string) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1]! : fallback
}
const hasFlag = (name: string) => args.includes(name)

const PROJECTS_DIR = arg('--dir', join(homedir(), '.claude', 'projects'))
const SINCE_ISO = arg('--since', '2026-11-02T00:00:00.000Z')
const UNTIL_ISO = arg('--until', '2026-12-02T14:30:00.000Z')
const SAVE_BASELINE = arg('--save', '')
const JSON_OUT = hasFlag('--json')

const SINCE_MS = Date.parse(SINCE_ISO)
const UNTIL_MS = Date.parse(UNTIL_ISO)

// --- Pricing weights (relative to main model's 1.0x uncached input token) ---
const WEIGHT_INPUT = 1.0
const WEIGHT_CACHE_READ = 0.1
const WEIGHT_CACHE_WRITE_5M = 1.25
const WEIGHT_CACHE_WRITE_1H = 2.0
const WEIGHT_OUTPUT = 5.0

// Haiku relative input-token cost vs session model (list-price ratios: Opus ~15x, Sonnet ~3.75x, Haiku 1x)
function haikuCostRatio(model: string): number {
  const m = model.toLowerCase()
  if (m.includes('opus')) return 1 / 15
  if (m.includes('sonnet')) return 1 / 3.75
  return 1.0
}

// --- Extracted session model ---
interface StepRecord {
  ts: number
  model: string
  contextTokens: number
  rawDelta: number
  outputTokens: number
  ttlMs: number // 3_600_000 for 1h, 300_000 for 5m
  toolCalls: number
  toolResultChars: number
  shellFailedWithText: boolean
  shellSucceeded: boolean
  hadCommit: boolean
  writtenFiles: string[]
  readFiles: string[]
  markCall: { state: 'boundary' | 'busy'; resume: boolean; focusLen: number; userStepsLen: number } | null
  observedCompactAfter: { trigger: string; preTokens: number; postTokens: number } | null
}

interface TurnRecord {
  index: number
  startTs: number
  endTs: number
  userText: string
  isUserRequest: boolean
  isFromAgent: boolean
  steps: StepRecord[]
  // Ground-truth labels derived strictly from transcript observables:
  gtHasCommit: boolean
  gtUnfinishedFailure: boolean
  gtTopicShiftIn: boolean // this turn's user prompt switched topic from prior stretch
  gtNonCommitBoundary: boolean // this turn finished a non-commit stretch before a topic shift or long idle break
  gtTokensAdded: number
  gtToolResultTokensEst: number
  gtTouchedFiles: string[]
  gtKeywords: string[]
}

interface SessionTimeline {
  id: string
  model: string
  baseTokens: number
  peakTokens: number
  observedCompacts: number
  observedAutoCompacts: number
  turns: TurnRecord[]
}

// --- Lexical helpers for objective topic-shift labeling ---
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'not', 'but', 'are', 'was', 'were',
  'will', 'would', 'can', 'could', 'should', 'what', 'when', 'where', 'which', 'how', 'why', 'who',
  'all', 'any', 'some', 'more', 'most', 'also', 'just', 'only', 'into', 'out', 'about', 'after',
  'before', 'between', 'then', 'than', 'them', 'they', 'their', 'there', 'here', 'your', 'you',
  'our', 'please', 'thanks', 'yes', 'okay', 'sure', 'now', 'let', 'make', 'check', 'look', 'see',
  'run', 'get', 'set', 'add', 'use', 'using', 'like', 'need', 'want', 'does', 'did', 'done',
  'still', 'one', 'two', 'file', 'files', 'code', 'line', 'lines', 'change', 'changes',
])

const EXPLICIT_SWITCH_RE =
  /^(?:now\s+(?:let'?s|can you|switch|move|pivot)|switching\s+(?:to|gears)|new\s+task|unrelated|different\s+(?:question|topic|task)|separate\s+(?:question|task)|by\s+the\s+way|on\s+another\s+note|next\s+task\b)/i

function extractKeywords(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []
  const unique = new Set<string>()
  for (const w of words) {
    if (!STOP_WORDS.has(w) && w.length <= 40) unique.add(w)
  }
  return [...unique]
}

function jaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const setA = new Set(a)
  let inter = 0
  for (const item of new Set(b)) {
    if (setA.has(item)) inter++
  }
  const union = setA.size + new Set(b).size - inter
  return union === 0 ? 0 : inter / union
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b: Record<string, unknown>) => (typeof b?.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
}

function hasMeaningfulErrorText(text: string): boolean {
  const stripped = text.trim().replace(/^Exit code -?\d+\s*/, '').trim()
  return stripped.length > 0 && !/^\(\w+ completed with no output\)$/.test(stripped)
}

// --- Walk & parse transcripts ---
function collectTranscripts(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  const walk = (current: string) => {
    for (const ent of readdirSync(current, { withFileTypes: true })) {
      if (ent.name === 'subagents') continue // main sessions only
      const full = join(current, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.name.endsWith('.jsonl')) {
        const st = statSync(full)
        if (st.mtimeMs >= SINCE_MS && st.mtimeMs <= UNTIL_MS && st.size > 0) out.push(full)
      }
    }
  }
  walk(dir)
  out.sort()
  return out
}

function parseSession(filePath: string): SessionTimeline | null {
  const raw = readFileSync(filePath, 'utf8')
  const lines = raw.split('\n')
  const turns: TurnRecord[] = []
  let currentTurn: TurnRecord | null = null
  let prevContextTokens = 0
  let baseTokens = 0
  let peakTokens = 0
  let primaryModel = 'claude-opus-5-5'
  let observedCompacts = 0
  let observedAutoCompacts = 0
  let lastStep: StepRecord | null = null
  let lastMsgId = ''
  let pendingToolCalls = new Map<string, { tool: string; command: string; isCommit: boolean; filePath: string | null }>()

  const startTurn = (ts: number, text: string, isUserRequest: boolean, isFromAgent: boolean) => {
    if (currentTurn && currentTurn.steps.length > 0) turns.push(currentTurn)
    currentTurn = {
      index: turns.length,
      startTs: ts,
      endTs: ts,
      userText: text,
      isUserRequest,
      isFromAgent,
      steps: [],
      gtHasCommit: false,
      gtUnfinishedFailure: false,
      gtTopicShiftIn: false,
      gtNonCommitBoundary: false,
      gtTokensAdded: 0,
      gtToolResultTokensEst: 0,
      gtTouchedFiles: [],
      gtKeywords: extractKeywords(text),
    }
  }

  for (const line of lines) {
    if (!line || line[0] !== '{') continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : 0
    if (ts > 0 && (ts < SINCE_MS - 86400_000 * 7 || ts > UNTIL_MS)) {
      // Allow sessions started slightly before SINCE_MS if modified within window, skip records after UNTIL_MS
      if (ts > UNTIL_MS) break
    }

    if (obj.type === 'system' && obj.subtype === 'compact_boundary') {
      observedCompacts++
      const meta = (obj.compactMetadata ?? {}) as Record<string, unknown>
      const trigger = typeof meta.trigger === 'string' ? meta.trigger : 'manual'
      if (trigger === 'auto') observedAutoCompacts++
      const preTokens = typeof meta.preTokens === 'number' ? meta.preTokens : prevContextTokens
      const postTokens = typeof meta.postTokens === 'number' ? meta.postTokens : 0
      if (lastStep) lastStep.observedCompactAfter = { trigger, preTokens, postTokens }
      prevContextTokens = postTokens > 0 ? postTokens : baseTokens
      continue
    }

    if (obj.type === 'user' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>
      const content = msg.content
      // Check if this user row is tool_results for the previous assistant step
      if (Array.isArray(content) && content.some((b: Record<string, unknown>) => b?.type === 'tool_result')) {
        for (const b of content as Record<string, unknown>[]) {
          if (b?.type !== 'tool_result') continue
          const id = String(b.tool_use_id ?? '')
          const call = pendingToolCalls.get(id)
          const resText = extractText(b.content)
          const isError = b.is_error === true
          if (lastStep) {
            lastStep.toolResultChars += resText.length
            if (call && (call.tool === 'Bash' || call.tool === 'PowerShell')) {
              if (isError && hasMeaningfulErrorText(resText)) lastStep.shellFailedWithText = true
              else if (!isError) {
                if (!isReadOnlyShellCommand(call.command)) lastStep.shellSucceeded = true
                const isDryRun = isDryRunCommit(call.command)
                const isEchoOnly = /^\s*(?:echo|printf)\b/i.test(call.command)
                // Offline replay has no historical git reflog, so only explicit git commit confirmation lines
                // (`[branch hash] ...`, including `-n` / `--no-verify`) count as confirmed commits; quiet or
                // empty-output commands stay unconfirmed without reflog corroboration.
                const confirmedCommit = call.isCommit && !isDryRun && !isEchoOnly && hasCommittedLine(resText)
                if (confirmedCommit) lastStep.hadCommit = true
              }
            }
          }
          pendingToolCalls.delete(id)
        }
        continue
      }
      if (obj.isCompactSummary || obj.isMeta) continue
      const rawText = extractText(content).trim()
      if (!rawText) continue
      if (rawText.startsWith('Compacted by the compact-timing plugin') || rawText.startsWith('compact-timing: an automatic')) continue
      const { request } = splitPrompt(rawText, true)
      const src = requestSource(rawText, true)
      const isUserReq = request !== null
      const isFromAgent = src === 'agent'
      startTurn(ts || (lastStep?.ts ?? SINCE_MS), request ?? rawText, isUserReq, isFromAgent)
      continue
    }

    if (obj.isSidechain === true) continue

    if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>
      const usage = msg.usage as Record<string, unknown> | undefined
      const content = Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : []
      if (!currentTurn) startTurn(ts || SINCE_MS, '', false, false)

      const msgId = typeof msg.id === 'string' ? msg.id : ''
      const model = typeof msg.model === 'string' ? msg.model : primaryModel
      if (model && !model.includes('synthetic')) primaryModel = model

      const inputTokens = Number(usage?.input_tokens ?? 0)
      const cacheRead = Number(usage?.cache_read_input_tokens ?? 0)
      const cacheWrite = Number(usage?.cache_creation_input_tokens ?? 0)
      const outputTokens = Number(usage?.output_tokens ?? 0)
      const contextTokens = inputTokens + cacheRead + cacheWrite
      if (contextTokens <= 0) continue

      const cc = (usage?.cache_creation ?? {}) as Record<string, unknown>
      const ep1h = Number(cc.ephemeral_1h_input_tokens ?? 0)
      const ttlMs = ep1h > 0 ? 3_600_000 : 300_000

      if (baseTokens === 0) baseTokens = Math.min(contextTokens, 45_000)
      if (contextTokens > peakTokens) peakTokens = contextTokens

      let toolCalls = 0
      const writtenFiles: string[] = []
      const readFiles: string[] = []
      let markCall: StepRecord['markCall'] = null

      for (const b of content) {
        if (b?.type !== 'tool_use') continue
        toolCalls++
        const tool = String(b.name ?? '')
        const input = (b.input ?? {}) as Record<string, unknown>
        const id = String(b.id ?? '')
        const wp = writtenPath(tool, input)
        if (wp) writtenFiles.push(wp)
        if ((tool === 'Read' || tool === 'Grep' || tool === 'Glob') && typeof input.file_path === 'string') {
          readFiles.push(input.file_path)
        }
        const commit = isCommitCall(tool, input)
        pendingToolCalls.set(id, { tool, command: String(input.command ?? ''), isCommit: commit, filePath: wp })
        if (tool === 'mcp__compact-timing__mark' || tool === 'mcp__compact-timing_compact-timing__mark') {
          const st = String(input.state ?? '').toLowerCase()
          if (st === 'boundary' || st === 'busy') {
            markCall = {
              state: st,
              resume: input.resume === true,
              focusLen: typeof input.focus === 'string' ? input.focus.trim().length : 0,
              userStepsLen: typeof input.userSteps === 'string' ? input.userSteps.trim().length : 0,
            }
          }
        }
      }

      // Claude Code emits multiple JSONL rows per API response (thinking, text, tool_use) with the same message.id.
      // Merge them into one API step so we never double-bill a single request.
      if (msgId && msgId === lastMsgId && lastStep && currentTurn!.steps.includes(lastStep)) {
        lastStep.toolCalls += toolCalls
        lastStep.writtenFiles.push(...writtenFiles)
        lastStep.readFiles.push(...readFiles)
        if (markCall) lastStep.markCall = markCall
        lastStep.outputTokens = Math.max(lastStep.outputTokens, outputTokens)
        if (contextTokens > lastStep.contextTokens) {
          lastStep.rawDelta += contextTokens - lastStep.contextTokens
          lastStep.contextTokens = contextTokens
          prevContextTokens = contextTokens
        }
        lastStep.ts = Math.max(lastStep.ts, ts || lastStep.ts)
        currentTurn!.endTs = Math.max(currentTurn!.endTs, lastStep.ts)
        continue
      }

      const rawDelta = prevContextTokens > 0 && contextTokens >= prevContextTokens
        ? Math.min(contextTokens - prevContextTokens, 150_000)
        : prevContextTokens === 0
          ? 0
          : Math.max(0, Math.min(contextTokens - baseTokens, 40_000))
      prevContextTokens = contextTokens

      const step: StepRecord = {
        ts: ts || currentTurn!.endTs,
        model,
        contextTokens,
        rawDelta,
        outputTokens,
        ttlMs,
        toolCalls,
        toolResultChars: 0,
        shellFailedWithText: false,
        shellSucceeded: false,
        hadCommit: false,
        writtenFiles,
        readFiles,
        markCall,
        observedCompactAfter: null,
      }
      currentTurn!.steps.push(step)
      currentTurn!.endTs = Math.max(currentTurn!.endTs, step.ts)
      lastStep = step
      lastMsgId = msgId
    }
  }

  if (currentTurn && currentTurn.steps.length > 0) turns.push(currentTurn)
  if (turns.length === 0) return null

  // Compute objective ground-truth labels on each turn
  let stretchFiles = new Set<string>()
  let stretchKeywords = new Set<string>()

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!
    let lastShellFailed = false
    let callsAfterFailure = 0
    let tokensAdded = 0
    let resultChars = 0
    const files = new Set<string>()
    const kws = new Set<string>(t.gtKeywords)

    for (const s of t.steps) {
      tokensAdded += s.rawDelta
      resultChars += s.toolResultChars
      if (s.hadCommit) {
        t.gtHasCommit = true
        lastShellFailed = false
      }
      if (s.shellFailedWithText) {
        lastShellFailed = true
        callsAfterFailure = 0
      } else if (s.shellSucceeded) {
        lastShellFailed = false
      } else if (lastShellFailed) {
        callsAfterFailure += s.toolCalls
      }
      for (const f of [...s.writtenFiles, ...s.readFiles]) {
        files.add(f)
        for (const seg of f.split('/').slice(-2)) {
          for (const kw of extractKeywords(seg)) kws.add(kw)
        }
      }
    }

    t.gtTokensAdded = tokensAdded
    t.gtToolResultTokensEst = Math.round(resultChars / 4)
    t.gtTouchedFiles = [...files]
    t.gtKeywords = [...kws]
    t.gtUnfinishedFailure = lastShellFailed && callsAfterFailure <= 20

    // Topic shift entering turn i (only for real user requests after turn 0)
    if (i > 0 && t.isUserRequest && !t.isFromAgent && t.userText.length >= 12) {
      const prev = turns[i - 1]!
      const idleGapMs = t.startTs > 0 && prev.endTs > 0 ? t.startTs - prev.endTs : 0
      const promptKws = extractKeywords(t.userText)
      const kwOverlap = jaccard(promptKws, [...stretchKeywords])
      const fileOverlap = jaccard(t.gtTouchedFiles, [...stretchFiles])
      const explicit = EXPLICIT_SWITCH_RE.test(t.userText.trim())
      const lowOverlapLongPrompt = promptKws.length >= 4 && kwOverlap < 0.05 && fileOverlap === 0 && (t.gtTouchedFiles.length > 0 || idleGapMs >= 10 * 60_000)
      const longIdleNewTopic = idleGapMs >= 30 * 60_000 && promptKws.length >= 3 && kwOverlap < 0.1
      if (explicit || lowOverlapLongPrompt || longIdleNewTopic) {
        t.gtTopicShiftIn = true
        // Mark the previous turn as a non-commit boundary if it had substantial work and wasn't a commit/failure
        if (!prev.gtHasCommit && !prev.gtUnfinishedFailure) {
          prev.gtNonCommitBoundary = true
        }
        stretchFiles = new Set()
        stretchKeywords = new Set()
      }
    }

    for (const f of t.gtTouchedFiles) stretchFiles.add(f)
    for (const k of t.gtKeywords) stretchKeywords.add(k)
    if (t.gtHasCommit) {
      stretchFiles = new Set()
      stretchKeywords = new Set()
    }
  }

  return {
    id: relative(PROJECTS_DIR, filePath),
    model: primaryModel,
    baseTokens,
    peakTokens,
    observedCompacts,
    observedAutoCompacts,
    turns,
  }
}

// --- Policy simulation ---
interface PolicyResult {
  policy: string
  sessions: { total: number; long: number; short: number }
  long: BucketMetrics
  short: BucketMetrics
  zeroCoopDetection?: {
    truePositives: number
    falsePositives: number
    falseNegatives: number
    trueNegatives: number
    accuracy: number
    precision: number
    recall: number
  }
}

interface BucketMetrics {
  steps: number
  stepsOver100k: number
  stepsOver200k: number
  compactions: { total: number; fullPointer: number; fullSummary: number; partialPointer: number; partialSummary: number; softNoMark: number; autoHard: number }
  mistimed: { midDebuggingCuts: number; blindFallbacks: number; missedNonCommitBoundaries: number; total: number }
  weightedTokens: { main: number; summarizer: number; sidecar: number; total: number }
  sidecarCalls: number
}

function emptyBucket(): BucketMetrics {
  return {
    steps: 0,
    stepsOver100k: 0,
    stepsOver200k: 0,
    compactions: { total: 0, fullPointer: 0, fullSummary: 0, partialPointer: 0, partialSummary: 0, softNoMark: 0, autoHard: 0 },
    mistimed: { midDebuggingCuts: 0, blindFallbacks: 0, missedNonCommitBoundaries: 0, total: 0 },
    weightedTokens: { main: 0, summarizer: 0, sidecar: 0, total: 0 },
    sidecarCalls: 0,
  }
}

const DEFAULT_LIMITS: Limits = { boundaryTokens: 200_000, softTokens: 300_000 }
const AUTO_COMPACT_WINDOW = 400_000

/**
 * Simulates current v0.17.1 compact-timing behavior (pointerMode + adaptivePointer enabled,
 * static 200k boundary / 300k soft / 400k autoCompactWindow, full-wipe only).
 */
function simulateBaseline(sessions: readonly SessionTimeline[], stripMarks: boolean): PolicyResult {
  const long = emptyBucket()
  const short = emptyBucket()
  let longCount = 0
  let shortCount = 0

  for (const s of sessions) {
    const isLong = s.peakTokens >= 100_000 || s.observedCompacts > 0
    if (isLong) longCount++
    else shortCount++
    const bucket = isLong ? long : short

    let simTokens = s.baseTokens
    let prevStepTs = 0
    let prevTtlMs = 3_600_000
    let cacheValid = false
    let currentMark: Mark | null = null
    let pendingMissedBoundarySteps = -1 // counts steps after an uncompacted non-commit boundary while >= boundaryTokens

    for (const t of s.turns) {
      let nudgedInTurn = false
      let nudgeCountdown = -1
      let inTurnFailure = false
      for (const st of t.steps) {
        bucket.steps++
        const nextTokens = simTokens + st.rawDelta
        // Cache billing for this step
        const cold = !cacheValid || (prevStepTs > 0 && st.ts - prevStepTs > prevTtlMs)
        const writeWeight = st.ttlMs >= 3_600_000 ? WEIGHT_CACHE_WRITE_1H : WEIGHT_CACHE_WRITE_5M
        if (cold) {
          bucket.weightedTokens.main += nextTokens * writeWeight + st.outputTokens * WEIGHT_OUTPUT
        } else {
          bucket.weightedTokens.main += simTokens * WEIGHT_CACHE_READ + Math.max(0, nextTokens - simTokens) * writeWeight + st.outputTokens * WEIGHT_OUTPUT
        }
        simTokens = nextTokens
        prevStepTs = st.ts
        prevTtlMs = st.ttlMs
        cacheValid = true

        if (simTokens >= 100_000) bucket.stepsOver100k++
        if (simTokens >= 200_000) bucket.stepsOver200k++

        if (st.hadCommit || st.shellSucceeded) inTurnFailure = false
        else if (st.shellFailedWithText) inTurnFailure = true

        if (!stripMarks && st.markCall) {
          currentMark = {
            state: st.markCall.state,
            focus: 'x'.repeat(st.markCall.focusLen),
            resume: st.markCall.resume,
          }
        }

        // Fair mid-turn sizeNudge -> boundary+resume simulation for v0.17.1 (fires at 300k, non-agent, non-debugging)
        if (!stripMarks && !t.isFromAgent && !nudgedInTurn && simTokens >= DEFAULT_LIMITS.softTokens && currentMark?.state !== 'busy' && !inTurnFailure) {
          nudgedInTurn = true
          if (detNoise(`base-nudge:${s.id}:${t.index}`) < 0.85) nudgeCountdown = 2
        }
        if (nudgeCountdown > 0) nudgeCountdown--
        if (nudgeCountdown === 0 && !inTurnFailure && currentMark?.state !== 'busy') {
          nudgeCountdown = -1
          bucket.compactions.total++
          bucket.compactions.fullPointer++
          simTokens = s.baseTokens + 3_500
          cacheValid = false
          currentMark = null
          nudgedInTurn = false
          pendingMissedBoundarySteps = -1
          continue
        }

        if (pendingMissedBoundarySteps >= 0) {
          pendingMissedBoundarySteps++
          if (pendingMissedBoundarySteps === 5) {
            bucket.mistimed.missedNonCommitBoundaries++
            bucket.mistimed.total++
            pendingMissedBoundarySteps = -1
          }
        }

        // Auto-compact hard limit mid-turn
        if (simTokens >= AUTO_COMPACT_WINDOW) {
          bucket.compactions.total++
          bucket.compactions.autoHard++
          bucket.compactions.fullSummary++
          bucket.mistimed.blindFallbacks++
          bucket.mistimed.total++
          if (t.gtUnfinishedFailure) {
            bucket.mistimed.midDebuggingCuts++
            bucket.mistimed.total++
          }
          bucket.weightedTokens.summarizer += simTokens * WEIGHT_CACHE_READ + 3_000 * WEIGHT_OUTPUT
          simTokens = s.baseTokens + 12_000
          cacheValid = false
          currentMark = null
          nudgedInTurn = false
          nudgeCountdown = -1
          pendingMissedBoundarySteps = -1
        }
      }

      // End of turn decision (exact v0.17.1 turnEnd)
      const prevMark = currentMark
      const decision = turnEnd(currentMark, simTokens, false, DEFAULT_LIMITS)
      currentMark = decision.next

      if (decision.compact) {
        bucket.compactions.total++
        const isBoundary = prevMark?.state === 'boundary'
        if (!isBoundary) {
          bucket.compactions.softNoMark++
          bucket.mistimed.blindFallbacks++
          bucket.mistimed.total++
        }
        // Adaptive pointer mode: pointer only at boundary with >=200 char focus and no unfinished failure
        const usesPointer = isBoundary && (prevMark?.focus.length ?? 0) >= 200 && !t.gtUnfinishedFailure
        if (usesPointer) {
          bucket.compactions.fullPointer++
          simTokens = s.baseTokens + 3_500
        } else {
          bucket.compactions.fullSummary++
          bucket.weightedTokens.summarizer += simTokens * WEIGHT_CACHE_READ + 3_000 * WEIGHT_OUTPUT
          simTokens = s.baseTokens + 12_000
        }
        if (t.gtUnfinishedFailure) {
          bucket.mistimed.midDebuggingCuts++
          bucket.mistimed.total++
        }
        cacheValid = false
        pendingMissedBoundarySteps = -1
      } else if (t.gtNonCommitBoundary && simTokens >= DEFAULT_LIMITS.boundaryTokens && pendingMissedBoundarySteps < 0) {
        pendingMissedBoundarySteps = 0
      }
    }
  }

  for (const b of [long, short]) {
    b.weightedTokens.main = Math.round(b.weightedTokens.main)
    b.weightedTokens.summarizer = Math.round(b.weightedTokens.summarizer)
    b.weightedTokens.sidecar = Math.round(b.weightedTokens.sidecar)
    b.weightedTokens.total = b.weightedTokens.main + b.weightedTokens.summarizer + b.weightedTokens.sidecar
  }

  return {
    policy: stripMarks ? 'baseline-v0.17.1-no-mark' : 'baseline-v0.17.1',
    sessions: { total: sessions.length, long: longCount, short: shortCount },
    long,
    short,
  }
}

/** Deterministic pseudo-random float in [0, 1) keyed on session + turn for conservative judge noise. */
function detNoise(seed: string): number {
  const h = createHash('sha256').update(seed).digest()
  return (h.readUInt32BE(0) >>> 0) / 0x1_0000_0000
}

/**
 * Simulates the dynamic controller from `code-mode/hooks/dynamic.ts` over the same corpus.
 * - `useSidecar: false`: pure 0-API-cost deterministic signals + cache-aware thresholds + partial compaction.
 * - `useSidecar: true`: adds conservative noisy simulation of `$.model.fork` (warm) / Haiku digest (cold)
 *   and Haiku `prompt.submit` topic-shift scoring, charging FULL Anthropic-weighted sidecar token cost.
 */
function simulateDynamic(
  sessions: readonly SessionTimeline[],
  opts: { name: string; stripMarks: boolean; useSidecar: boolean; partialCompact: boolean },
): PolicyResult {
  const long = emptyBucket()
  const short = emptyBucket()
  let longCount = 0
  let shortCount = 0
  let tp = 0
  let fp = 0
  let fn = 0
  let tn = 0

  for (const s of sessions) {
    const isLong = s.peakTokens >= 100_000 || s.observedCompacts > 0
    if (isLong) longCount++
    else shortCount++
    const bucket = isLong ? long : short

    let simTokens = s.baseTokens
    let prevStepTs = 0
    let prevTtlMs = 3_600_000
    let cacheValid = false
    let currentMark: Mark | null = null
    let dyn: DynamicState = { ...emptyDynamicState }
    let messageCount = 0
    let pendingMissedBoundarySteps = -1
    let activeToolResultTokens = 0
    const haikuRatio = haikuCostRatio(s.model)

    for (const t of s.turns) {
      // Simulate prompt.submit topic-shift detection BEFORE the turn runs
      const nowStart = t.startTs || prevStepTs
      const cacheAtSubmit: CacheStatus = {
        isWarm: cacheValid && (prevStepTs === 0 || nowStart - prevStepTs <= prevTtlMs),
        remainingMs: cacheValid && prevStepTs > 0 ? Math.max(0, prevStepTs + prevTtlMs - nowStart) : 0,
        isExpiringSoon: !cacheValid || (prevStepTs > 0 && prevStepTs + prevTtlMs - nowStart <= 180_000),
        ttlMs: prevTtlMs,
      }
      const isBloatStart = simTokens - s.baseTokens >= 40_000 && activeToolResultTokens / Math.max(1, simTokens - s.baseTokens) >= 0.55
      const thresholdsStart = effectiveThresholds(DEFAULT_LIMITS, {
        autoCompactThreshold: AUTO_COMPACT_WINDOW,
        baseTokens: s.baseTokens,
        breakdown: isBloatStart
          ? ({
              autoCompactThreshold: AUTO_COMPACT_WINDOW,
              messageBreakdown: { toolCallTokens: 0, toolResultTokens: activeToolResultTokens, assistantMessageTokens: Math.max(1, simTokens - s.baseTokens - activeToolResultTokens), userMessageTokens: 1000 },
            } as never)
          : undefined,
      })

      dyn = { ...dyn, phase: dyn.recentFailure || dyn.phase === 'debugging' ? 'debugging' : 'working', pendingTopicShift: null, commitInTurn: false }
      if (t.isUserRequest && !t.isFromAgent && t.userText.length >= 12) {
        const cand = topicShiftCandidate(t.userText, dyn, simTokens, thresholdsStart, nowStart, cacheAtSubmit)
        if (cand.shouldScore) {
          let isShift = cand.deterministicShift
          if (opts.useSidecar) {
            // Bill Haiku prompt.submit topic-shift call (~1200 input + 60 output)
            bucket.sidecarCalls++
            bucket.weightedTokens.sidecar += haikuRatio * (1_200 * WEIGHT_INPUT + 60 * WEIGHT_OUTPUT)
            // Conservative simulated Haiku verdict: 92% recall on real shifts, 4% FP on non-shifts
            const roll = detNoise(`topic:${s.id}:${t.index}`)
            isShift = t.gtTopicShiftIn ? roll < 0.92 : roll < 0.04
          }
          if (isShift) {
            dyn = {
              ...dyn,
              lastSplit: {
                messageIndex: Math.max(2, messageCount),
                tokensAtSplit: Math.max(0, simTokens - s.baseTokens),
                kind: 'topic_shift',
                summary: `Topic shift: ${cand.reason}`,
                at: nowStart,
              },
              pendingTopicShift: { relevance: 'summary_only', isNewTask: true, reason: cand.reason, at: nowStart },
              stretchKeywords: extractStretchKeywords(t.userText),
            }
          }
        }
        // Track zero-cooperation topic-shift accuracy when marks are stripped and context >= floor
        if (opts.stripMarks && simTokens >= thresholdsStart.floorTokens) {
          const predictedShift = dyn.pendingTopicShift !== null
          if (t.gtTopicShiftIn && predictedShift) tp++
          else if (!t.gtTopicShiftIn && predictedShift) fp++
          else if (t.gtTopicShiftIn && !predictedShift) fn++
          else tn++
        }
      }

      messageCount += 1 // user prompt message
      const turnStartTokens = simTokens
      let nudgedInTurn = false
      let nudgeCountdown = -1

      for (const st of t.steps) {
        bucket.steps++
        messageCount += 2 // assistant + tool_result
        const nextTokens = simTokens + st.rawDelta
        const cold = !cacheValid || (prevStepTs > 0 && st.ts - prevStepTs > prevTtlMs)
        const writeWeight = st.ttlMs >= 3_600_000 ? WEIGHT_CACHE_WRITE_1H : WEIGHT_CACHE_WRITE_5M
        if (cold) {
          bucket.weightedTokens.main += nextTokens * writeWeight + st.outputTokens * WEIGHT_OUTPUT
        } else {
          bucket.weightedTokens.main += simTokens * WEIGHT_CACHE_READ + Math.max(0, nextTokens - simTokens) * writeWeight + st.outputTokens * WEIGHT_OUTPUT
        }
        simTokens = nextTokens
        activeToolResultTokens += Math.round(st.toolResultChars / 4)
        prevStepTs = st.ts
        prevTtlMs = st.ttlMs
        cacheValid = true

        if (simTokens >= 100_000) bucket.stepsOver100k++
        if (simTokens >= 200_000) bucket.stepsOver200k++

        if (!opts.stripMarks && st.markCall) {
          currentMark = {
            state: st.markCall.state,
            focus: 'x'.repeat(st.markCall.focusLen),
            resume: st.markCall.resume,
            ...(st.markCall.state === 'boundary' && st.markCall.userStepsLen > 0 ? { userSteps: 'x'.repeat(st.markCall.userStepsLen) } : {}),
          }
          if (st.markCall.state === 'busy') {
            dyn = {
              ...dyn,
              busySetAt: Math.max(st.ts, (dyn.lastSplit?.at ?? 0) + 1, (dyn.pendingTopicShift?.at ?? 0) + 1),
              commitInTurn: false,
              pendingTopicShift: null,
              phase: dyn.phase === 'boundary' ? 'working' : dyn.phase,
            }
          }
        }

        // Deterministic live tracking inside turn: commits & shell failures
        if (st.hadCommit) {
          dyn = {
            ...dyn,
            commitInTurn: true,
            recentFailure: false,
            phase: 'boundary',
            lastSplit: {
              messageIndex: Math.max(2, messageCount),
              tokensAtSplit: Math.max(0, simTokens - s.baseTokens),
              kind: 'commit',
              summary: 'Committed work',
              at: st.ts,
            },
            stretchKeywords: [],
          }
        } else if (st.shellFailedWithText) {
          dyn = { ...dyn, recentFailure: true, phase: 'debugging' }
        } else if (st.shellSucceeded) {
          dyn = { ...dyn, recentFailure: false, phase: 'working' }
        }

        // Dynamic mid-turn checkpoint nudge: fires ONLY when marks are enabled (`!opts.stripMarks`)
        // at warmBoundaryTokens on a commit or at nudgeTokens (non-agent, non-debugging, not busy).
        if (!opts.stripMarks && !t.isFromAgent && currentMark?.state !== 'busy' && !dyn.recentFailure && dyn.phase !== 'debugging') {
          if (st.hadCommit && simTokens >= thresholdsStart.warmBoundaryTokens && !nudgedInTurn) {
            nudgedInTurn = true
            if (detNoise(`dyn-commit-nudge:${s.id}:${t.index}:${bucket.steps}`) < 0.85) nudgeCountdown = 1
          } else if (simTokens >= thresholdsStart.nudgeTokens && !nudgedInTurn) {
            nudgedInTurn = true
            if (detNoise(`dyn-nudge:${s.id}:${t.index}:${bucket.steps}`) < 0.85) nudgeCountdown = 2
          }
        }
        if (nudgeCountdown > 0) nudgeCountdown--
        if (nudgeCountdown === 0 && !dyn.recentFailure && dyn.phase !== 'debugging' && currentMark?.state !== 'busy') {
          nudgeCountdown = -1
          bucket.compactions.total++
          // Model-emitted boundary+resume mark without explicit userSteps falls back to summary in dynamic mode.
          const hasExplicitSteps = currentMark?.state === 'boundary' && typeof currentMark.userSteps === 'string' && currentMark.userSteps.trim().length > 0
          if (hasExplicitSteps) {
            bucket.compactions.fullPointer++
            simTokens = s.baseTokens + 3_500
          } else {
            bucket.compactions.fullSummary++
            bucket.weightedTokens.summarizer += simTokens * WEIGHT_CACHE_READ + 3_000 * WEIGHT_OUTPUT
            simTokens = s.baseTokens + 12_000
          }
          activeToolResultTokens = 0
          cacheValid = false
          currentMark = null
          nudgedInTurn = false
          dyn = { ...emptyDynamicState, lastActivityAt: st.ts }
          messageCount = 2
          pendingMissedBoundarySteps = -1
          continue
        }

        if (pendingMissedBoundarySteps >= 0) {
          pendingMissedBoundarySteps++
          if (pendingMissedBoundarySteps === 5) {
            bucket.mistimed.missedNonCommitBoundaries++
            bucket.mistimed.total++
            pendingMissedBoundarySteps = -1
          }
        }

        // Mid-turn auto-compact hard limit
        if (simTokens >= AUTO_COMPACT_WINDOW) {
          bucket.compactions.total++
          bucket.compactions.autoHard++
          bucket.compactions.fullSummary++
          bucket.mistimed.blindFallbacks++
          bucket.mistimed.total++
          if (t.gtUnfinishedFailure) {
            bucket.mistimed.midDebuggingCuts++
            bucket.mistimed.total++
          }
          bucket.weightedTokens.summarizer += simTokens * WEIGHT_CACHE_READ + 3_000 * WEIGHT_OUTPUT
          simTokens = s.baseTokens + 12_000
          activeToolResultTokens = 0
          cacheValid = false
          currentMark = null
          nudgedInTurn = false
          nudgeCountdown = -1
          dyn = { ...emptyDynamicState, lastActivityAt: st.ts }
          messageCount = 2
          pendingMissedBoundarySteps = -1
        }
      }

      // Update stretch keywords from turn
      dyn = {
        ...dyn,
        stretchKeywords: mergeKeywords(dyn.stretchKeywords, t.gtKeywords.slice(0, 12)),
        lastActivityAt: t.endTs || prevStepTs,
        turnsSinceCompact: dyn.turnsSinceCompact + 1,
      }

      // End-of-turn cache & threshold evaluation
      const nowEnd = t.endTs || prevStepTs
      const nextTurnGapMs = s.turns[t.index + 1]?.startTs && nowEnd > 0 ? s.turns[t.index + 1]!.startTs - nowEnd : 0
      // At turn end, promptCache is warm right after the response (remainingMs = prevTtlMs > 180s cutoff for both 5m and 1h TTLs).
      const cacheAtEnd: CacheStatus = {
        isWarm: cacheValid,
        remainingMs: prevTtlMs,
        isExpiringSoon: !cacheValid,
        ttlMs: prevTtlMs,
      }
      const isBloatEnd = simTokens - s.baseTokens >= 40_000 && activeToolResultTokens / Math.max(1, simTokens - s.baseTokens) >= 0.55
      const thresholdsEnd = effectiveThresholds(DEFAULT_LIMITS, {
        autoCompactThreshold: AUTO_COMPACT_WINDOW,
        baseTokens: s.baseTokens,
        breakdown: isBloatEnd
          ? ({
              autoCompactThreshold: AUTO_COMPACT_WINDOW,
              messageBreakdown: { toolCallTokens: 0, toolResultTokens: activeToolResultTokens, assistantMessageTokens: Math.max(1, simTokens - s.baseTokens - activeToolResultTokens), userMessageTokens: 1000 },
            } as never)
          : undefined,
      })

      // Optional sidecar turn-end judge: fast Haiku digest classifier (~80x cheaper than Opus fork!)
      let judge: ForkJudgeVerdict | null = null
      if (opts.useSidecar && shouldRunTurnJudge(currentMark, dyn, simTokens, thresholdsEnd, cacheAtEnd, nowEnd)) {
        bucket.sidecarCalls++
        // Haiku $.model.complete over ~2,500-token structured digest + 180 output tokens
        bucket.weightedTokens.sidecar += haikuRatio * (2_500 * WEIGHT_INPUT + 180 * WEIGHT_OUTPUT)
        dyn = { ...dyn, lastJudgeAt: nowEnd, lastJudgeTokens: simTokens }
        // Conservative simulated judge (no 100% oracle: 92% recall on debugging, 90% on boundaries, 5% FP)
        const roll = detNoise(`judge:${s.id}:${t.index}`)
        if (t.gtUnfinishedFailure) {
          judge = roll < 0.92
            ? { state: 'mid_debugging', keepFromLastUserTurns: 1, focus: 'Active debugging', userSteps: '' }
            : { state: 'active_work', keepFromLastUserTurns: 0, focus: '', userSteps: '' }
        } else if (t.gtNonCommitBoundary || t.gtHasCommit) {
          judge = roll < 0.90
            ? { state: 'task_done', keepFromLastUserTurns: 0, focus: 'x'.repeat(240), userSteps: '' }
            : { state: 'active_work', keepFromLastUserTurns: 0, focus: '', userSteps: '' }
        } else {
          judge = roll < 0.05
            ? { state: 'milestone_saved', keepFromLastUserTurns: 1, focus: 'x'.repeat(220), userSteps: '' }
            : { state: 'active_work', keepFromLastUserTurns: 0, focus: '', userSteps: '' }
        }
        dyn = applyJudgeToState(dyn, judge, messageCount, simTokens, s.baseTokens, nowEnd)
      }

      // Zero-cooperation detection accuracy on non-commit boundaries and debugging turns
      if (opts.stripMarks && simTokens >= thresholdsEnd.floorTokens) {
        if (t.gtUnfinishedFailure) {
          const protectedDebug = dyn.recentFailure || judge?.state === 'mid_debugging'
          if (protectedDebug) tp++
          else fn++
        } else if (t.gtNonCommitBoundary) {
          const detected = dyn.pendingTopicShift !== null || judge?.state === 'task_done' || judge?.state === 'milestone_saved'
          if (detected) tp++
          else fn++
        }
      }

      const decision = dynamicTurnDecision({
        currentMark,
        state: dyn,
        tokens: simTokens,
        isAborted: false,
        thresholds: thresholdsEnd,
        cache: cacheAtEnd,
        judge,
        partialCompact: opts.partialCompact,
      })
      currentMark = decision.nextMark

      // Model realistic partial split availability (mirrors safeSplitIndex requiring >=2 user turns / >=4 msgs)
      const canSplitPartial = messageCount >= 4 && t.index > 0
      const resolvedAction =
        decision.action === 'compact_partial' && !canSplitPartial
          ? decision.skipOnMissingSplit
            ? 'none'
            : 'compact_full'
          : decision.action

      if (resolvedAction === 'compact_full') {
        bucket.compactions.total++
        const isBlind = decision.reason.startsWith('dynamic-soft')
        if (isBlind) {
          bucket.compactions.softNoMark++
          bucket.mistimed.blindFallbacks++
          bucket.mistimed.total++
        }
        const hasVerified = decision.hasVerifiedUserSteps === true
        let focusLen = decision.effectiveMark?.focus.trim().length ?? 0
        // Timeout-bounded Haiku handoff enrichment (`runForkHandoff`): enriches focus/steps without claiming userSteps completeness
        if (shouldSynthesizeForkFocus(true, decision.effectiveMark, cacheAtEnd, opts.useSidecar, hasVerified)) {
          bucket.sidecarCalls++
          bucket.weightedTokens.sidecar += haikuRatio * (2_200 * WEIGHT_INPUT + 220 * WEIGHT_OUTPUT)
          focusLen = Math.max(focusLen, 300)
        }
        const usesPointer =
          decision.effectiveMark?.state === 'boundary' &&
          hasVerified &&
          focusLen >= 200 &&
          !t.gtUnfinishedFailure
        if (usesPointer) {
          bucket.compactions.fullPointer++
          simTokens = s.baseTokens + 3_500
        } else {
          bucket.compactions.fullSummary++
          bucket.weightedTokens.summarizer += simTokens * WEIGHT_CACHE_READ + 3_000 * WEIGHT_OUTPUT
          simTokens = s.baseTokens + 12_000
        }
        if (t.gtUnfinishedFailure) {
          bucket.mistimed.midDebuggingCuts++
          bucket.mistimed.total++
        }
        activeToolResultTokens = 0
        cacheValid = false
        messageCount = 2
        dyn = { ...emptyDynamicState, lastActivityAt: nowEnd }
        pendingMissedBoundarySteps = -1
      } else if (resolvedAction === 'compact_partial') {
        bucket.compactions.total++
        // Partial compaction keeps active tail verbatim (either post-split or current turn)
        const deadTokens =
          decision.splitMessageIndex !== undefined && dyn.lastSplit
            ? Math.min(Math.max(0, simTokens - s.baseTokens), dyn.lastSplit.tokensAtSplit)
            : Math.max(0, turnStartTokens - s.baseTokens)
        const activeTailTokens = Math.max(4_000, Math.min(simTokens - s.baseTokens - deadTokens, 45_000))
        const hasVerified = decision.hasVerifiedUserSteps === true
        let focusLen = decision.effectiveMark?.focus.trim().length ?? 0
        if (shouldSynthesizeForkFocus(true, decision.effectiveMark, cacheAtEnd, opts.useSidecar, hasVerified)) {
          bucket.sidecarCalls++
          bucket.weightedTokens.sidecar += haikuRatio * (2_200 * WEIGHT_INPUT + 220 * WEIGHT_OUTPUT)
          focusLen = Math.max(focusLen, 300)
        }
        const usesPointer =
          decision.effectiveMark?.state === 'boundary' &&
          !decision.reason.startsWith('dynamic-soft') &&
          hasVerified &&
          focusLen >= 200
        if (usesPointer) {
          bucket.compactions.partialPointer++
          simTokens = s.baseTokens + 3_500 + activeTailTokens
        } else {
          bucket.compactions.partialSummary++
          bucket.weightedTokens.summarizer += deadTokens * WEIGHT_CACHE_READ + 2_500 * WEIGHT_OUTPUT
          simTokens = s.baseTokens + 10_000 + activeTailTokens
        }
        // Notice: partial compaction does NOT count as a mid-debugging cut because the active failing turn stays verbatim!
        if (decision.reason.startsWith('dynamic-soft')) {
          bucket.compactions.softNoMark++
          bucket.mistimed.blindFallbacks++
          bucket.mistimed.total++
        }
        activeToolResultTokens = Math.round(activeToolResultTokens * 0.25)
        cacheValid = false
        messageCount = 4
        dyn = {
          ...dyn,
          lastSplit: null,
          pendingTopicShift: null,
          turnsSinceCompact: 0,
          commitInTurn: false,
          lastActivityAt: nowEnd,
        }
        pendingMissedBoundarySteps = -1
      } else {
        // Not compacted this turn: check if a non-commit boundary was left uncompacted past warmBoundaryTokens
        if (t.gtNonCommitBoundary && simTokens >= thresholdsEnd.warmBoundaryTokens && pendingMissedBoundarySteps < 0) {
          pendingMissedBoundarySteps = 0
        }
        // Idle cache-expiry pre-compaction (`$.clock.after(expiresAt - 120_000)`):
        // If the session sits idle until 2 minutes before cache expiry, the timer fires while the cache is still warm.
        // Only on a 1-hour cache, as in `armIdleCacheTimer`.
        if (prevTtlMs >= 3_600_000 && nextTurnGapMs >= prevTtlMs - 120_000) {
          const idle = shouldIdlePreCompact({
            currentMark,
            state: dyn,
            tokens: simTokens,
            thresholds: thresholdsEnd,
            isFromAgent: t.isFromAgent,
            partialCompact: opts.partialCompact,
          })
          const isProtectedIdle =
            currentMark?.state === 'busy' || dyn.recentFailure || dyn.phase === 'debugging' || dyn.phase === 'waiting'
          const idleCanPartial = idle.partial && canSplitPartial
          if (idle.compact && (!idle.partial || idleCanPartial || !isProtectedIdle)) {
            bucket.compactions.total++
            // Runtime allows idle pointer-only ONLY when an explicit boundary mark stated `userSteps`.
            const idlePointer =
              currentMark?.state === 'boundary' &&
              typeof currentMark.userSteps === 'string' &&
              currentMark.userSteps.trim().length > 0 &&
              currentMark.focus.trim().length >= 200 &&
              !t.gtUnfinishedFailure
            if (idleCanPartial) {
              const deadTokens =
                idle.splitMessageIndex !== undefined && dyn.lastSplit
                  ? Math.min(Math.max(0, simTokens - s.baseTokens), dyn.lastSplit.tokensAtSplit)
                  : Math.max(0, turnStartTokens - s.baseTokens)
              const activeTailTokens = Math.max(4_000, Math.min(simTokens - s.baseTokens - deadTokens, 40_000))
              if (idlePointer) {
                bucket.compactions.partialPointer++
                simTokens = s.baseTokens + 3_500 + activeTailTokens
              } else {
                bucket.compactions.partialSummary++
                bucket.weightedTokens.summarizer += deadTokens * WEIGHT_CACHE_READ + 2_500 * WEIGHT_OUTPUT
                simTokens = s.baseTokens + 10_000 + activeTailTokens
              }
            } else {
              if (idlePointer) {
                bucket.compactions.fullPointer++
                simTokens = s.baseTokens + 3_500
              } else {
                bucket.compactions.fullSummary++
                bucket.weightedTokens.summarizer += simTokens * WEIGHT_CACHE_READ + 3_000 * WEIGHT_OUTPUT
                simTokens = s.baseTokens + 12_000
              }
            }
            activeToolResultTokens = Math.round(activeToolResultTokens * 0.2)
            cacheValid = false
            dyn = { ...dyn, lastSplit: null, pendingTopicShift: null, turnsSinceCompact: 0, commitInTurn: false }
            pendingMissedBoundarySteps = -1
          }
        }
      }
    }
  }

  for (const b of [long, short]) {
    b.weightedTokens.main = Math.round(b.weightedTokens.main)
    b.weightedTokens.summarizer = Math.round(b.weightedTokens.summarizer)
    b.weightedTokens.sidecar = Math.round(b.weightedTokens.sidecar)
    b.weightedTokens.total = b.weightedTokens.main + b.weightedTokens.summarizer + b.weightedTokens.sidecar
  }

  const totalDet = tp + fp + fn + tn
  return {
    policy: opts.name,
    sessions: { total: sessions.length, long: longCount, short: shortCount },
    long,
    short,
    ...(opts.stripMarks && totalDet > 0
      ? {
          zeroCoopDetection: {
            truePositives: tp,
            falsePositives: fp,
            falseNegatives: fn,
            trueNegatives: tn,
            accuracy: Number(((tp + tn) / totalDet).toFixed(4)),
            precision: tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : 1,
            recall: tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(4)) : 1,
          },
        }
      : {}),
  }
}

// --- Main ---
const files = collectTranscripts(PROJECTS_DIR)
const corpusHash = createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 16)
const sessions: SessionTimeline[] = []
for (const f of files) {
  const parsed = parseSession(f)
  if (parsed) sessions.push(parsed)
}

const baseline = simulateBaseline(sessions, false)
const baselineNoMark = simulateBaseline(sessions, true)
const dynDet = simulateDynamic(sessions, { name: 'dynamic-v2-det', stripMarks: false, useSidecar: false, partialCompact: true })
const dynSidecar = simulateDynamic(sessions, { name: 'dynamic-v2-sidecar', stripMarks: false, useSidecar: true, partialCompact: true })
const dynDetNoMark = simulateDynamic(sessions, { name: 'dynamic-v2-det-no-mark', stripMarks: true, useSidecar: false, partialCompact: true })
const dynSidecarNoMark = simulateDynamic(sessions, { name: 'dynamic-v2-sidecar-no-mark', stripMarks: true, useSidecar: true, partialCompact: true })

// Corpus ground-truth summary
let gtCommits = 0
let gtNonCommitBoundaries = 0
let gtTopicShifts = 0
let gtUnfinishedFailures = 0
for (const s of sessions) {
  for (const t of s.turns) {
    if (t.gtHasCommit) gtCommits++
    if (t.gtNonCommitBoundary) gtNonCommitBoundaries++
    if (t.gtTopicShiftIn) gtTopicShifts++
    if (t.gtUnfinishedFailure) gtUnfinishedFailures++
  }
}

const report = {
  window: { since: SINCE_ISO, until: UNTIL_ISO },
  corpus: {
    files: files.length,
    parsedSessions: sessions.length,
    hash: corpusHash,
    groundTruth: {
      commitTurns: gtCommits,
      nonCommitBoundaries: gtNonCommitBoundaries,
      topicShifts: gtTopicShifts,
      unfinishedFailureTurns: gtUnfinishedFailures,
    },
  },
  results: [baseline, baselineNoMark, dynDet, dynSidecar, dynDetNoMark, dynSidecarNoMark],
}

if (SAVE_BASELINE) {
  const projectsRoot = existsSync(PROJECTS_DIR) ? realpathSync(PROJECTS_DIR) : resolve(PROJECTS_DIR)
  const rawSavePath = resolve(SAVE_BASELINE)
  const parentReal = realpathSync(dirname(rawSavePath))
  const canonicalSavePath = join(parentReal, relative(dirname(rawSavePath), rawSavePath))
  if (canonicalSavePath === projectsRoot || canonicalSavePath.startsWith(projectsRoot + sep)) {
    throw new Error(`Refusing to write --save inside transcript directory: ${canonicalSavePath}`)
  }
  try {
    lstatSync(canonicalSavePath)
    throw new Error(`Refusing to overwrite existing path (including symlinks): ${canonicalSavePath}`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }
  writeFileSync(canonicalSavePath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2))
} else {
  const baseTokens = baseline.long.weightedTokens.total
  const baseMistimed = baseline.long.mistimed.total
  console.log(`Corpus: ${sessions.length}/${files.length} sessions (${SINCE_ISO.slice(0, 10)} .. ${UNTIL_ISO.slice(0, 10)}, sha256:${corpusHash})`)
  console.log(`Ground truth: ${gtCommits} commit turns, ${gtNonCommitBoundaries} non-commit boundaries, ${gtTopicShifts} topic shifts, ${gtUnfinishedFailures} unfinished-failure turns`)
  console.log('')
  for (const r of report.results) {
    const tokDelta = ((r.long.weightedTokens.total - baseTokens) / baseTokens) * 100
    const misDelta = ((r.long.mistimed.total - baseMistimed) / Math.max(1, baseMistimed)) * 100
    console.log(`=== ${r.policy} ===`)
    console.log(`  Long (${r.sessions.long} sessions, ${r.long.steps} steps):`)
    console.log(`    steps >=100k: ${r.long.stepsOver100k} | >=200k: ${r.long.stepsOver200k}`)
    console.log(`    compactions: ${r.long.compactions.total} (ptr:${r.long.compactions.fullPointer} sum:${r.long.compactions.fullSummary} partialPtr:${r.long.compactions.partialPointer} partialSum:${r.long.compactions.partialSummary} softNoMark:${r.long.compactions.softNoMark} auto:${r.long.compactions.autoHard})`)
    console.log(`    mistimed: ${r.long.mistimed.total} (${misDelta >= 0 ? '+' : ''}${misDelta.toFixed(1)}% vs base) [midDebug:${r.long.mistimed.midDebuggingCuts} blind:${r.long.mistimed.blindFallbacks} missedNonCommit:${r.long.mistimed.missedNonCommitBoundaries}]`)
    console.log(`    weighted tokens: ${(r.long.weightedTokens.total / 1e6).toFixed(2)}M (${tokDelta >= 0 ? '+' : ''}${tokDelta.toFixed(1)}% vs base) [main:${(r.long.weightedTokens.main / 1e6).toFixed(2)}M sum:${(r.long.weightedTokens.summarizer / 1e6).toFixed(2)}M sidecar:${(r.long.weightedTokens.sidecar / 1e6).toFixed(2)}M, sidecarCalls:${r.long.sidecarCalls}]`)
    if (r.zeroCoopDetection) {
      const z = r.zeroCoopDetection
      console.log(`    zero-coop detection: acc=${(z.accuracy * 100).toFixed(1)}% prec=${(z.precision * 100).toFixed(1)}% rec=${(z.recall * 100).toFixed(1)}% (tp:${z.truePositives} fp:${z.falsePositives} fn:${z.falseNegatives} tn:${z.trueNegatives})`)
    }
    console.log(`  Short (${r.sessions.short} sessions, ${r.short.steps} steps): weighted ${(r.short.weightedTokens.total / 1e6).toFixed(2)}M, mistimed ${r.short.mistimed.total}`)
  }
}
