import { expect, test } from 'claude-code/testing'

import { agentResumeRule, armedMark, busyLead, commitReminder, compactInstructions, contextNote, contextNoteDue, isCommit, limitOption, markResult, openUserSteps, ownCompactFailure, parseMark, pluginCompactArgs, requestSource, restoredValue, resumePrompt, ruleText, shouldCompact, shouldNudge, shouldRemind, sizeLine, sizeNudge, summaryLabel, transcriptSearch, turnEnd } from '../hooks/register'

const limits = { boundaryTokens: 200_000, softTokens: 300_000 }

test('the tool input gives the state and the focus', () => {
  expect(parseMark({ state: 'boundary', focus: ' Keep the plan file path.\n' })).toEqual({ state: 'boundary', focus: 'Keep the plan file path.', resume: false })
  expect(parseMark({ state: ' Busy ' })).toEqual({ state: 'busy', focus: '', resume: false })
  expect(parseMark({ state: 'boundary', focus: 'x', resume: true })).toEqual({ state: 'boundary', focus: 'x', resume: true })
  expect(parseMark({ state: 'busy', resume: true })).toEqual({ state: 'busy', focus: '', resume: false })
  expect(parseMark({ state: 'boundary', resume: 'yes' })?.resume).toBe(false)
  expect(parseMark({ state: 'done', focus: 'anything' })).toBe(null)
})

test('a boundary compacts earlier, no mark at the soft limit, busy never', () => {
  const boundary = { state: 'boundary' as const, focus: '', resume: false }
  const busy = { state: 'busy' as const, focus: '', resume: false }
  expect(shouldCompact(boundary, 199_999, limits)).toBe(false)
  expect(shouldCompact(boundary, 200_000, limits)).toBe(true)
  expect(shouldCompact(null, 250_000, limits)).toBe(false)
  expect(shouldCompact(null, 300_000, limits)).toBe(true)
  expect(shouldCompact(busy, 450_000, limits)).toBe(false)
  expect(shouldCompact(null, undefined, limits)).toBe(false)
})

test('a boundary lasts one turn, also an interrupted one, which never compacts; busy stays', () => {
  const boundary = { state: 'boundary' as const, focus: 'x', resume: false }
  const busy = { state: 'busy' as const, focus: 'x', resume: false }
  expect(turnEnd(boundary, 250_000, false, limits)).toEqual({ next: null, compact: true, resume: false })
  expect(turnEnd(boundary, 150_000, false, limits)).toEqual({ next: null, compact: false, resume: false })
  expect(turnEnd(boundary, 250_000, true, limits)).toEqual({ next: null, compact: false, resume: false })
  expect(turnEnd(busy, 450_000, false, limits)).toEqual({ next: busy, compact: false, resume: false })
  expect(turnEnd(null, 300_000, false, limits)).toEqual({ next: null, compact: true, resume: false })
})

test('a commit gets the reminder at the boundary limit, or below it while busy', () => {
  const busy = { state: 'busy' as const, focus: '', resume: false }
  expect(shouldRemind(null, 199_999, limits)).toBe(false)
  expect(shouldRemind(null, 200_000, limits)).toBe(true)
  expect(shouldRemind(busy, 150_000, limits)).toBe(true)
  expect(shouldRemind(null, undefined, limits)).toBe(false)
})

test('a commit is recognized, also after other commands and global options', () => {
  expect(isCommit("git add a.ts && git commit -m 'Fix'")).toBe(true)
  expect(isCommit('git -C /tmp/repo commit -qm x')).toBe(true)
  expect(isCommit('git -C "/my repo" --no-pager commit -m x')).toBe(true)
  expect(isCommit('git commit-tree HEAD^{tree}')).toBe(false)
  expect(isCommit('git log --grep commit')).toBe(false)
  expect(isCommit('git status')).toBe(false)
})

test('the rule names the configured limits', () => {
  const text = ruleText({ boundaryTokens: 150_000, softTokens: 250_000 })
  expect(text).toContain('contains 150k tokens or more')
  expect(text).toContain('compacts at 250k tokens')
})

