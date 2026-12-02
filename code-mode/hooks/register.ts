import { atom, read, update } from 'claude-code'
import type { PluginState, Register, StateDollar } from 'claude-code'
import {
  armedMark,
  commitReminder,
  compactAtTurnEnd,
  contextNote,
  hasCommittedLine,
  hasErrorText,
  isCommitCall,
  isRemindableCommit,
  isScriptCallId,
  isUserPrompt,
  limitOption,
  markArgsLine,
  markArgsText,
  markCallOf,
  markInstructions,
  markOwnCompact,
  markResult,
  markSkill,
  markSkillName,
  matchMarkCall,
  maxMarkCalls,
  parseMarkArgs,
  promptWithNote,
  reflogArguments,
  reflogTimeout,
  report,
  restoredValue,
  runGit,
  scriptCommitLogged,
  settleCompaction,
  shellTools,
  shouldNudge,
  shouldRemind,
  sizeLine,
  sizeNudge,
  skillAddResume,
  skillResumeCall,
  splitPrompt,
} from './logic'
import type { Holds, Limits, Mark, MarkCall, OwnCompact, PendingCommand, Same, TurnCells } from './logic'
import {
  applyPartialCompaction,
  armIdleCacheTimer,
  cancelIdleCacheTimer,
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
  readDynamicCompactContext,
  readUsageWithBreakdown,
  recordShellOutcome,
  restoredDynamicState,
  stripDynamicReflogHashes,
  thresholdsFromUsage,
} from './dynamic'
import type { DynamicCells, DynamicConfig, DynamicState, PendingPartial } from './dynamic'

// compact-timing for Code Mode. Claude Code turns Code Mode off when a mod listens to `tool.call` (or another tool
// event), and only a `tool.call` hook can answer a tool a plugin registers. So the model sets the mark with a skill,
// answered in `skill.prompt`, and the reminders ride on `session.append`, which sees each tool call's rows: in Code
// Mode the calls the model's JavaScript made are added after the script ran, with ids that start with `repl_`.
// No pointer mode: in Code Mode those rows hold no output, which its work digest needs.

const plugin = 'compact-timing-code-mode'
// `mark`, `noted`, `nudged`, `resumes` and `fromAgent` are kept with the conversation (`lasts: "transcript"`): a resume or a fork
// brings them back, a rewind puts back what stood at that point, and a `/clear` starts them over. Every write of one goes
// through `turnCells`, as a single write without `lasts` would stop the value coming back. The others last a turn or a
// compaction.
const mark = atom({ plugin: 'compact-timing-code-mode', key: 'mark' } as const, null as Mark | null)
const noted = atom({ plugin: 'compact-timing-code-mode', key: 'noted' } as const, false)
const nudged = atom({ plugin: 'compact-timing-code-mode', key: 'nudged' } as const, false)
const resumes = atom({ plugin: 'compact-timing-code-mode', key: 'resumes' } as const, 0)
const fromAgent = atom({ plugin: 'compact-timing-code-mode', key: 'fromAgent' } as const, false)
const ownCompact = atom({ plugin: 'compact-timing-code-mode', key: 'ownCompact' } as const, null as OwnCompact)
const commands = atom({ plugin: 'compact-timing-code-mode', key: 'commands' } as const, {} as Record<string, PendingCommand>)
const markCalls = atom({ plugin: 'compact-timing-code-mode', key: 'markCalls' } as const, [] as MarkCall[])
/**
 * The main conversation's newest step that ran scripts that may commit: when it started (0 for none), and whether its
 * scripts' commits got their reminder. The scripts of one step get one, which already asks for the mark: a later
 * commit command of them, which may have committed nothing, brings no second one.
 */
type ScriptRun = { startedAt: number; reminded: boolean }
const idleScript: ScriptRun = { startedAt: 0, reminded: false }
const script = atom({ plugin: 'compact-timing-code-mode', key: 'script' } as const, idleScript)
const dynamicState = atom({ plugin: 'compact-timing-code-mode', key: 'dynamicState' } as const, emptyDynamicState)
const pendingPartial = atom({ plugin: 'compact-timing-code-mode', key: 'pendingPartial' } as const, null as PendingPartial)

