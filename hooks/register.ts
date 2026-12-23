import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginState, Register, SessionCompactResult, StateDollar } from 'claude-code'
import {
  addFile,
  addHostMessage,
  addRequest,
  armedMark,
  commitReminder,
  commitSubjects,
  commitsText,
  compactAtTurnEnd,
  contextNote,
  emptyRecord,
  filesText,
  fitCommitCalls,
  handoffText,
  hasCommittedLine,
  hasErrorText,
  isCommitCall,
  isCommitFound,
  isCommitLogged,
  isGitAnswer,
  isRemindableCommit,
  isUserPrompt,
  lastReply,
  limitOption,
  markInstructions,
  markOwnCompact,
  markResult,
  markSchema,
  nativeHandoffText,
  parseMark,
  pointerAdvice,
  pointerText,
  promptWithNote,
  reflogTimeout,
  report,
  requestsText,
  restoredValue,
  ruleText,
  runGit,
  settleCompaction,
  shellTools,
  shouldNudge,
  shouldRemind,
  sizeLine,
  sizeNudge,
  splitPrompt,
  summaryReason,
  transcriptSearchHow,
  uncommittedText,
  unreadRecord,
  workPart,
  writtenPath,
} from '../code-mode/hooks/logic'
import type { Holds, Limits, Mark, OwnCompact, PointerOutcome, PointerParts, PointerStep, Same, SessionRecord, TurnCells } from '../code-mode/hooks/logic'
import {
  captureDynamicEventOrder,
  clearDynamicCommitHashes,
  compactDynamicAtTurnEnd,
  consumeDynamicReflogCommit,
  dynamicReflogArguments,
  emptyDynamicState,
  extractCommittedHash,
  isAgentOrigin,
  isDryRunCommit,
  markDynamicCommitHashConsumed,
  onDynamicBusyMarked,
  onDynamicCompactionSettled,
  onDynamicPromptSubmit,
  onDynamicTurnStart,
  readUsageWithBreakdown,
  recordShellOutcome,
  restoredDynamicState,
  thresholdsFromUsage,
} from '../code-mode/hooks/dynamic'
import type { DynamicCells, DynamicConfig, DynamicState } from '../code-mode/hooks/dynamic'
import { recallAnswer, recallDescription, recallHow, recallSchema } from './recall'

// The tests and older imports read the logic from here.
export * from '../code-mode/hooks/logic'
export * from '../code-mode/hooks/dynamic'
export * from './recall'

// The last mark the model set in this session. Values are held per session, so sessions do not see
// each other's marks. `mark`, `noted`, `nudged`, `resumes`, `fromAgent`, `sessionRecord` and `commitCalls` are kept with the
// conversation (`lasts: "transcript"`): a resume or a fork brings them back, a rewind puts back what stood at that point,
// and a `/clear` starts them over. Every write of one goes through `turnCells`, `keepRecord` or `keepCommitCalls`, as a
// single write without `lasts` would stop the value coming back. The others last only while one compaction runs, or
// (the transcript path) are read again from each new transcript.
const mark = atom({ plugin: 'compact-timing', key: 'mark' } as const, null as Mark | null)
// Whether this period already had the context note; cleared once the context falls below boundaryTokens.
const noted = atom({ plugin: 'compact-timing', key: 'noted' } as const, false)
// Whether this period already had the size nudge inside a turn; cleared by a compaction.
const nudged = atom({ plugin: 'compact-timing', key: 'nudged' } as const, false)
// Automatic resumes since the user's last request, so a model that always sets `resume` cannot run unattended for long.
const resumes = atom({ plugin: 'compact-timing', key: 'resumes' } as const, 0)
// Whether the newest request came from another agent, which takes the end of the turn as the answer: no resume then.
const fromAgent = atom({ plugin: 'compact-timing', key: 'fromAgent' } as const, false)
const ownCompact = atom({ plugin: 'compact-timing', key: 'ownCompact' } as const, null as OwnCompact)
const pointer = atom({ plugin: 'compact-timing', key: 'pointer' } as const, null as PointerParts | null)
// Only classic hook events carry the transcript path; pointer mode and `recall` record it from SessionStart and UserPromptSubmit.
const transcriptPath = atom({ plugin: 'compact-timing', key: 'transcriptPath' } as const, '')
const sessionRecord = atom({ plugin: 'compact-timing', key: 'sessionRecord' } as const, emptyRecord)
// Pointer mode: the ids of the main agent's shell calls that made a commit by HEAD's reflog (`isCommitLogged`), newest
// last, so the work digest finds a quiet commit. A `/clear` starts it over.
const commitCalls = atom({ plugin: 'compact-timing', key: 'commitCalls' } as const, [] as string[])
// Dynamic mode: kept with the conversation (`lasts: "transcript"`).
const dynamicState = atom({ plugin: 'compact-timing', key: 'dynamicState' } as const, emptyDynamicState)