test('an empty or misspelled limit falls back to the default', () => {
  expect(limitOption('150000', 200_000)).toBe(150_000)
  expect(limitOption('', 200_000)).toBe(200_000)
  expect(limitOption('300k', 300_000)).toBe(300_000)
  expect(limitOption(undefined, 300_000)).toBe(300_000)
})

test('every compaction asks for the open user steps and the transcript search, and keeps a busy focus behind its lead', () => {
  const busy = { state: 'busy' as const, focus: 'Keep the failing test name.', resume: false }
  const boundary = { state: 'boundary' as const, focus: 'Next: deploy.', resume: false }
  const standing = `${openUserSteps}\n\n${transcriptSearch}`
  const busyPart = `${busyLead}\n\nKeep the failing test name.`
  // Claude Code's own compaction, and a bare `/compact` typed or sent by a host (T3 Code's idle compaction).
  expect(compactInstructions(undefined, busy)).toBe(`${busyPart}\n\n${standing}`)
  expect(compactInstructions(' ', busy)).toBe(`${busyPart}\n\n${standing}`)
  // A `/compact` with text keeps the text and adds the busy focus after it.
  expect(compactInstructions('the user text', busy)).toBe(`the user text\n\n${busyPart}\n\n${standing}`)
  // Text that only mentions words of the focus still gets it.
  expect(compactInstructions('keep the test name', { ...busy, focus: 'test' })).toBe(`keep the test name\n\n${busyLead}\n\ntest\n\n${standing}`)
  // A boundary focus stands alone and only without instructions.
  expect(compactInstructions(undefined, boundary)).toBe(`Next: deploy.\n\n${standing}`)
  expect(compactInstructions('the user text', boundary)).toBe(`the user text\n\n${standing}`)
  expect(compactInstructions('Next: deploy.', null)).toBe(`Next: deploy.\n\n${standing}`)
  expect(compactInstructions(undefined, { state: 'busy', focus: '', resume: false })).toBe(standing)
  expect(compactInstructions(undefined, null)).toBe(standing)
})

test('the context note comes once at the boundary limit and again only after the context fell below it', () => {
  expect(contextNoteDue(199_999, false, limits)).toEqual({ due: false, noted: false })
  expect(contextNoteDue(200_000, false, limits)).toEqual({ due: true, noted: true })
  expect(contextNoteDue(260_000, true, limits)).toEqual({ due: false, noted: true })
  expect(contextNoteDue(90_000, true, limits)).toEqual({ due: false, noted: false })
  expect(contextNoteDue(undefined, true, limits)).toEqual({ due: false, noted: true })
  expect(contextNote(204_000, 'mcp__x__mark')).toContain('The context holds 204k tokens')
  expect(contextNote(204_000, 'mcp__x__mark')).toContain('call mcp__x__mark with `boundary`')
})

test('a boundary with resume resumes only after a compaction that ran', () => {
  const resuming = { state: 'boundary' as const, focus: 'Next: step 3.', resume: true }
  expect(turnEnd(resuming, 250_000, false, limits)).toEqual({ next: null, compact: true, resume: true })
  expect(turnEnd(resuming, 150_000, false, limits)).toEqual({ next: null, compact: false, resume: false })
  expect(turnEnd(resuming, 250_000, true, limits)).toEqual({ next: null, compact: false, resume: false })
  expect(resumePrompt('Next: step 3.')).toContain('from where you stopped: Next: step 3.')
  expect(resumePrompt('')).toContain('from where you stopped.')
})

test('the mark answer says to end the turn only when a resume can compact', () => {
  const resuming = { state: 'boundary' as const, focus: '', resume: true }
  expect(markResult(resuming, 200_000, limits)).toContain('End your turn now')
  expect(markResult(resuming, 150_000, limits)).toContain('below 200k, so nothing compacts')
  expect(markResult(resuming, undefined, limits)).toContain('size unknown')
  expect(markResult({ state: 'busy', focus: '', resume: false }, 400_000, limits)).toBe('The mark is `busy`.')
})