// The atoms check that the logic's shapes fit the stored ones; these check the other way, so neither can drift.
type Stored = PluginState['compact-timing-code-mode']
export type StoredShapesMatch = Holds<
  [
    Same<Stored['mark'], Mark | null>,
    Same<Stored['ownCompact'], OwnCompact>,
    Same<Stored['markCalls'][number], MarkCall>,
    Same<Stored['commands'][string], PendingCommand>,
    Same<Stored['script'], ScriptRun>,
    Same<Stored['dynamicState'], DynamicState>,
    Same<Stored['pendingPartial'], PendingPartial>,
  ] extends [true, true, true, true, true, true, true]
    ? true
    : false
>

// Kept per session, so a call whose result never came (an interrupted turn) can't grow the stored state without end.
const maxCommands = 50

type Block = { type: string; [key: string]: unknown }

/** A tool result's content as the model reads it. */
const resultText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map(block => (typeof block?.text === 'string' ? block.text : '')).join('\n')
      : ''

/** The content with a text block added: how a note reaches the model with the result of a call it made itself. */
const withText = (content: unknown, text: string): Block[] => [
  // An empty text block is refused by the API: a commit with `-q` prints nothing.
  ...(typeof content === 'string' ? (content === '' ? [] : [{ type: 'text', text: content }]) : Array.isArray(content) ? (content as Block[]) : []),
  { type: 'text', text },
]

/** This plugin's values for the hooks it shares with compact-timing. */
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

function dynCells($: StateDollar): DynamicCells {
  return {
    dyn: { read: () => read($, dynamicState), update: change => update($, dynamicState, change, { lasts: 'transcript' }) },
    partial: { read: () => read($, pendingPartial), update: change => update($, pendingPartial, change) },
  }
}