// The atoms check that the logic's shapes fit the stored ones; this checks the other way, so neither can drift.
type Stored = PluginState['compact-timing']
export type StoredShapesMatch = Holds<
  [
    Same<Stored['mark'], Mark | null>,
    Same<Stored['ownCompact'], OwnCompact>,
    Same<Stored['pointer'], PointerParts | null>,
    Same<Stored['sessionRecord'], SessionRecord>,
    Same<Stored['dynamicState'], DynamicState>,
  ] extends [true, true, true, true, true]
    ? true
    : false
>

/** This plugin's values for the hooks it shares with compact-timing-code-mode. */
function turnCells($: StateDollar): TurnCells {
  return {
    mark: { read: () => read($, mark), update: change => update($, mark, change, { lasts: 'transcript' }) },
    noted: { read: () => read($, noted), update: change => update($, noted, change, { lasts: 'transcript' }) },
    nudged: { read: () => read($, nudged), update: change => update($, nudged, change, { lasts: 'transcript' }) },
    resumes: { read: () => read($, resumes), update: change => update($, resumes, change, { lasts: 'transcript' }) },
    fromAgent: { read: () => read($, fromAgent), update: change => update($, fromAgent, change, { lasts: 'transcript' }) },
    ownCompact: { read: () => read($, ownCompact), update: change => update($, ownCompact, change) },
  }
}

/** Dynamic mode's values for the hooks shared with compact-timing-code-mode. */
function dynCells($: StateDollar): DynamicCells {
  return {
    dyn: { read: () => read($, dynamicState), update: change => update($, dynamicState, change, { lasts: 'transcript' }) },
  }
}

/** Pointer mode's record of the session, kept with the conversation. */
const keepRecord = ($: StateDollar, change: (value: SessionRecord) => SessionRecord) => update($, sessionRecord, change, { lasts: 'transcript' })
/** Pointer mode's commit calls, kept with the conversation. */
const keepCommitCalls = ($: StateDollar, change: (value: string[]) => string[]) => update($, commitCalls, change, { lasts: 'transcript' })

/** The pointer's parts: the mark's focus and open steps, what the plugin recorded, and what git says now. */
async function sessionParts($: EngineInterface, path: string, marked: Mark | null, tokens: number, startedAt: number): Promise<PointerParts> {
  const directory = await $.session.cwd()
  const since = new Date(startedAt).toISOString()
  // The author tells the model's own commits from ones a pull brought in.
  const git = (...gitArguments: string[]) => runGit($, gitArguments, { cwd: directory, timeoutMs: 10_000 })
  // `--no-optional-locks`: a status in the background must not hold the index lock against a `git add` or
  // `git commit` the user or another session runs at that moment. The other two options override settings
  // that would hide untracked files or write a path with other than plain letters as escapes.
  const [run, status] = await Promise.all([
    git('log', `--since=${since}`, '--format=%h %ad %an: %s', '--date=format:%Y-%m-%d %H:%M'),
    git('--no-optional-locks', '-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=normal'),
  ])
  const record = await read($, sessionRecord).catch(() => null)
  return {
    tokens,
    focus: marked?.focus ?? '',
    userSteps: marked?.userSteps ?? '',
    requests: record ? requestsText(record) : unreadRecord,
    files: record ? filesText(record) : unreadRecord,
    // Both fail outside a repository, and the commits part then says why, once. A repository without a
    // commit fails only the log, and there everything is uncommitted.
    uncommitted: isGitAnswer(status) || isGitAnswer(run) ? uncommittedText(status, directory) : '',
    transcriptPath: path,
    commits: commitsText(run, directory, since),
  }
}