test('a boundary without resume that compacts says nothing runs until a new prompt', () => {
  const boundary = { state: 'boundary' as const, focus: '', resume: false }
  const answer = markResult(boundary, 200_000, limits)
  expect(answer).toContain('Nothing runs after that until a new prompt arrives')
  expect(answer).toContain('wait for it in this turn, or set `resume`')
  expect(markResult(boundary, 150_000, limits)).toBe('The mark is `boundary`.')
  expect(markResult(boundary, undefined, limits)).toBe('The mark is `boundary`.')
})

test('the size nudge comes once from the soft limit, not while a resume is armed', () => {
  const boundary = { state: 'boundary' as const, focus: '', resume: false }
  const busy = { state: 'busy' as const, focus: '', resume: false }
  expect(shouldNudge(busy, 299_999, false, limits)).toBe(false)
  expect(shouldNudge(busy, 300_000, false, limits)).toBe(true)
  expect(shouldNudge(null, 300_000, false, limits)).toBe(true)
  expect(shouldNudge(busy, 300_000, true, limits)).toBe(false)
  expect(shouldNudge(boundary, 300_000, false, limits)).toBe(true)
  expect(shouldNudge({ ...boundary, resume: true }, 300_000, false, limits)).toBe(false)
  expect(shouldNudge(null, undefined, false, limits)).toBe(false)
  expect(sizeNudge(310_000, 'mcp__x__mark')).toContain('holds 310k tokens')
  // A parallel call can get the nudge before a commit of the same response gets its reminder, so the nudge must not
  // send the model to a later commit.
  expect(sizeNudge(310_000, 'mcp__x__mark')).toContain("a commit that succeeded among the calls you just made counts")
})

test('a plugin compaction labels its summary', () => {
  expect(summaryLabel({ state: 'boundary', focus: '', resume: false }, 214_000)).toContain('compact-timing plugin at 214k tokens, at a `boundary` mark')
  expect(summaryLabel(null, 301_000)).toContain('at the soft limit with no mark')
})

test('the plugin compacts with /compact, its label and focus as the arguments, the standing instructions once', () => {
  const boundary = { state: 'boundary' as const, focus: 'Next: deploy.', resume: false }
  const args = pluginCompactArgs(boundary, 214_000)
  expect(args).toBe(`${summaryLabel(boundary, 214_000)}\n\nNext: deploy.`)
  expect(pluginCompactArgs(null, 301_000)).toBe(summaryLabel(null, 301_000))
  // The compaction hook sees it as a typed /compact and adds the standing instructions after it.
  expect(compactInstructions(args, boundary)).toBe(`${args}\n\n${openUserSteps}\n\n${transcriptSearch}`)
})

test('the plugin compaction counts only when its compaction hook saw it stand', () => {
  expect(ownCompactFailure({ skip: null })).toBe(null)
  expect(ownCompactFailure({ skip: 'blocked by a hook' })).toBe('compaction skipped (blocked by a hook)')
  expect(ownCompactFailure('pending')).toBe('the compaction did not run')
  expect(ownCompactFailure(null)).toBe('the compaction did not run')
})

test('a resume is stored only when the context can compact now', () => {
  const resuming = { state: 'boundary' as const, focus: 'x', resume: true }
  expect(armedMark(resuming, 200_000, limits)).toEqual(resuming)
  expect(armedMark(resuming, 150_000, limits)).toEqual({ ...resuming, resume: false })
  expect(armedMark(resuming, undefined, limits)).toEqual({ ...resuming, resume: false })
})

// The first lines T3 Code puts on a message another agent sent, as T3 Code writes them.
const fromAgentThread = '[T3 Code: the agent in T3 thread "thread-1" sent this message, not the user.]\n\nContinue the fix from the last commit.'
const fromT3Tools = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nAct as the implementation sub-agent for this task."