export const register: Register = (on, options) => {
  const limits: Limits = {
    boundaryTokens: limitOption(options.boundaryTokens, 200_000),
    softTokens: limitOption(options.softTokens, 300_000),
  }
  const isContextNoteOn = options.contextNote !== false
  const dynamicConfig: DynamicConfig = {
    dynamicMode: options.dynamicMode === true,
    sidecarJudge: options.dynamicMode === true && options.sidecarJudge !== false,
    partialCompact: options.dynamicMode === true && options.partialCompact !== false,
  }
  let inTurn = false
  let pendingPrompts = 0
  // Causal order when the current top-level REPL script began, plus tracking of recorded `repl_` shell calls
  // that executed AFTER a `mark busy` Skill call inside the same REPL script.
  let scriptStartOrder = 0
  let seenBusySkillInScript = false
  const scriptCallsAfterBusy = new Set<string>()
  const isBusyForIdle = () => inTurn || pendingPrompts > 0

  if (dynamicConfig.dynamicMode) {
    on('turn.start', async ($, e, next) => {
      if (e.agentId === undefined) {
        inTurn = true
        scriptStartOrder = 0
        seenBusySkillInScript = false
        scriptCallsAfterBusy.clear()
        await onDynamicTurnStart($, dynCells($))
      }
      return next(e)
    })
    on('session.measure', { changed: 'promptCache' }, async ($, e, next) => {
      if (!isBusyForIdle()) await armIdleCacheTimer($, turnCells($), dynCells($), plugin, limits, dynamicConfig, isBusyForIdle)
      return next(e)
    })
    on('session.end', async ($, e, next) => {
      inTurn = false
      pendingPrompts = 0
      scriptStartOrder = 0
      seenBusySkillInScript = false
      scriptCallsAfterBusy.clear()
      await cancelIdleCacheTimer($, true)
      await clearDynamicCommitHashes($)
      return next(e)
    })
  }

  on('session.append', async ($, e, next) => {
    const blocks = (Array.isArray(e.message.content) ? e.message.content : []) as Block[]
    if (e.door === 'response') {
      const uses = blocks.filter(block => block.type === 'tool_use')
      const isSubagent = e.agentId !== undefined
      if (dynamicConfig.dynamicMode && !isSubagent) {
        if (uses.some(use => use.name === 'REPL' && !isScriptCallId(use.id))) {
          scriptStartOrder = captureDynamicEventOrder()
          seenBusySkillInScript = false
          scriptCallsAfterBusy.clear()
        }
        // Track exact intra-script execution order from recorded `repl_` tool_use blocks:
        // a shell call after a `busy` mark Skill call in the same script supersedes that `busy`,
        // while a `busy` Skill call after an earlier shell call clears `scriptCallsAfterBusy`.
        for (const use of uses) {
          if (!isScriptCallId(use.id)) continue
          const input = (use.input ?? {}) as Record<string, unknown>
          if (
            use.name === 'Skill' &&
            (input.skill === markSkill || input.skill === markSkillName) &&
            parseMarkArgs(`${markArgsLine}\n${String(input.args ?? '')}`)?.state === 'busy'
          ) {
            seenBusySkillInScript = true
            scriptCallsAfterBusy.clear()
          } else if (typeof use.id === 'string' && typeof use.name === 'string' && shellTools.includes(use.name)) {
            if (seenBusySkillInScript) scriptCallsAfterBusy.add(use.id)
          }
        }
      }
      const calls = uses.flatMap(use => markCallOf(use, e.agentId) ?? [])
      if (calls.length > 0) await update($, markCalls, previous => [...previous, ...calls].slice(-maxMarkCalls)).catch(() => undefined)
      // Only a script that may commit needs its start time; most Code Mode steps are scripts.
      const isCommitScript = (use: Block) => use.name === 'REPL' && !isScriptCallId(use.id) && String((use.input as { code?: unknown })?.code ?? '').includes('commit')
      if (!isSubagent && uses.some(isCommitScript))
        await update($, script, () => ({ startedAt: Date.now(), reminded: false })).catch(() => undefined)
      const commits = isSubagent
        ? []
        : uses.flatMap(use => {
            const input = (use.input ?? {}) as Record<string, unknown>
            const track =
              typeof use.id === 'string' &&
              typeof use.name === 'string' &&
              (isCommitCall(use.name, input) || (dynamicConfig.dynamicMode && shellTools.includes(use.name) && typeof input.command === 'string'))
            return track ? [[use.id, { tool: use.name as string, command: String(input.command) }] as const] : []
          })
      if (commits.length > 0)
        await update($, commands, previous => Object.fromEntries([...Object.entries(previous), ...commits].slice(-maxCommands))).catch(() => undefined)
      return next(e)
    }
    if (e.door !== 'tool-result') return next(e)
    const results = blocks.filter(block => block.type === 'tool_result' && typeof block.tool_use_id === 'string')
    if (results.length === 0) return next(e)
    // Capture causal order synchronously at hook entry BEFORE any await (commands, usage, reflog).
    const appendEventAt = dynamicConfig.dynamicMode && e.agentId === undefined ? captureDynamicEventOrder() : undefined
    // A direct mark call whose result came while it is still pending never ran the skill: drop it, in any agent, so it
    // can't be matched to a later call. Only a direct call is kept by id, and in Code Mode most calls are a script's.
    const resultIds = new Set(results.map(block => String(block.tool_use_id)))
    const isDirectRow = results.some(block => !isScriptCallId(block.tool_use_id))
    const pendingCalls = isDirectRow ? await read($, markCalls).catch(() => [] as MarkCall[]) : []
    if (pendingCalls.some(call => call.id !== undefined && resultIds.has(call.id)))
      await update($, markCalls, previous => previous.filter(call => call.id === undefined || !resultIds.has(call.id))).catch(() => undefined)
    if (e.agentId !== undefined) return next(e)
    const [pending, isNudged] = await Promise.all([read($, commands).catch(() => ({}) as Stored['commands']), read($, nudged).catch(() => true)])
    const calls = new Map(results.flatMap(block => {
      const call = pending[String(block.tool_use_id)]
      return call === undefined ? [] : [[block, call] as const]
    }))
    // Most results are not a commit, and the nudge comes once: those rows need nothing more.
    if (calls.size === 0 && isNudged) return next(e)
    if (calls.size > 0)
      await update($, commands, previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !resultIds.has(id)))).catch(() => undefined)
    const notes = new Map<Block, string[]>()
    const add = (block: Block, text: string) => notes.set(block, [...(notes.get(block) ?? []), text])
    try {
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
      // The scripts' reminder is given once (`ScriptRun`); also within this row, as the store may fail.
      const isScriptRow = [...calls.keys()].some(block => isScriptCallId(block.tool_use_id))
      const hasScriptCommitCall =
        isScriptRow && [...calls.entries()].some(([block, call]) => isScriptCallId(block.tool_use_id) && isCommitCall(call.tool, { command: call.command }))
      const needScriptRun = isScriptRow && (shouldRemind(current, tokens, activeLimits) || (dynamicConfig.dynamicMode && hasScriptCommitCall))
      const run = needScriptRun ? await read($, script).catch(() => idleScript) : idleScript
      let isScriptReminded = run.reminded
      // A call a script made is recorded with no output, so whether it committed is read from HEAD's reflog since the
      // step started, once for the row. For reminders under a `busy` mark the words are enough; in dynamic mode,
      // confirmed commit evidence is collected independently of reminder thresholds, `busy`, and deduplication gates.
      const reminderStartedAt = isScriptRow && !isScriptReminded && current?.state !== 'busy' ? run.startedAt : 0
      const dynamicStartedAt = dynamicConfig.dynamicMode && hasScriptCommitCall ? run.startedAt : 0
      const startedAt = dynamicStartedAt > 0 ? dynamicStartedAt : reminderStartedAt
      const reflogArgs = dynamicConfig.dynamicMode ? dynamicReflogArguments : reflogArguments
      const reflog = startedAt > 0 ? await runGit($, reflogArgs, { timeoutMs: reflogTimeout }) : null
      const legacyReflog =
        reflog && !('error' in reflog) && dynamicConfig.dynamicMode
          ? { exitCode: reflog.exitCode, stdout: stripDynamicReflogHashes(reflog.stdout) }
          : reflog
      const endedAt = Date.now()
      let resumeReminded: Block | undefined
      for (const [block, call] of calls) {
        const text = resultText(block.content)
        const isCommitCmd = isCommitCall(call.tool, { command: call.command })
        const isScript = isScriptCallId(block.tool_use_id)
        // Recorded script results are appended AFTER the script finishes: calls before a `mark busy` in the same
        // script inherit `scriptStartOrder` (older than `busy`), while calls recorded AFTER `mark busy` in that
        // script use `appendEventAt` (newer than `busy`).
        const callEventAt =
          isScript && scriptStartOrder > 0 && !scriptCallsAfterBusy.has(String(block.tool_use_id))
            ? scriptStartOrder
            : appendEventAt
        if (block.is_error === true) {
          if (dynamicConfig.dynamicMode && hasErrorText(text)) {
            await recordShellOutcome($, dynCells($), { isConfirmedCommit: false, isFailureWithText: true, isSuccess: false, command: call.command, eventAt: callEventAt })
          }
          continue
        }
        const logged = legacyReflog !== null && isScript && isCommitCmd ? scriptCommitLogged(legacyReflog, startedAt, endedAt, call.command) : null
        // Dynamic mode requires call-attributable commit evidence (unquoted non-dry-run git commit output line,
        // or a unique unconsumed hash/subject-matched reflog entry for this specific call).
        const isDryRun = isDryRunCommit(call.command)
        const printedCommit = isCommitCmd && !isDryRun && hasCommittedLine(text)
        if (dynamicConfig.dynamicMode && printedCommit) {
          await markDynamicCommitHashConsumed($, extractCommittedHash(text))
        }
        const isConfirmedCommit =
          dynamicConfig.dynamicMode &&
          isCommitCmd &&
          !isDryRun &&
          (printedCommit || (isScript && (await consumeDynamicReflogCommit($, reflog, startedAt, endedAt, call.command, true))))
        const reminderLogged = reminderStartedAt > 0 ? logged : null
        const isCommitted = isCommitCmd && (reminderLogged ?? isRemindableCommit(call.tool, { command: call.command }, text, current))
        if (dynamicConfig.dynamicMode) {
          await recordShellOutcome($, dynCells($), { isConfirmedCommit, isFailureWithText: false, isSuccess: true, command: call.command, tokens, eventAt: callEventAt })
        }
        if (!isCommitted || !shouldRemind(current, tokens, activeLimits)) continue
        if (isScript && isScriptReminded) continue
        if (isScript) {
          isScriptReminded = true
          // Decided inside the write: another row of the step's scripts may be judged at the same time.
          let isFirst = true
          const isStored = await update($, script, previous => {
            isFirst = !previous.reminded
            return { ...previous, reminded: true }
          }).then(() => true, () => false)
          if (isStored && !isFirst) continue
        }
        add(block, commitReminder(markSkillName, current, skillAddResume, isFromAgent))
        if (current?.state !== 'busy') resumeReminded ??= block
      }
      // The nudge comes with a commit reminder too, since only it says how many tokens the context holds. The reminder
      // that names `resume` already says to set the mark now, so then only the size is added, in the same note.
      if (tokens !== undefined && shouldNudge(current, tokens, isNudged, activeLimits)) {
        // Decided inside the write: rows of parallel calls arrive at the same time, and only one may send the nudge.
        let isFirst = false
        const isStored = await turnCells($).nudged.update(previous => {
          isFirst = !previous
          return true
        }).then(() => true, () => false)
        const last = results[results.length - 1]
        if (isStored && isFirst && resumeReminded) add(resumeReminded, sizeLine(tokens, isFromAgent))
        else if (isStored && isFirst && last) add(last, sizeNudge(tokens, markSkillName, skillResumeCall, isFromAgent))
      }
    } catch {
      return next(e)
    }
    if (notes.size === 0) return next(e)
    // A call the model's JavaScript made is recorded after the script's result went back, so its row is not read: the
    // note goes in a row of its own. A direct call's result is read, and the note goes in it, where it cannot come
    // between the results of parallel calls.
    const later: string[] = []
    const content = blocks.map(block => {
      const texts = notes.get(block)
      if (texts === undefined) return block
      if (isScriptCallId(block.tool_use_id)) {
        later.push(...texts)
        return block
      }
      return { ...block, content: withText(block.content, texts.join('\n')) }
    })
    const result = await next({ ...e, message: { ...e.message, content } } as typeof e)
    if (later.length > 0)
      await $.session
        .append({ message: { type: 'user', content: [{ type: 'text', text: later.join('\n') }] } })
        .catch(error => report($, `${plugin}: the reminder failed (${error instanceof Error ? error.message : String(error)})`))
    return result
  })

  on('skill.prompt', async ($, e, next) => {
    // Capture causal order synchronously at hook entry BEFORE awaiting `next(e)` or state reads.
    const skillEventAt = dynamicConfig.dynamicMode && e.skill === markSkill ? captureDynamicEventOrder() : undefined
    const result = await next(e)
    if (e.skill !== markSkill) return result
    // Which pending call ran the skill (`matchMarkCall`); none when the user typed it.
    const args = markArgsText(e.text) ?? ''
    let call: MarkCall | undefined
    await update($, markCalls, previous => {
      const index = matchMarkCall(previous, args)
      call = previous[index]
      return index === -1 ? previous : previous.filter((_, other) => other !== index)
    }).catch(() => undefined)
    if ((call as MarkCall | undefined)?.agentId !== undefined) return { text: 'Only the main conversation sets the compaction mark.' }
    const parsed = parseMarkArgs(e.text)
    if (!parsed) return { text: 'The mark was not set: the first line of the arguments must be `boundary` or `busy`.' }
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
    const isStored = await turnCells($).mark.update(() => armedMark(parsed, tokens, activeLimits, isFromAgent)).then(() => true, () => false)
    if (!isStored) return { text: 'The mark was not set: the plugin could not store it.' }
    if (dynamicConfig.dynamicMode && parsed.state === 'busy') await onDynamicBusyMarked($, dynCells($), skillEventAt)
    return { text: markResult(parsed, tokens, activeLimits, isFromAgent) }
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    // A call of this agent that never ran the skill must not be matched to a later one. Read first: most turns leave
    // nothing to clear, and a write each turn is wasted.
    const pendingCalls = await read($, markCalls).catch(() => [] as MarkCall[])
    if (pendingCalls.some(call => call.agentId === e.agentId))
      await update($, markCalls, previous => previous.filter(call => call.agentId !== e.agentId)).catch(() => undefined)
    if (e.agentId !== undefined) return result
    inTurn = false
    scriptStartOrder = 0
    seenBusySkillInScript = false
    scriptCallsAfterBusy.clear()
    // A failed read falls through to the write: a start time must not reach the next turn.
    const run = await read($, script).catch(() => null)
    if (run === null || run.startedAt !== 0 || run.reminded) await update($, script, () => idleScript).catch(() => undefined)
    if (dynamicConfig.dynamicMode) {
      await compactDynamicAtTurnEnd($, turnCells($), dynCells($), plugin, limits, e.isAborted === true, dynamicConfig)
      await armIdleCacheTimer($, turnCells($), dynCells($), plugin, limits, dynamicConfig, isBusyForIdle)
    } else {
      await compactAtTurnEnd($, turnCells($), plugin, limits, e.isAborted === true)
    }
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    const blockIdle = dynamicConfig.dynamicMode && isUserPrompt(e)
    // Capture causal order and block idle dispatch synchronously BEFORE any awaited lookup in `promptWithNote`.
    const promptEventAt = blockIdle ? captureDynamicEventOrder() : undefined
    if (blockIdle) pendingPrompts++
    try {
      if (blockIdle) await cancelIdleCacheTimer($)
      return await promptWithNote(
        $,
        e,
        next,
        turnCells($),
        limits,
        isContextNoteOn,
        markSkillName,
        dynamicConfig.dynamicMode
          ? async () => {
              if (!isUserPrompt(e)) return null
              const { request } = splitPrompt(e.text, e.origin.kind === 'sdk')
              if (request === null) return null
              const fromAgentNow = await isAgentOrigin($, turnCells($))
              return onDynamicPromptSubmit($, request, dynCells($), limits, dynamicConfig, fromAgentNow, promptEventAt)
            }
          : undefined,
      )
    } finally {
      if (blockIdle) pendingPrompts = Math.max(0, pendingPrompts - 1)
    }
  })

  on('command.run', async ($, e, next) => {
    await markOwnCompact(e, turnCells($).ownCompact, plugin)
    return next(e)
  })

  // A value kept with the conversation comes back as a write the engine makes; it is checked before the hooks use it.
  // Claude Code clears live state itself on `/clear` after `session.end` flushes the ending transcript, so `session.end`
  // must not overwrite kept values (which would erase the old conversation's mark if it is later resumed).
  on('state.set', { plugin: 'compact-timing-code-mode' }, ($, e, next) =>
    next(
      next.origin.plugin === 'engine'
        ? ({ ...e, value: e.key === 'dynamicState' ? restoredDynamicState(e.value) : restoredValue(e.key, e.value) } as typeof e)
        : e,
    ),
  ).catch((_$, e, next) =>
    next.called ? next(e) : next.origin.plugin === 'engine' ? { deny: 'compact-timing-code-mode: could not check restored state' } : next(e),
  )

  on('session.compact', async ($, e, next) => {
    const cells = turnCells($)
    let isOwnDynamic = false
    if (dynamicConfig.dynamicMode && e.agentId === undefined && e.trigger === 'manual') {
      const ctx = await readDynamicCompactContext($, cells, dynCells($))
      isOwnDynamic = ctx.isOwn
      if (ctx.mustSkipReason !== null) {
        const skipped = { skip: ctx.mustSkipReason }
        await settleCompaction(e, skipped, cells)
        return skipped
      }
      if (ctx.isOwn && ctx.spec) {
        const partialResult = await applyPartialCompaction(e, next, cells, ctx.spec, {
          markTool: 'Skill',
          isPointerMode: false,
          isAdaptive: false,
          pointerParts: null,
          committedCallIds: [],
        })
        if (partialResult !== null) {
          if (partialResult.skip === undefined) {
            const now = await $.clock.now().catch(() => Date.now())
            await onDynamicCompactionSettled(dynCells($), { isPartial: true, preserveProtection: true, now })
          }
          return partialResult
        }
      }
    }
    const result = await next(await markInstructions(e, cells.mark, 'Skill'))
    await settleCompaction(e, result, cells)
    if (dynamicConfig.dynamicMode && e.agentId === undefined && e.trigger !== 'precompute' && result.skip === undefined) {
      const now = await $.clock.now().catch(() => Date.now())
      await onDynamicCompactionSettled(dynCells($), {
        isPartial: false,
        preserveProtection: e.trigger === 'manual' && !isOwnDynamic,
        now,
      })
    }
    return result
  })
}