/**
 * Adaptive pointer mode: the message added after the summary of a compaction Claude Code started itself, or null when
 * it cannot be made, which must not cost the summary.
 */
async function nativeHandoff($: EngineInterface, marked: Mark | null, searchHow: string): Promise<string | null> {
  try {
    const path = await read($, transcriptPath)
    if (!path) return null
    const usage = await $.session.usage()
    return nativeHandoffText(await sessionParts($, path, marked, usage.context.tokens ?? 0, usage.startedAt), marked?.state, searchHow)
  } catch (error) {
    $.ui.log(`compact-timing: could not add the pointer's parts to this summary (${error instanceof Error ? error.message : String(error)})`)
    return null
  }
}

// Pointer mode at a boundary: the compaction hook answers with these parts in place of the summarizer. Without them
// (no mode, no mark, no focus, no transcript path, a failure here) the same `/compact` makes a summary. Adaptive pointer
// mode stores them without a mark too, at the soft limit, and adds them after that summary.
function pointerStep($: EngineInterface, isAdaptive: boolean): PointerStep {
  return {
    prepare: async (marked, tokens, usage, forced) => {
      let parts: PointerParts | null = null
      if (marked?.state === 'boundary' || (isAdaptive && marked === null)) {
        try {
          const path = await read($, transcriptPath)
          if (!path) {
            $.ui.log('compact-timing: pointer mode has no transcript path for this session, so this compaction makes a summary')
          } else if (!marked?.focus && !isAdaptive && !forced) {
            // Without a focus the pointer would hold no goal and no next step: the summary keeps more. Adaptive pointer
            // mode makes that summary itself and adds the other parts after it.
            $.ui.log('compact-timing: the boundary mark has no focus, so this compaction makes a summary instead of a pointer')
          } else {
            parts = await sessionParts($, path, marked, tokens, usage.startedAt)
            const why = forced ?? (marked === null ? 'no mark was set' : undefined)
            if (why) parts = { ...parts, forced: why }
          }
        } catch (error) {
          report($, `compact-timing: the pointer parts failed, making a plain summary (${error instanceof Error ? error.message : String(error)})`)
        }
      }
      await update($, pointer, () => parts)
      return parts !== null
    },
    clear: async () => {
      await update($, pointer, () => null)
    },
  }
}