test('a request is from another agent only when T3 Code says so on its first line; its own notices leave the source as it was', () => {
  expect(requestSource(fromAgentThread)).toBe('agent')
  expect(requestSource(`\r\n${fromT3Tools}`)).toBe('agent')
  expect(requestSource('Fix the parser')).toBe('user')
  expect(requestSource('[T3 Code: scheduled task "radar" sent this prompt, not the user typing in this chat.]\nRun radar.')).toBe('user')
  // Quoted by the user rather than sent by an agent.
  expect(requestSource(`Why did the child stop after ${fromAgentThread}`)).toBe('user')
  expect(requestSource('Delegated task node:delegated-task:command%3Amcp%3Aabc (Review PR #12) in child thread thread:delegated-task:command%3Amcp%3Aabc [completed]:\nNo findings.')).toBe('host')
  expect(requestSource('Update on pull request #541 (https://github.com/example/repo/pull/541), which T3 Code is watching for you: checks failed.')).toBe('host')
  expect(requestSource('Note: the T3 server restarted, and this background work was cancelled before it finished. It will not report back on its own.')).toBe('host')
  expect(requestSource('Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished.')).toBe('host')
  // A prompt of attachments only.
  expect(requestSource('')).toBe('user')
  // A context handoff: the message after its last `User message:` line decides.
  expect(requestSource(`Context handoff (claude_code):\nearlier turns\n\nUser message:\n${fromAgentThread}`)).toBe('agent')
  expect(requestSource('Context handoff (claude_code):\nearlier turns\n\nUser message:\nFix the parser')).toBe('user')
})

// T3 Code's notices in its current wording, from its runtime.
const taskId = 'node:delegated-task:command%3Amcp%3Aabc%3Adelegate-task%3Adef'
const hostNotices = [
  `Delegated task ${taskId} reached a terminal state. Use task_status with taskId ${taskId} to read the result.`,
  `Delegated tasks ${taskId}, ${taskId}2 reached terminal states. Use task_status with each taskId to read the results.`,
  `Delegated task ${taskId} in child thread thread:x [failed]. Use task_status with taskId ${taskId} to read the result.`,
  `Delegated task "Review: a "quoted" title (#14)" [completed] in child thread thread:delegated-task:x (…b52e):\nNo findings.`,
  `Delegated task "Fix" [failed] (…b52e). Use task_status with taskId ${taskId} to read the result.`,
  'Delegated task finished. Read the result with task_status {"taskId":"x"}',
  `Delegated task ${taskId} is blocked on a question. Use t3_pending_request with {} for both actions.`,
  `Delegated task ${taskId} asked a question and is still working. Read it with t3_pending_request action read.`,
  `Delegated task ${taskId} is blocked on a question and cannot continue until it is answered.`,
  'Pull request #541 (https://github.com/example/repo/pull/541) was merged into main by someone as 5ac3947, so T3 Code stopped watching it.',
  'Pull request #541 (https://github.com/example/repo/pull/541) was closed without merging, so T3 Code stopped watching it. If it is reopened, call watch_pull_request to watch it again.',
  'Background task completed.',
  'The user linked "vps" with full-access access. Pass environmentId env-2 to act there.',
  'The user declined to link "vps".',
  'The user linked my\nbox with full-access access. Pass environmentId env-2 to act there.',
  'Linking https://vps.example:3773 failed: the other environment refused\nit. Call t3_environment_link again if the user still wants it.',
  'T3 Code stopped watching pull request #541 (https://github.com/example/repo/pull/541) because it failed to read it from the host 5 times in a row. Check it yourself, and call watch_pull_request only if it is still open.',
  'T3 Code stopped watching pull request #9 (http://forgejo.lan/o/r/pulls/9) because the T3 Code server cannot use the host: no token. Fix that on the server, then call watch_pull_request only if it is still open.',
  'Update on pull request #9 (HTTPS://github.com/o/r/pull/9), which T3 Code is watching for you:\n- checks passed.',
  'The user declined to link https://staging.\nexample.',
  'The user declined to link a machine.',
  'The user declined to link my vps.',
  'The user declined to link https://staging.\nexample/?label=my box.',
  'Linking https://staging.\nexample/?label=my box failed: refused. Call t3_environment_link again if the user still wants it.',
  'Linking my vps failed: refused. Call t3_environment_link again if the user still wants it.',
  'Linking https://staging.\nexample failed: the other environment refused. Call t3_environment_link again if the user still wants it.',
  'Update on pull request #9 (http://forgejo.lan/o/r/pulls/9), which T3 Code is watching for you:\n- checks passed.',
  'Continue where you left off.\n\n[Attached image "shot.png" is saved at: /home/user/.t3/attachments/shot.png]',
]

test("T3 Code's current notices leave the source as it was, and a message typed in Claude Code is the user's", () => {
  for (const notice of hostNotices) expect([notice, requestSource(notice)]).toEqual([notice, 'host'])
  // The same words typed in Claude Code itself, not sent by the host.
  for (const typed of ['Continue where you left off.', hostNotices[0] ?? '', fromAgentThread]) expect(requestSource(typed, false)).toBe('user')
  expect(requestSource('Background task completed. What next?')).toBe('user')
  expect(requestSource('T3 Code stopped watching pull request #9 (https://github.com/o/r/pull/9) because the branch changed. Restart the watch.')).toBe('user')
  // A task id the user typed, without the words T3 Code puts after it.
  expect(requestSource('Delegated task node:delegated-task:x is stuck. Please take over.')).toBe('user')
  expect(requestSource('Delegated task "Fix" [failed] again, take it over')).toBe('user')
  expect(requestSource('Delegated task node:delegated-task:x (the review) looks done, merge it')).toBe('user')
})

test("an MCP app's context before the message is not part of it", () => {
  const app = '<external_mcp_app_item_1 updated_at="2026-12-02T10:00:00Z">{"view":"chart"}\nUser message:\nx</external_mcp_app_item_1>'
  const two = `${app}\n<external_mcp_app_item_2>{}</external_mcp_app_item_2>\n`
  expect(requestSource(`${app}\n${fromAgentThread}`)).toBe('agent')
  expect(requestSource(`${two}Ultrathink:\n${fromAgentThread}`)).toBe('agent')
  expect(requestSource(`${two}${hostNotices[0]}`)).toBe('host')
  expect(requestSource(`${app}\nFix the parser`)).toBe('user')
  // The app's text can hold its block's closing tag, which T3 Code leaves as it is.
  const tagInside = '<external_mcp_app_1>alpha </external_mcp_app_1> beta</external_mcp_app_1>'
  expect(requestSource(`${tagInside}\n${fromAgentThread}`)).toBe('agent')
  expect(requestSource(`${tagInside}\n<external_mcp_app_2>{}</external_mcp_app_2>\nUltrathink: ${fromAgentThread}`)).toBe('agent')
  expect(requestSource(`${tagInside}\n${hostNotices[0]}`)).toBe('host')
  expect(requestSource(`<external_mcp_app_1>alpha </external_mcp_app_1>\nNote: quoted closing tag</external_mcp_app_1>\n${fromAgentThread}`)).toBe('agent')
  // An unclosed block is not one T3 Code wrote.
  expect(requestSource(`<external_mcp_app_x>${fromAgentThread}`)).toBe('user')
})

test("an agent's line counts only at the start or after T3 Code's context", () => {
  // Quoted in a message the user typed, after a line that reads like T3 Code's.
  expect(requestSource(`Explain this transcript:\n\nUser message:\n${fromAgentThread}`)).toBe('user')
  expect(requestSource(`Explain this transcript:\nUser message:\n${fromAgentThread}`)).toBe('user')
  // After context, only after T3 Code's own separator, with its blank line.
  expect(requestSource(`Context handoff (claude_code):\nearlier turns\nUser message:\n${fromAgentThread}\n\nUser message:\nFix it`)).toBe('user')
})

// T3 Code's other shapes of a prompt, from its runtime: a linked environment, the effort prefix, the context it puts
// before a message, and its notes after a restart.
const linked = '[T3 Code: the agent in T3 thread "thread-1" on linked environment "env-2" sent this message, not the user.]\n\nRun the tests.'
const restartNote = 'Note: the T3 server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:\n- shell: bun test'
const exitNote = restartNote.replace('the T3 server restarted', 'the agent runtime process exited')
const resumed = 'Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running.'