export const register: Register = (on, options) => {
  const limits: Limits = {
    boundaryTokens: limitOption(options.boundaryTokens, 200_000),
    softTokens: limitOption(options.softTokens, 300_000),
  }
  let markTool = 'mcp__compact-timing__mark'
  const isContextNoteOn = options.contextNote !== false
  // `plugin configure` stores the boolean even when `--values-stdin` gets the string "true".
  const isPointerMode = options.pointerMode === true
  // On unless set to false: a thin focus or an unfinished step gets a summary with the pointer's parts after it. The
  // engine refuses a value that is not a boolean, by the userConfig type.
  const isAdaptive = isPointerMode && options.adaptivePointer !== false
  const dynamicConfig: DynamicConfig = {
    dynamicMode: options.dynamicMode === true,
    sidecarJudge: options.dynamicMode === true && options.sidecarJudge !== false,
  }
  const isRecallOn = options.recallTool !== false
  let recallTool = 'mcp__compact-timing__recall'
  /** How the plugin's own text says to search the transcript: with the `recall` tool when it is there. */
  const searchHow = () => (isRecallOn ? recallHow(recallTool) : transcriptSearchHow)

  on('session.start', async ($, e, next) => {
    const registered = await $.tool.register({
      name: 'mark',
      description: ruleText(limits, isPointerMode, isAdaptive, dynamicConfig.dynamicMode),
      inputSchema: markSchema(isPointerMode),
      isDeferred: false,
    })
    markTool = registered.tool
    if (isRecallOn) {
      const recall = await $.tool.register({
        name: 'recall',
        description: recallDescription,
        inputSchema: recallSchema,
        isDeferred: false,
        isReadOnly: true,
        isConcurrencySafe: true,
      })
      recallTool = recall.tool
    }
    return next(e)
  })

  if (dynamicConfig.dynamicMode) {
    on('turn.start', async ($, e, next) => {
      if (e.agentId === undefined) {
        await onDynamicTurnStart(dynCells($))
      }
      return next(e)
    })
    on('session.end', async ($, e, next) => {
      await clearDynamicCommitHashes($)
      return next(e)
    })
  }

  if (isPointerMode || isRecallOn) {
    // Recorded on both: `/clear` starts a new transcript, and a plugin enabled mid-session first sees a prompt. Written
    // only when it changed, so a prompt costs a read.
    on('classic.SessionStart', async ($, e, next) => {
      if (e.agent_id === undefined && e.transcript_path && (await read($, transcriptPath).catch(() => '')) !== e.transcript_path)
        await update($, transcriptPath, () => e.transcript_path).catch(() => undefined)
      return next(e)
    })
    on('classic.UserPromptSubmit', async ($, e, next) => {
      if (e.agent_id === undefined && e.transcript_path && (await read($, transcriptPath).catch(() => '')) !== e.transcript_path)
        await update($, transcriptPath, () => e.transcript_path).catch(() => undefined)
      return next(e)
    })
  }

  // A value kept with the conversation comes back as a write the engine makes; it is checked before the hooks use it.
  // Claude Code clears live state itself on `/clear` after `session.end` flushes the ending transcript, so `session.end`
  // must not overwrite kept values (which would erase the old conversation's mark and record if it is later resumed).
  on('state.set', { plugin: 'compact-timing' }, ($, e, next) =>
    next(
      next.origin.plugin === 'engine'
        ? ({ ...e, value: e.key === 'dynamicState' ? restoredDynamicState(e.value) : restoredValue(e.key, e.value) } as typeof e)
        : e,
    ),
  ).catch((_$, e, next) =>
    next.called ? next(e) : next.origin.plugin === 'engine' ? { deny: 'compact-timing: could not check restored state' } : next(e),
  )

  on('tool.call', async ($, e, next) => {
    if (isRecallOn && e.tool === recallTool)
      return { result: await recallAnswer($, e as unknown as { query?: unknown; agentId?: string }, await read($, transcriptPath).catch(() => '')) }
    if (e.tool === markTool) {
      if (e.agentId !== undefined) return { result: 'Only the main conversation sets the compaction mark.' }
      const input = e as unknown as { state?: unknown; focus?: unknown; resume?: unknown; userSteps?: unknown }
      const parsed = parseMark(isPointerMode ? input : { ...input, userSteps: undefined })
      if (!parsed) return { result: 'The mark was not set: state must be `boundary` or `busy`.' }
      const isPointerMark = isPointerMode && parsed.state === 'boundary'
      const usage =
        parsed.resume || parsed.state === 'boundary'
          ? dynamicConfig.dynamicMode
            ? await readUsageWithBreakdown($)
            : await $.session.usage().catch(() => undefined)
          : undefined
      const tokens = usage?.context.tokens
      const activeLimits: Limits = dynamicConfig.dynamicMode
        ? (() => {
            const t = thresholdsFromUsage(limits, usage)
            return { boundaryTokens: t.warmBoundaryTokens, softTokens: t.nudgeTokens }
          })()
        : limits
      const isFromAgent = parsed.state === 'boundary' ? await read($, fromAgent).catch(() => false) : false
      const busyEventAt = dynamicConfig.dynamicMode && parsed.state === 'busy' ? captureDynamicEventOrder() : undefined
      const stored = armedMark(parsed, tokens, activeLimits, isFromAgent)
      const isStored = await turnCells($).mark.update(() => stored).then(() => true, () => false)
      if (!isStored) return { result: 'The mark was not set: the plugin could not store it.' }
      if (dynamicConfig.dynamicMode && parsed.state === 'busy') await onDynamicBusyMarked(dynCells($), busyEventAt)
      // Only when this mark can compact: below boundaryTokens, or at an unknown size, no pointer is made and the
      // advice would be noise. The mark is stored by now, so a failure here must not fail the call.
      let advice: string[] = []
      if (isPointerMark && tokens !== undefined && tokens >= activeLimits.boundaryTokens) {
        try {
          // Without a focus the advice needs no messages.
          advice = pointerAdvice(parsed, parsed.focus ? await $.session.messages() : [], markTool, isAdaptive, isFromAgent)
        } catch {
          advice = []
        }
      }
      return { result: [markResult(parsed, tokens, activeLimits, isFromAgent), ...advice].join('\n') }
    }
    const input = e as unknown as Record<string, unknown>
    const isCommitCommand = isCommitCall(e.tool, input)
    const isShell = shellTools.includes(e.tool)
    // Taken before the hooks beneath and the permission prompt, so the window includes the wait for approval.
    const startedAt = Date.now()
    const result = await next(e)
    // Capture causal order synchronously right when the shell result arrives (BEFORE reflog/usage/mark awaits).
    const shellEventAt = dynamicConfig.dynamicMode && isShell ? captureDynamicEventOrder() : undefined
    if (e.agentId !== undefined || result.deny !== undefined) return result
    const commandStr = String(input.command ?? '')
    if (result.isError) {
      if (dynamicConfig.dynamicMode && isShell && hasErrorText(result.text ?? '')) {
        await recordShellOutcome(dynCells($), { isConfirmedCommit: false, isFailureWithText: true, isSuccess: false, command: commandStr, eventAt: shellEventAt })
      }
      return result
    }
    const isDryRun = isDryRunCommit(commandStr)
    const printedCommit = !isDryRun && hasCommittedLine(result.text)
    if (dynamicConfig.dynamicMode && printedCommit) {
      await markDynamicCommitHashConsumed($, extractCommittedHash(result.text))
    }
    // Pointer mode: whether a commit command actually committed (git commit line or HEAD/worktree reflog).
    const isCommitMade =
      isPointerMode &&
      isCommitCommand &&
      input.run_in_background !== true &&
      (hasCommittedLine(result.text) || (await isCommitFound($, commandStr, startedAt)))
    // Dynamic mode: never credit `--dry-run`, and deduplicate reflog commits by full commit hash (`%H`).
    let isDynamicCommit = false
    if (dynamicConfig.dynamicMode && isCommitCommand && input.run_in_background !== true && !isDryRun) {
      if (printedCommit) {
        isDynamicCommit = true
      } else {
        const dynReflog = await runGit($, dynamicReflogArguments, { timeoutMs: reflogTimeout })
        const endedAt = Date.now()
        const hasSubjects = commitSubjects(commandStr).length > 0
        isDynamicCommit = await consumeDynamicReflogCommit($, dynReflog, startedAt, endedAt, commandStr, hasSubjects)
      }
    }
    if (isPointerMode && isCommitMade)
      await keepCommitCalls($, previous => fitCommitCalls([...(Array.isArray(previous) ? previous : []), e.tool_use_id])).catch(() => undefined)
    if (isPointerMode) {
      const written = writtenPath(e.tool, input)
      if (written !== null) await keepRecord($, previous => addFile(previous, written)).catch(() => undefined)
    }
    const isNudged = await read($, nudged).catch(() => true)
    if (!isCommitCommand && isNudged && !(dynamicConfig.dynamicMode && isShell)) return result
    const [current, usage, isFromAgent] = await Promise.all([
      read($, mark).catch(() => null),
      dynamicConfig.dynamicMode ? readUsageWithBreakdown($) : $.session.usage().catch(() => undefined),
      read($, fromAgent).catch(() => false),
    ])
    const tokens = usage?.context.tokens
    const activeLimits: Limits = dynamicConfig.dynamicMode
      ? (() => {
          const t = thresholdsFromUsage(limits, usage)
          return { boundaryTokens: t.warmBoundaryTokens, softTokens: t.nudgeTokens }
        })()
      : limits
    // The reflog is read in pointer mode and dynamic mode, catching commits whose own output was sent away.
    const isCommitting = isCommitMade || isDynamicCommit || isRemindableCommit(e.tool, input, result.text, current)
    if (dynamicConfig.dynamicMode && isShell) {
      await recordShellOutcome(dynCells($), {
        isConfirmedCommit: isDynamicCommit,
        isFailureWithText: false,
        isSuccess: true,
        command: commandStr,
        eventAt: shellEventAt,
      })
    }
    const context: string[] = []
    const isReminded = isCommitting && shouldRemind(current, tokens, activeLimits)
    if (isReminded) context.push(commitReminder(markTool, current, undefined, isFromAgent))
    // The nudge comes with a commit reminder too, since only it says how many tokens the context holds. The reminder
    // that names `resume` already says to set the mark now, so then only the size is added.
    const isResumeReminded = isReminded && current?.state !== 'busy'
    if (tokens !== undefined && shouldNudge(current, tokens, isNudged, activeLimits)) {
      // Decided inside the write: tool hooks of parallel calls run at the same time, and only one may send the nudge.
      let isFirst = false
      const isStored = await turnCells($).nudged.update(previous => {
        isFirst = !previous
        return true
      }).then(() => true, () => false)
      if (isStored && isFirst) context.push(isResumeReminded ? sizeLine(tokens, isFromAgent) : sizeNudge(tokens, markTool, undefined, isFromAgent))
    }
    return context.length ? { ...result, context: [...(result.context ?? []), ...context] } : result
  })

  // Prompts submitted so far, so a turn end that awaits the sidecar or git sees that a new one came in.
  let promptCount = 0
  on('turn.complete', async ($, e, next) => {
    const promptsAtEnd = promptCount
    const result = await next(e)
    if (e.agentId !== undefined) return result
    if (dynamicConfig.dynamicMode) {
      await compactDynamicAtTurnEnd($, turnCells($), dynCells($), 'compact-timing', limits, e.isAborted === true, dynamicConfig, () => promptCount !== promptsAtEnd, isPointerMode ? pointerStep($, isAdaptive) : undefined)
    } else {
      await compactAtTurnEnd($, turnCells($), 'compact-timing', limits, e.isAborted === true, isPointerMode ? pointerStep($, isAdaptive) : undefined)
    }
    return result
  })

  // Pointer mode records each request the user typed, for the pointer to quote, and the newest message the host sent.
  on('prompt.submit', async ($, e, next) => {
    promptCount++
    // Capture causal order synchronously BEFORE any awaited lookup in `promptWithNote`.
    const promptEventAt = dynamicConfig.dynamicMode && isUserPrompt(e) ? captureDynamicEventOrder() : undefined
    return promptWithNote($, e, next, turnCells($), limits, isContextNoteOn, markTool, async () => {
      const { request, host } = splitPrompt(e.text, e.origin.kind === 'sdk')
      if (isPointerMode && (request !== null || host !== null)) {
        await keepRecord($, previous => {
          const withHost = host === null ? previous : addHostMessage(previous, host)
          return request === null ? withHost : addRequest(withHost, request)
        })
      }
      if (dynamicConfig.dynamicMode && isUserPrompt(e) && request !== null) {
        const fromAgentNow = await isAgentOrigin($, turnCells($))
        return onDynamicPromptSubmit($, request, dynCells($), limits, dynamicConfig, fromAgentNow, promptEventAt)
      }
      return null
    })
  })

  on('command.run', async ($, e, next) => {
    await markOwnCompact(e, turnCells($).ownCompact, 'compact-timing')
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    const cells = turnCells($)
    // Read before `settleCompaction` stores the outcome.
    const isOwnDynamic = dynamicConfig.dynamicMode && (await cells.ownCompact.read().catch(() => null)) === 'pending'
    // Pointer mode answers only the plugin's own `/compact` at a boundary: `pending` and the parts stored for it. Every
    // other compaction (a typed `/compact`, Claude Code's own, a subagent's) goes on to the summarizer.
    let pointed: SessionCompactResult | null = null
    // Adaptive pointer mode: why a summary is made, and the message added after it.
    let handoff: { reason: string; text: string } | null = null
    if (isPointerMode && e.agentId === undefined && e.trigger === 'manual') {
      const [own, parts, commits] = await Promise.all([
        read($, ownCompact).catch(() => null),
        read($, pointer).catch(() => null),
        read($, commitCalls).catch(() => []),
      ])
      // A stored value of another shape finds no commit by the reflog rather than costing the digest.
      const committed = Array.isArray(commits) ? commits.filter(id => typeof id === 'string') : []
      if (own === 'pending' && parts) {
        const reason = parts.forced ?? (isAdaptive ? summaryReason(parts.focus, e.messages, markTool) : null)
        if (reason === null)
          pointed = { messages: [{ role: 'user', text: pointerText(parts, lastReply(e.messages), workPart(e.messages, markTool, committed), searchHow()), toolUses: [] }] }
        else handoff = { reason, text: handoffText(parts, reason, searchHow()) }
      }
    }
    const instructed = pointed ? e : await markInstructions(e, cells.mark, markTool, searchHow())
    const summarized = pointed ?? (await next(instructed))
    // A skipped summary gets nothing added. The handoff goes right after the summary, before any message the engine
    // kept, which keep their handles and stand as the engine has them.
    const withHandoff = (text: string): SessionCompactResult => {
      if (summarized.skip !== undefined) return summarized
      const [summary, ...kept] = summarized.messages
      return { ...summarized, messages: [...(summary ? [summary] : []), { role: 'user', text, toolUses: [] }, ...kept] }
    }
    let result = summarized
    let pointerOutcome: PointerOutcome = pointed !== null ? { isPointer: true } : {}
    if (handoff !== null && summarized.skip === undefined) {
      result = withHandoff(handoff.text)
      pointerOutcome = { summaryReason: handoff.reason }
    } else if (isAdaptive && e.agentId === undefined && e.trigger === 'auto' && summarized.skip === undefined) {
      // Claude Code's own compaction, in the middle of a turn: the only one that reaches a long turn. Added here and
      // not to a `precompute`, whose summary is kept and comes back from `next` in the `auto` run that installs it: the
      // parts are then as of now, and never there twice. The mark is still set, since `settleCompaction` runs after.
      const text = await nativeHandoff($, await cells.mark.read().catch(() => null), searchHow())
      if (text !== null) result = withHandoff(text)
    }
    await settleCompaction(e, result, cells, pointerOutcome)
    if (dynamicConfig.dynamicMode && e.agentId === undefined && e.trigger !== 'precompute' && result.skip === undefined) {
      const now = await $.clock.now().catch(() => Date.now())
      await onDynamicCompactionSettled(dynCells($), {
        preserveProtection: e.trigger === 'manual' && !isOwnDynamic,
        now,
      })
    }
    return result
  })
}