test("every shape of T3 Code's prompt is read for who sent the message in it", () => {
  expect(requestSource(linked)).toBe('agent')
  expect(requestSource(`Ultrathink:\n${fromAgentThread}`)).toBe('agent')
  expect(requestSource(`ultrathink: ${fromT3Tools}`)).toBe('agent')
  expect(requestSource(`Ultrathink:\n${hostNotices[0]}`)).toBe('host')
  expect(requestSource('Ultrathink:\nFix the parser')).toBe('user')
  // The headings of a merge-back and of many records, and a side chat's framing.
  expect(requestSource(`Context handoff (merge_back / fork_delta_summary):\nMerge-back context.\n\nUser message:\n${fromAgentThread}`)).toBe('agent')
  expect(requestSource(`Context handoff (full_thread_summary, delta_context). 3 handoff records; detailed coverage references omitted.\n\nUser message:\n${fromAgentThread}`)).toBe('agent')
  expect(requestSource('You are in a side chat beside the main thread. Answer the user.\n\nUser message:\nWhat is it doing?')).toBe('user')
  // An agent's message that holds a `User message:` line of its own.
  expect(requestSource(`Context handoff (claude_code):\nearlier turns\n\nUser message:\n${fromAgentThread}\nThe prompt read:\nUser message:\nFix it`)).toBe('agent')
  // A restart note before a fresh message: the message decides, in both directions.
  expect(requestSource(`${restartNote}\n\nUser message:\nFix the parser`)).toBe('user')
  expect(requestSource(`${restartNote}\n\nUser message:\n${fromAgentThread}`)).toBe('agent')
  // The notes on their own, or before T3 Code's own prompt to continue, inside a handoff or not.
  expect(requestSource(exitNote)).toBe('host')
  expect(requestSource(`${exitNote}\n\n${resumed}`)).toBe('host')
  expect(requestSource(`Context handoff (claude_code):\nearlier turns\n\n${restartNote}\n\nUser message:\nContinue where you left off.`)).toBe('host')
  expect(requestSource(`Context handoff (claude_code):\nearlier turns\n\nUser message:\n${resumed}`)).toBe('host')
})

test('a request from another agent never arms a resume, and every answer says to finish in this turn', () => {
  const resuming = { state: 'boundary' as const, focus: 'x', resume: true }
  const boundary = { state: 'boundary' as const, focus: 'x', resume: false }
  expect(armedMark(resuming, 250_000, limits, true)).toEqual(boundary)
  expect(armedMark(resuming, 250_000, limits)).toEqual(resuming)
  for (const tokens of [250_000, 100_000, undefined]) {
    const answer = markResult(resuming, tokens, limits, true)
    expect(answer).toContain('without `resume`')
    expect(answer).toContain('Continue the remaining steps in this turn')
    expect(answer).not.toContain('End your turn now')
  }
  const large = markResult(boundary, 250_000, limits, true)
  expect(large).toContain('the plugin compacts when this turn ends')
  expect(large).toContain('wait for it in this turn.')
  expect(large).not.toContain('set `resume`')
  expect(markResult(boundary, 100_000, limits, true)).toBe('The mark is `boundary`.')
  expect(markResult({ state: 'busy', focus: '' }, 250_000, limits, true)).toBe('The mark is `busy`.')
})

test('a request from another agent: the reminders never ask to end the turn', () => {
  const nudge = sizeNudge(310_000, 'mark', undefined, true)
  expect(nudge).toContain('holds 310k tokens')
  expect(nudge).not.toContain('then end the turn')
  expect(nudge).toContain('Keep the work saved as you go')
  expect(sizeNudge(310_000, 'mark')).toContain('then end the turn')
  expect(sizeLine(310_000, true)).toBe('compact-timing: the context holds 310k tokens.')
  const reminder = commitReminder('mark', null, undefined, true)
  expect(reminder).not.toContain('`resume`')
  expect(reminder).toContain('continue them in this turn')
  expect(commitReminder('mark', { state: 'busy', focus: '' }, undefined, true)).toBe(commitReminder('mark', { state: 'busy', focus: '' }))
  expect(ruleText(limits)).toContain(agentResumeRule)
})

test('whether the request came from another agent comes back with the conversation as a boolean', () => {
  expect(restoredValue('fromAgent', true)).toBe(true)
  expect(restoredValue('fromAgent', 'yes')).toBe(false)
  expect(restoredValue('fromAgent', undefined)).toBe(false)
})
