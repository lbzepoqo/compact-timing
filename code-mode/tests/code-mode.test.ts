import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { markArgsLine, markCallOf, markSkill, matchMarkCall, mayChangeFolder, parseMarkArgs, scriptCommitLogged, scriptMarkArgs } from '../hooks/logic'

// The skill's text as the engine expands it: its body, the arguments in place of `$ARGUMENTS`.
const skillText = (args: string) =>
  `Base directory for this skill: /plugins/compact-timing-code-mode/skills/mark\n\nIf this text reaches you, the plugin did not answer.\n\n${markArgsLine}\n${args}\n`

// A line of `git reflog --date=unix --format=%gd%x09%gs`, made now unless a time is given.
const entry = (subject: string, time = Math.floor(Date.now() / 1000)) => `HEAD@{${time}}\t${subject}`

test('the skill arguments give the state on the first line and the focus below it', () => {
  expect(parseMarkArgs(skillText('boundary\nNext: deploy.\nOpen: the port.'))).toEqual({
    state: 'boundary',
    focus: 'Next: deploy.\nOpen: the port.',
    resume: false,
  })
  expect(parseMarkArgs(skillText('Boundary resume\nNext: the tests.'))).toEqual({ state: 'boundary', focus: 'Next: the tests.', resume: true })
  expect(parseMarkArgs(skillText('\n  busy\n'))).toEqual({ state: 'busy', focus: '', resume: false })
  // `resume` counts only with `boundary`, as with the tool.
  expect(parseMarkArgs(skillText('busy resume\nx'))?.resume).toBe(false)
  expect(parseMarkArgs(skillText('done\nanything'))).toBe(null)
  expect(parseMarkArgs(skillText(''))).toBe(null)
  expect(parseMarkArgs('no arguments line at all')).toBe(null)
})

test('a focus line that started with `!` gets it back from the escape the engine adds', () => {
  expect(parseMarkArgs(skillText('boundary\n\\! `make deploy` was not run\n$HOME and "quotes" stay'))?.focus).toBe('!`make deploy` was not run\n$HOME and "quotes" stay')
})

test('a call that may run the skill is recorded with whose it is, and matched by its arguments', () => {
  expect(markCallOf({ id: 'toolu_1', name: 'Skill', input: { skill: markSkill, args: 'busy\r\nx\n' } }, undefined)).toEqual({ args: 'busy\nx', id: 'toolu_1' })
  expect(markCallOf({ id: 'toolu_2', name: 'REPL', input: { code: `await tools.Skill({ skill: '${markSkill}', args })` } }, 'agent-1')).toEqual({ agentId: 'agent-1', isScript: true })
  expect(markCallOf({ id: 'toolu_7', name: 'REPL', input: { code: `await tools.Skill({ skill: '${markSkill}', args: 'busy\\nNext: x' })` } }, undefined)).toEqual({
    args: 'busy\nNext: x',
    isScript: true,
  })
  // JavaScript that does not name the skill, another skill, and the record of a call JavaScript already made: none.
  expect(markCallOf({ id: 'toolu_3', name: 'REPL', input: { code: 'await tools.Read({ file_path: "a" })' } }, 'agent-1')).toBe(null)
  expect(markCallOf({ id: 'toolu_4', name: 'Skill', input: { skill: 'other:mark', args: 'busy' } }, undefined)).toBe(null)
  expect(markCallOf({ id: 'repl_5', name: 'Skill', input: { skill: markSkill, args: 'busy' } }, undefined)).toBe(null)

  // A script that starts a subagent names the skill in the subagent's prompt, without calling it.
  expect(markCallOf({ id: 'toolu_6', name: 'REPL', input: { code: `await tools.Agent({ prompt: 'call ${markSkill}' })` } }, undefined)).toBe(null)

  const pending = [{}, { agentId: 'agent-1' }, { args: 'boundary\nmain' }, { agentId: 'agent-1', args: 'busy' }]
  expect(matchMarkCall(pending, 'boundary\nmain')).toBe(2)
  // The newest script: the main one that started a subagent runs until the subagent's script is done.
  expect(matchMarkCall(pending, 'boundary\nwritten in JavaScript')).toBe(1)
  expect(matchMarkCall([{ args: 'busy' }], 'boundary')).toBe(-1)
  expect(matchMarkCall([], 'busy')).toBe(-1)
  // Direct calls with the same arguments run in the order they were made: the oldest is matched.
  expect(matchMarkCall([{ agentId: 'agent-1', args: 'busy' }, { args: 'busy' }], 'busy')).toBe(0)
  // An older script whose arguments match, when the newer ones' arguments were read and differ; else the newest script,
  // also when none match, as for arguments read wrong.
  const scripts = [{ args: 'boundary\nmain', isScript: true as const }, { agentId: 'agent-1', args: 'busy', isScript: true as const }]
  expect(matchMarkCall(scripts, 'boundary\nmain')).toBe(0)
  expect(matchMarkCall(scripts, 'busy\nread differently')).toBe(1)
  // A newer script whose arguments can't be read may be the one that ran: it stays the match.
  expect(matchMarkCall([{ args: 'busy', isScript: true }, { agentId: 'agent-1', isScript: true }], 'busy')).toBe(1)
  expect(matchMarkCall([{ args: 'busy', isScript: true }, { agentId: 'agent-1' }], 'busy')).toBe(1)
  // Past a newer script whose code gives other arguments, to one whose arguments can't be read.
  expect(matchMarkCall([{ agentId: 'agent-1', isScript: true }, { args: 'boundary', isScript: true }], 'busy')).toBe(0)
  // With the same arguments, the newest script, as for scripts whose arguments can't be read.
  expect(matchMarkCall([{ args: 'busy', isScript: true }, { agentId: 'agent-1', args: 'busy', isScript: true }], 'busy')).toBe(1)
  // A direct call comes before a script's with the same arguments.
  expect(matchMarkCall([{ args: 'busy', isScript: true }, { args: 'busy' }], 'busy')).toBe(1)
})

test("a script's arguments for the skill are read only from a plain string in its one Skill call", () => {
  const call = (args: string, skill = `'${markSkill}'`) => `const result = await tools.Skill({ skill: ${skill}, args: ${args} }); result`
  expect(scriptMarkArgs(call(`'boundary\\nNext: deploy.'`))).toBe('boundary\nNext: deploy.')
  expect(scriptMarkArgs(call(`"busy\\n\\"quoted\\" focus"`))).toBe('busy\n"quoted" focus')
  expect(scriptMarkArgs(call('`boundary resume\nNext: it\'s step 3.\n`'))).toBe("boundary resume\nNext: it's step 3.")
  expect(scriptMarkArgs(`await tools.Skill({skill:"${markSkill}",args:'busy',})`)).toBe('busy')
  expect(scriptMarkArgs(`const s = await tools.Skill({skill: "${markSkill}", args: "busy\\nMain call."}); s`)).toBe('busy\nMain call.')
  expect(scriptMarkArgs(`\nlet s = tools.Skill({ skill: '${markSkill}', args: 'busy' })\n\ns;\n`)).toBe('busy')
  // Long runs of spaces after the call, which doesn't match, are judged at once.
  const startedAt = Date.now()
  expect(scriptMarkArgs(`${call(`'busy'`)}${'\n'.repeat(5000)}console.log(result)`)).toBe(undefined)
  expect(scriptMarkArgs(`${call(`'busy'`)};${' '.repeat(5000)};x`)).toBe(undefined)
  expect(Date.now() - startedAt).toBeLessThan(500)
  // Compared as the skill's text is: a line's `\\! ` gives `!`, as the engine's escape does.
  expect(scriptMarkArgs(call(`'busy\\n\\\\! x'`))).toBe('busy\n!x')
  // A variable, a template with `${}`, an escape it doesn't read, another skill, other keys or a second call: none.
  for (const code of [
    call('args'),
    call('`busy\n${focus}`'),
    call(`'busy\\u0041'`),
    call(`'busy'`, `'other:mark'`),
    `await tools.Skill({ args: 'busy', skill: '${markSkill}' })`,
    `await tools.Skill({ skill: '${markSkill}', args: 'busy', model: 'x' })`,
    `${call(`'busy'`)}; ${call(`'boundary'`)}`,
    `const s = await tools.Skill({ skill: '${markSkill}', args: 'busy' }); other`,
    // Other code, where the call may be only text: a subagent's prompt, a file's content, a comment.
    `await tools.Agent({ prompt: "Then run tools.Skill({ skill: '${markSkill}', args: 'busy' })" })`,
    `const { Agent } = tools; await Agent({ prompt: "Run tools.Skill({ skill: '${markSkill}', args: 'busy' })" })`,
    `await tools.Write({ file_path: 'a.md', content: "Call tools.Skill({ skill: '${markSkill}', args: 'busy' })" })`,
    `/* tools.Skill({ skill: '${markSkill}', args: 'boundary' }) */ await tools['Skill']({ skill: '${markSkill}', args: 'busy' })`,
  ])
    expect([code, scriptMarkArgs(code)]).toEqual([code, undefined])
})

test("a script's commit is judged by the reflog only where it can tell", () => {
  const now = Date.now()
  const reflog = { exitCode: 0, stdout: `${entry('commit: Fix the parser', Math.floor(now / 1000))}\n` }
  const empty = { exitCode: 0, stdout: '' }
  const judge = (run: { exitCode: number; stdout: string }, command: string) => scriptCommitLogged(run, now - 1000, now + 1000, command)
  // Any commit since the script started counts, whatever message the command gives it.
  expect(judge(reflog, 'git commit -qm "Fix the parser"')).toBe(true)
  expect(judge(reflog, 'git commit -qm "$MSG"')).toBe(true)
  expect(judge(reflog, 'git commit -qF -')).toBe(true)
  // Nothing logged: no commit, even where the command names paths or a link without changing folder.
  expect(judge(empty, 'git commit -qm "Fix"')).toBe(false)
  expect(judge(empty, 'git add code-mode/hooks/logic.ts && git commit -qm "Fix and/or parse ~ https://example.com/x"')).toBe(false)
  // A command that may commit in another folder, or a folder that is not a repository: the words decide.
  for (const command of ['cd ~/other && git commit -qm x', 'git -C ../other commit -qm x', 'Set-Location ..; git commit -qm x', 'GIT_DIR=/x/.git git commit -qm x'])
    expect(judge(empty, command)).toBe(null)
  expect(judge({ exitCode: 128, stdout: '' }, 'git commit -qm x')).toBe(null)
})

test('a folder change counts where a command starts or before git\'s subcommand, not in a message or an option', () => {
  for (const command of [
    'cd ~/other && git commit -qm x',
    'git status; pushd ../x && git commit -qm y',
    'git -C ../other commit -qm x',
    'git -c user.name=a -C ../other commit -qm x',
    'git --namespace foo -C ../other commit -qm x',
    'git --config-env user.name=NAME --no-pager -C ../other commit -qm x',
    'git --attr-source HEAD -C ../other commit -qm x',
    'git --super-prefix sub/ -C ../other commit -qm x',
    'git -c "user.name=A B" -C ../other commit -qm x',
    'git -c user.name="A B" -C ../other commit -qm x',
    "git -c user.name='A B' --namespace=\"a b\" -C ../other commit -qm x",
    'git -c user.name=A\\ B -C ../other commit -qm x',
    'git --namespace=foo -C ../other commit -qm x',
    'bash -c "cd ../x && git commit -qm y"',
    'out="$(cd ../x; git commit -qm y)"',
    'GIT_DIR=/x/.git git commit -qm x',
    'git --git-dir=/x/.git commit -qm x',
    'git commit -qm wip; cd ../other && git commit -qm z',
    'git commit -qm x&&cd ../o',
    'for d in a b; do cd $d && git commit -qm x; done',
    'if true; then cd ../x; git commit -qm y; fi',
    "bash <<'EOF'\ncd ../x\ngit commit -qm y\nEOF",
    'git.exe -C ../x commit -qm y',
    'GIT.EXE -C ../x commit -qm y',
    'command cd ../x && git commit -qm y',
    'if false; then :; elif cd ../x; then git commit -qm y; fi',
  ])
    expect([command, mayChangeFolder(command)]).toEqual([command, true])
  for (const command of [
    'git commit -q --amend -C HEAD',
    'git commit -qC abc123',
    'git --no-pager commit -C HEAD',
    'git --namespace foo commit -C HEAD',
    'git --namespace -C commit -qm x',
    'grep -C3 TODO a.ts && git commit -qm x',
    'ls -C && git commit -qm x',
    'git commit -qm "Make cd work in scripts"',
    "git commit -qm 'Set GIT_DIR= and --git-dir right'",
    'git commit -q --message="pushd support"',
    'git commit -qm "$(cd x; echo subject)"',
    "git commit -qF - <<'EOF'\nFix the parser\n\ncd now works in scripts\nEOF",
    "git commit -m \"$(cat <<'EOF'\nFix \"quoted\" parser\n\ncd now works\nGIT_DIR= is honoured\nEOF\n)\"",
    "cat <<'EOF' | git commit -qF -\nFix\n\ncd now works\nEOF",
    "git commit -qF /dev/stdin <<'EOF'\nFix\n\ncd now works\nEOF",
    "cat > deploy.sh <<'EOF'\ncd /opt/app\nEOF\ngit add deploy.sh && git commit -qm 'Add deploy'",
  ])
    expect([command, mayChangeFolder(command)]).toEqual([command, false])
})

// `reflog`: HEAD's reflog, newest first, as `git reflog` prints it; a test adds to it when its command commits.
type Seen = { compacts: string[]; notes: string[]; prompts: string[]; reflog: string[] }

const world = (on: On, $: Engine, tokens: number): Seen => {
  const seen: Seen = { compacts: [], notes: [], prompts: [], reflog: [entry('commit (initial): Start', 1762934400)] }
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens, window: 1_000_000 }, rateLimits: [], changed: [] } }) as never)
  on('skill.prompt', (_, e) => ({ text: e.text }))
  on('session.append', (_, e, next) => {
    const input = e as unknown as { door?: string; message: { content: { text?: string }[] } }
    if (input.door === 'note' || input.door === undefined) seen.notes.push(input.message.content.map(block => block.text ?? '').join(''))
    return next(e)
  })
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'the summary', toolUses: [] }] }) as never)
  on('command.run', async (_, e) => {
    if (e.command === 'compact') {
      seen.compacts.push(String(e.args))
      await $.session.compact({ trigger: 'manual', instructions: e.args, messages: [{ role: 'user', text: 'Fix the parser', toolUses: [] }] } as never)
    }
    return {} as never
  })
  on('prompt.submit', (_, e) => {
    seen.prompts.push(e.text)
    return { text: e.text } as never
  })
  on('session.cwd', () => ({ value: '/repo' }) as never)
  on('process.run', (_, e) => {
    const stdout = e.argv[1] === 'reflog' ? `${seen.reflog.join('\n')}\n` : e.argv[1] === 'worktree' ? 'worktree /repo\nHEAD 91c4c32\nbranch refs/heads/main\n\n' : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  return seen
}

/**
 * `claude plugin test` at the repo root also runs this file, against the root plugin. These tests need the Code Mode
 * plugin's hooks, so they return at once there: the skill text comes back unanswered when this plugin isn't loaded,
 * and the root plugin's `mark` tool answers. When neither plugin answers, the test fails, so a Code Mode plugin that
 * doesn't load can't pass unseen. `cd code-mode && claude plugin test .` runs them for real.
 */
const isCodeModeLoaded = async ($: Engine) => {
  if ((await $.skill.prompt({ skill: markSkill, text: skillText('not a state') } as never)).text !== skillText('not a state')) return true
  // An invalid state: the root plugin stores nothing for it.
  const rootAnswer = await $.tool.call({ tool: 'mcp__compact-timing__mark', state: 'not a state' } as never).catch(() => null)
  if (typeof rootAnswer?.result === 'string' && rootAnswer.result.startsWith('The mark was not set')) return false
  throw new Error('Neither the Code Mode plugin nor the root plugin answered: the plugin under test did not load.')
}

const endTurn = ($: Engine) => $.turn.complete({ reason: 'answer', answer: 'Done.', durationMs: 1, isAborted: false, turnId: 't1' })

/** A model row with tool calls, as the engine appends it; `agentId` for a subagent's. */
const callRow = ($: Engine, uses: { id: string; name: string; input: Record<string, unknown> }[], agentId?: string) =>
  $.session.append({
    door: 'response',
    origin: { kind: 'model', model: 'claude' },
    uuid: `row-${uses[0]?.id}`,
    ...(agentId ? { agentId } : {}),
    message: { type: 'assistant', content: uses.map(use => ({ type: 'tool_use', ...use })) },
  } as never)

/** A tool result row, and the content the model reads from it. */
const resultRow = async ($: Engine, id: string, text: string, tool = 'Bash') => {
  const stored = (await $.session.append({
    door: 'tool-result',
    origin: { kind: 'tool', tool },
    uuid: `result-${id}`,
    message: { type: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  } as never)) as { message?: { content: { content?: unknown }[] } }
  return JSON.stringify(stored.message?.content[0]?.content)
}

const callSkill = async ($: Engine, args: string, agentId?: string) => {
  await callRow($, [{ id: `skill-${args.length}`, name: 'Skill', input: { skill: markSkill, args } }], agentId)
  return (await $.skill.prompt({ skill: markSkill, text: skillText(args) } as never)).text
}

test('the skill sets a boundary that compacts at the end of the turn', async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  expect(await callSkill($, 'boundary\nNext: deploy.')).toStartWith('The mark is `boundary`, and the plugin compacts when this turn ends.')
  await endTurn($)
  expect(seen.compacts).toHaveLength(1)
  expect(seen.compacts[0]).toContain('at a `boundary` mark')
  expect(seen.compacts[0]).toContain('Next: deploy.')
})

test('with resume, the plugin compacts and sends the focus back as a prompt', async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  expect(await callSkill($, 'boundary resume\nNext: step 3.')).toContain('End your turn now')
  await endTurn($)
  expect(seen.prompts.some(prompt => prompt.includes('Next: step 3.'))).toBe(true)
})

test('a request from another agent: the skill ignores resume, and the turn compacts without a resume prompt', async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  const brief = '[T3 Code: the agent in T3 thread "t1" sent this message, not the user.]\n\nAct as the implementation sub-agent.'
  await $.prompt.submit({ text: brief, wait: false, origin: { kind: 'sdk' } } as never)
  expect(await callSkill($, 'boundary resume\nNext: step 3.')).toContain('without `resume`')
  await endTurn($)
  expect(seen.compacts).toHaveLength(1)
  expect(seen.prompts).toEqual([brief])
})

test('a busy mark holds the compaction off at any size', async ($, on) => {
  const seen = world(on, $, 400_000)
  if (!(await isCodeModeLoaded($))) return
  await callSkill($, 'busy\nReading the failing test output.')
  await endTurn($)
  expect(seen.compacts).toEqual([])
})

test("a subagent's call sets no mark", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  expect(await callSkill($, 'boundary\nfrom a subagent', 'agent-1')).toBe('Only the main conversation sets the compaction mark.')
  await endTurn($)
  // No mark below softTokens: nothing compacts.
  expect(seen.compacts).toEqual([])
})

test("a subagent's JavaScript in between does not make the main call a subagent's, nor the other way round", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  // The main model calls the skill while a background subagent runs Code Mode steps.
  await callRow($, [{ id: 'toolu_10', name: 'Skill', input: { skill: markSkill, args: 'boundary\nNext: deploy.' } }])
  await callRow($, [{ id: 'toolu_11', name: 'REPL', input: { code: 'await tools.Read({ file_path: "a" })' } }], 'agent-1')
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('boundary\nNext: deploy.') } as never)).text).toStartWith('The mark is `boundary`, and the plugin compacts when this turn ends.')
  // The subagent's JavaScript calls the skill while the main model runs a step of its own.
  await callRow($, [{ id: 'toolu_12', name: 'REPL', input: { code: `await tools.Skill({ skill: '${markSkill}', args: 'busy' })` } }], 'agent-1')
  await callRow($, [{ id: 'toolu_13', name: 'REPL', input: { code: 'await tools.Bash({ command: "ls" })' } }])
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy') } as never)).text).toBe('Only the main conversation sets the compaction mark.')
  // As seen live: the main script starts a subagent whose prompt names the skill, and the subagent's script calls it.
  await callRow($, [{ id: 'toolu_14', name: 'REPL', input: { code: `await tools.Agent({ prompt: 'Call ${markSkill} with busy.' })` } }])
  await callRow($, [{ id: 'toolu_15', name: 'REPL', input: { code: `await tools.Skill({ skill: '${markSkill}', args: 'busy' })` } }], 'agent-2')
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy') } as never)).text).toBe('Only the main conversation sets the compaction mark.')
  await endTurn($)
  expect(seen.compacts).toHaveLength(1)
})

test("two agents' waiting scripts are matched by the arguments their code gives", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  // The main script calls the skill, and a subagent's script, made later, waits too: the newest is the subagent's.
  await callRow($, [{ id: 'toolu_16', name: 'REPL', input: { code: `await tools.Skill({ skill: '${markSkill}', args: 'boundary\\nNext: deploy.' })` } }])
  await callRow($, [{ id: 'toolu_17', name: 'REPL', input: { code: `await tools.Skill({ skill: '${markSkill}', args: 'busy\\nSub.' })` } }], 'agent-3')
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('boundary\nNext: deploy.') } as never)).text).toStartWith('The mark is `boundary`, and the plugin compacts when this turn ends.')
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy\nSub.') } as never)).text).toBe('Only the main conversation sets the compaction mark.')
  await endTurn($)
  expect(seen.compacts).toHaveLength(1)
})

test("a subagent's script whose arguments can't be read is still refused, though an older main script's match", async ($, on) => {
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 250_000, window: 1_000_000 }, rateLimits: [], changed: [] } }) as never)
  on('skill.prompt', (_, e) => ({ text: e.text }))
  if (!(await isCodeModeLoaded($))) return
  await callRow($, [{ id: 'toolu_18', name: 'REPL', input: { code: `await tools.Skill({ skill: '${markSkill}', args: 'busy' })` } }])
  await callRow($, [{ id: 'toolu_19', name: 'REPL', input: { code: `await tools.Skill({ skill: '${markSkill}', args: text })` } }], 'agent-4')
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy') } as never)).text).toBe('Only the main conversation sets the compaction mark.')
  // The main script's call is still waiting, and its own run sets the mark.
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy') } as never)).text).toBe('The mark is `busy`.')
})

test('arguments without a state set no mark', async ($, on) => {
  world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  expect(await callSkill($, 'done\nanything')).toContain('The mark was not set')
})

test("a direct commit call gets the reminder in its own result, naming the skill", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  await callRow($, [{ id: 'toolu_1', name: 'Bash', input: { command: 'git commit -qm "Fix the parser"' } }])
  const content = await resultRow($, 'toolu_1', '')
  expect(content).toContain('this commit saved work outside the conversation')
  // The empty output is left out: the API refuses an empty text block.
  expect(content).not.toContain('"text":""')
  expect(content).toContain(markSkill)
  // The skill takes lines, not the tool's fields.
  expect(content).toContain('put `resume` after `boundary` on the first line')
  expect(content).not.toContain('`resume` true')
  expect(seen.notes).toEqual([])
})

test("a commit the model's JavaScript made gets the reminder in a row of its own, when HEAD's reflog shows it", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  // The script runs, commits, and only then are its calls recorded, with no output.
  await callRow($, [{ id: 'toolu_20', name: 'REPL', input: { code: 'await tools.Bash({ command: "git commit -qm fix" })' } }])
  seen.reflog.unshift(entry('commit: Fix the parser'))
  await callRow($, [{ id: 'repl_1', name: 'Bash', input: { command: 'git add -A && git commit -qm "Fix the parser"' } }])
  const content = await resultRow($, 'repl_1', '')
  expect(content).not.toContain('this commit saved work')
  expect(seen.notes).toHaveLength(1)
  expect(seen.notes[0]).toContain('this commit saved work outside the conversation')
})

test("a script's second commit command, which committed nothing, gets no second reminder", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  await callRow($, [{ id: 'toolu_22', name: 'REPL', input: { code: 'await tools.Bash({ command: "git commit -qm one" }); await tools.Bash({ command: "git commit -qm two" })' } }])
  seen.reflog.unshift(entry('commit: one', Math.floor(Date.now() / 1000)))
  await callRow($, [{ id: 'repl_3', name: 'Bash', input: { command: 'git add code-mode/a.ts && git commit -qm one' } }])
  await resultRow($, 'repl_3', '')
  await callRow($, [{ id: 'repl_4', name: 'Bash', input: { command: 'git commit -qm two' } }])
  await resultRow($, 'repl_4', '')
  expect(seen.notes).toHaveLength(1)
})

test("two commit commands of a script in one row get one reminder", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  await callRow($, [{ id: 'toolu_23', name: 'REPL', input: { code: 'await tools.Bash({ command: "git commit -qm one" }); await tools.Bash({ command: "git commit -qm two" })' } }])
  seen.reflog.unshift(entry('commit: one'))
  await callRow($, [
    { id: 'repl_5', name: 'Bash', input: { command: 'git commit -qm one' } },
    { id: 'repl_6', name: 'Bash', input: { command: 'git commit -qm two' } },
  ])
  await $.session.append({
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'Bash' },
    uuid: 'result-repl_5-6',
    message: { type: 'user', content: ['repl_5', 'repl_6'].map(id => ({ type: 'tool_result', tool_use_id: id, content: '' })) },
  } as never)
  expect(seen.notes).toHaveLength(1)
  expect(seen.notes[0]?.match(/this commit saved work/g)).toHaveLength(1)
})

test("a subagent's direct call that never ran the skill is dropped when its result comes", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  // Denied: the result row comes, the skill never ran, and the subagent's turn has not ended.
  await callRow($, [{ id: 'toolu_40', name: 'Skill', input: { skill: markSkill, args: 'busy' } }], 'agent-1')
  await $.session.append({
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'Skill' },
    uuid: 'result-toolu_40',
    agentId: 'agent-1',
    message: { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_40', content: 'Permission denied', is_error: true }] },
  } as never)
  await callRow($, [{ id: 'toolu_41', name: 'Skill', input: { skill: markSkill, args: 'busy' } }])
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy') } as never)).text).toBe('The mark is `busy`.')
  await endTurn($)
  expect(seen.compacts).toEqual([])
})

test("a subagent's pending call is dropped when its turn ends, so it can't be matched to a later main call", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  await callRow($, [{ id: 'toolu_30', name: 'Skill', input: { skill: markSkill, args: 'busy' } }], 'agent-1')
  await $.turn.complete({ reason: 'answer', answer: 'Done.', durationMs: 1, isAborted: false, turnId: 't2', agentId: 'agent-1' } as never)
  await callRow($, [{ id: 'toolu_31', name: 'Skill', input: { skill: markSkill, args: 'busy' } }])
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy') } as never)).text).toBe('The mark is `busy`.')
  await endTurn($)
  expect(seen.compacts).toEqual([])
})

test("where the words decide, a script's commit commands in separate rows get one reminder until the next script", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  // `cd` first: the session folder's reflog can't tell, so each empty result reads as a quiet commit.
  const script = 'await tools.Bash({ command: "cd ../x && git commit -qm one" }); await tools.Bash({ command: "cd ../x && git commit -qm two" })'
  await callRow($, [{ id: 'toolu_24', name: 'REPL', input: { code: script } }])
  await callRow($, [{ id: 'repl_7', name: 'Bash', input: { command: 'cd ../x && git commit -qm one' } }])
  await resultRow($, 'repl_7', '')
  await callRow($, [{ id: 'repl_8', name: 'Bash', input: { command: 'cd ../x && git commit -qm two' } }])
  await resultRow($, 'repl_8', '')
  expect(seen.notes).toHaveLength(1)
  // The next script that may commit gets its own reminder, in the same turn; the turn's end clears the script too.
  await callRow($, [{ id: 'toolu_25', name: 'REPL', input: { code: script } }])
  await callRow($, [{ id: 'repl_9', name: 'Bash', input: { command: 'cd ../x && git commit -qm three' } }])
  await resultRow($, 'repl_9', '')
  expect(seen.notes).toHaveLength(2)
  await endTurn($)
  await callRow($, [{ id: 'repl_10', name: 'Bash', input: { command: 'cd ../x && git commit -qm four' } }])
  await resultRow($, 'repl_10', '')
  expect(seen.notes).toHaveLength(3)
  await endTurn($)
  await callRow($, [{ id: 'toolu_28', name: 'REPL', input: { code: script } }])
  await callRow($, [{ id: 'repl_12', name: 'Bash', input: { command: 'cd ../x && git commit -qm four-b' } }])
  await resultRow($, 'repl_12', '')
  await callRow($, [{ id: 'repl_13', name: 'Bash', input: { command: 'cd ../x && git commit -qm four-c' } }])
  await resultRow($, 'repl_13', '')
  expect(seen.notes).toHaveLength(4)
  // A direct commit call is not held back by a script's reminder.
  await callRow($, [{ id: 'toolu_26', name: 'REPL', input: { code: script } }])
  await callRow($, [{ id: 'repl_11', name: 'Bash', input: { command: 'cd ../x && git commit -qm five' } }])
  await resultRow($, 'repl_11', '')
  await callRow($, [{ id: 'toolu_27', name: 'Bash', input: { command: 'git commit -m six' } }])
  expect(await resultRow($, 'toolu_27', '[main abc1234] six')).toContain('this commit saved work')
  expect(seen.notes).toHaveLength(5)
})

test("the scripts of one step get one reminder, also for a later commit in another row", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  await callRow($, [
    { id: 'toolu_29', name: 'REPL', input: { code: 'await tools.Bash({ command: "git commit -qm one" })' } },
    { id: 'toolu_30', name: 'REPL', input: { code: 'await tools.Bash({ command: "cd ../other && git commit -qm two" })' } },
  ])
  seen.reflog.unshift(entry('commit: one'))
  await callRow($, [{ id: 'repl_14', name: 'Bash', input: { command: 'git commit -qm one' } }])
  await resultRow($, 'repl_14', '')
  await callRow($, [{ id: 'repl_15', name: 'Bash', input: { command: 'cd ../other && git commit -qm two' } }])
  await resultRow($, 'repl_15', '')
  expect(seen.notes).toHaveLength(1)
})

test("a script's commit command that committed nothing gets no reminder", async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  // "nothing to commit": the reflog has no entry since the script started.
  await callRow($, [{ id: 'toolu_21', name: 'REPL', input: { code: 'await tools.Bash({ command: "git commit -qm fix" })' } }])
  await callRow($, [{ id: 'repl_2', name: 'Bash', input: { command: 'git commit -qm "Fix the parser"' } }])
  await resultRow($, 'repl_2', '')
  expect(seen.notes).toEqual([])
})

test('below boundaryTokens a commit gets no reminder', async ($, on) => {
  const seen = world(on, $, 100_000)
  if (!(await isCodeModeLoaded($))) return
  await callRow($, [{ id: 'toolu_2', name: 'Bash', input: { command: 'git commit -qm x' } }])
  expect(await resultRow($, 'toolu_2', '')).not.toContain('this commit saved work')
  expect(seen.notes).toEqual([])
})

test('a command that only names a commit gets no reminder', async ($, on) => {
  const seen = world(on, $, 250_000)
  if (!(await isCodeModeLoaded($))) return
  await callRow($, [{ id: 'toolu_5', name: 'Bash', input: { command: 'echo "next: git commit -m fix"' } }])
  expect(await resultRow($, 'toolu_5', 'next: git commit -m fix')).not.toContain('this commit saved work')
  expect(seen.notes).toEqual([])
})

test('a commit reminder that names resume comes with the size nudge', async ($, on) => {
  world(on, $, 320_000)
  if (!(await isCodeModeLoaded($))) return
  await callRow($, [{ id: 'toolu_5', name: 'Bash', input: { command: 'git commit -qm one' } }])
  const reminded = await resultRow($, 'toolu_5', '')
  expect(reminded).toContain('this commit saved work outside the conversation')
  expect(reminded).toContain('holds 320k tokens')
  expect(reminded).toContain('this commit is the point to set the mark')
  await callRow($, [{ id: 'toolu_6', name: 'Read', input: { file_path: '/repo/a.ts' } }])
  expect(await resultRow($, 'toolu_6', 'text', 'Read')).not.toContain('the plugin can compact only between turns')
})

test('a request from another agent: the commit reminder, the size line and the size nudge ask to finish in this turn', async ($, on) => {
  world(on, $, 320_000)
  if (!(await isCodeModeLoaded($))) return
  await $.prompt.submit({ text: '[T3 Code: the agent in T3 thread "t1" sent this message, not the user.]\n\nNext task.', wait: false, origin: { kind: 'sdk' } } as never)
  await callRow($, [{ id: 'toolu_5', name: 'Bash', input: { command: 'git commit -qm one' } }])
  const reminded = await resultRow($, 'toolu_5', '')
  expect(reminded).toContain('continue them in this turn')
  expect(reminded).not.toContain('`resume`')
  expect(reminded).toContain('compact-timing: the context holds 320k tokens.')
  expect(reminded).not.toContain('this commit is the point to set the mark')
})

test('a request from another agent: the size nudge alone does not ask to end the turn, and a typed request brings it back', async ($, on) => {
  world(on, $, 320_000)
  if (!(await isCodeModeLoaded($))) return
  await $.prompt.submit({ text: '[T3 Code: the agent in T3 thread "t1" sent this message, not the user.]\n\nNext task.', wait: false, origin: { kind: 'sdk' } } as never)
  await callRow($, [{ id: 'toolu_3', name: 'Read', input: { file_path: '/repo/a.ts' } }])
  const nudged = await resultRow($, 'toolu_3', 'text', 'Read')
  expect(nudged).toContain('holds 320k tokens')
  expect(nudged).toContain('This request came from another agent')
  expect(nudged).not.toContain('then end the turn')
  await endTurn($)
  // A host notice leaves the source as it was; a request typed into the thread makes it the user's again.
  await $.prompt.submit({ text: 'compact-timing: an automatic prompt from a plugin', wait: false, origin: { kind: 'plugin' } } as never)
  expect(await callSkill($, 'boundary resume\nNext: step 3.')).toContain('without `resume`')
  await $.prompt.submit({ text: 'Continue where you left off.', wait: false, origin: { kind: 'sdk' } } as never)
  expect(await callSkill($, 'boundary resume\nNext: step 3.')).toContain('without `resume`')
  await $.prompt.submit({ text: 'Go on with step 3.', wait: false, origin: { kind: 'sdk' } } as never)
  expect(await callSkill($, 'boundary resume\nNext: step 3.')).toContain('End your turn now')
})

test("T3 Code's words typed in Claude Code itself are the user's request", async ($, on) => {
  world(on, $, 320_000)
  if (!(await isCodeModeLoaded($))) return
  await $.prompt.submit({ text: '[T3 Code: the agent in T3 thread "t1" sent this message, not the user.]\n\nNext task.', wait: false, origin: { kind: 'sdk' } } as never)
  expect(await callSkill($, 'boundary resume\nNext: step 3.')).toContain('without `resume`')
  await $.prompt.submit({ text: 'Continue where you left off.', wait: false, origin: { kind: 'composer' } } as never)
  expect(await callSkill($, 'boundary resume\nNext: step 3.')).toContain('End your turn now')
})

test("every prompt in a delegated task's thread is the delegating agent's", async ($, on) => {
  mock.env(on, { T3CODE_THREAD_ID: 'thread:delegated-task:command%3Amcp%3Aabc' })
  world(on, $, 320_000)
  if (!(await isCodeModeLoaded($))) return
  // An answer to the task's question: no line says who sent it.
  await $.prompt.submit({ text: 'Which branch?\nmain', wait: false, origin: { kind: 'sdk' } } as never)
  expect(await callSkill($, 'boundary resume\nNext: step 3.')).toContain('without `resume`')
})

test("a slash command's brief in a delegated task's thread is the delegating agent's", async ($, on) => {
  mock.env(on, { T3CODE_THREAD_ID: 'thread:delegated-task:command%3Amcp%3Aabc' })
  world(on, $, 320_000)
  if (!(await isCodeModeLoaded($))) return
  await $.prompt.submit({ text: '/review the parser', command: 'review', wait: false, origin: { kind: 'sdk' } } as never)
  expect(await callSkill($, 'boundary resume\nNext: step 3.')).toContain('without `resume`')
})

test("in an ordinary thread, a prompt without the agent's line is the user's", async ($, on) => {
  mock.env(on, { T3CODE_THREAD_ID: '449f530b-ac10-4e1e-ab25-7cceea108a14' })
  world(on, $, 320_000)
  if (!(await isCodeModeLoaded($))) return
  await $.prompt.submit({ text: 'Fix the parser', wait: false, origin: { kind: 'sdk' } } as never)
  expect(await callSkill($, 'boundary resume\nNext: step 3.')).toContain('End your turn now')
})

test('the size nudge comes once, on the first result at softTokens', async ($, on) => {
  world(on, $, 320_000)
  if (!(await isCodeModeLoaded($))) return
  await callRow($, [{ id: 'toolu_3', name: 'Read', input: { file_path: '/repo/a.ts' } }])
  expect(await resultRow($, 'toolu_3', 'text', 'Read')).toContain('the plugin can compact only between turns')
  await callRow($, [{ id: 'toolu_4', name: 'Read', input: { file_path: '/repo/b.ts' } }])
  expect(await resultRow($, 'toolu_4', 'text', 'Read')).not.toContain('the plugin can compact only between turns')
})

/**
 * Stands for the engine's store of the plugin's values: `live` is what the session holds, `kept` the last write of each
 * value made with `lasts: "transcript"`, which a resume or a fork in a new process brings back (`restart`).
 */
type KeptStore = { live: Map<string, unknown>; kept: Map<string, unknown>; writes: { key: string; isKept: boolean }[]; restart: () => void; clear: () => void }
const keptStore = (on: On): KeptStore => {
  let version = 0
  const store: KeptStore = {
    live: new Map(),
    kept: new Map(),
    writes: [],
    restart: () => {
      store.live = new Map(store.kept)
    },
    clear: () => {
      store.live = new Map()
      store.kept = new Map()
    },
  }
  on('state.get', (_, e) => ({ value: { value: store.live.get(e.key), version } }) as never)
  on('state.set', (_, e) => {
    const isKept = (e as { lasts?: string }).lasts === 'transcript'
    store.writes.push({ key: e.key, isKept })
    store.live.set(e.key, e.value)
    if (isKept) store.kept.set(e.key, e.value)
    else store.kept.delete(e.key)
    return { value: { isSet: true, version: ++version } } as never
  })
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  return store
}
const keysWritten = (store: KeptStore, isKept: boolean) => [...new Set(store.writes.filter(write => write.isKept === isKept).map(write => write.key))].sort()

test('kept with the conversation: the mark and the reminder flags are written with lasts, the rest without', async ($, on) => {
  const store = keptStore(on)
  world(on, $, 310_000)
  if (!(await isCodeModeLoaded($))) return
  await $.prompt.submit({ text: 'Fix the parser', wait: false, origin: { kind: 'sdk' } } as never)
  await callRow($, [{ id: 'c1', name: 'Bash', input: { command: 'git commit -m x' } }])
  await resultRow($, 'c1', '[main 5815a99] x\n 1 file changed')
  await callRow($, [{ id: 's1', name: 'REPL', input: { code: 'await Bash({ command: "git commit -qm y" })' } }])
  await callSkill($, 'boundary resume\nNext: step 3.')
  await endTurn($)
  await $.prompt.submit({ text: '[T3 Code: the agent in T3 thread "t1" sent this message, not the user.]\n\nNext task.', wait: false, origin: { kind: 'sdk' } } as never)
  await $.session.end({ reason: 'clear', sessionId: 's1' } as never)
  expect(keysWritten(store, true)).toEqual(['fromAgent', 'mark', 'noted', 'nudged', 'resumes'])
  expect(keysWritten(store, false)).toEqual(['commands', 'markCalls', 'ownCompact', 'script'])
})

test('kept with the conversation: a busy mark comes back on a resume, and a /clear preserves the old transcript', async ($, on) => {
  const store = keptStore(on)
  const seen = world(on, $, 400_000)
  if (!(await isCodeModeLoaded($))) return
  await callSkill($, 'busy\nReading the failing test output.')
  await endTurn($)
  store.restart()
  await endTurn($)
  expect(seen.compacts).toEqual([])
  await $.session.end({ reason: 'clear', sessionId: 's1' } as never)
  // `session.end` must not overwrite the old transcript's kept mark; the engine clears live state and starts a new transcript.
  const oldTranscript = new Map(store.kept)
  expect(oldTranscript.get('mark')).toEqual({ state: 'busy', focus: 'Reading the failing test output.', resume: false })
  store.clear()
  await endTurn($)
  expect(seen.compacts).toHaveLength(1)
  // Resuming the pre-clear conversation still brings back its busy mark from the old transcript.
  store.kept = oldTranscript
  store.restart()
  await endTurn($)
  expect(seen.compacts).toHaveLength(1)
})

test("the row that carries the kept values passes the append hook unchanged", async ($, on) => {
  world(on, $, 310_000)
  if (!(await isCodeModeLoaded($))) return
  const message = { type: 'attachment', name: 'state:kept', content: [] }
  const stored = (await $.session.append({ door: 'note', origin: { kind: 'engine' }, uuid: 'kept-1', message } as never)) as { message?: unknown }
  expect(stored.message).toEqual(message)
})

test('dynamic mode in Code Mode: tracks shell failures and commits via session.append and never compacts under an unresolved failure', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const seen = { installed: [] as { role: string; text: string; handle?: string }[][] }
  const task1Messages = [
    { role: 'user' as const, text: 'Task 1: refactor parser ' + 'a'.repeat(500), toolUses: [], handle: 'h0' },
    { role: 'assistant' as const, text: 'Committed parser ' + 'b'.repeat(500), toolUses: [], handle: 'h1' },
  ]
  const messages = [
    ...task1Messages,
    { role: 'user' as const, text: 'Task 2: fix failing test', toolUses: [], handle: 'h2' },
    { role: 'assistant' as const, text: 'Investigating assertion error', toolUses: [], handle: 'h3' },
  ]
  let currentMessages = task1Messages
  on('session.id', () => ({ value: 'cm-dyn-1' }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('skill.prompt', (_, e) => ({ text: e.text }) as never)
  on('tool.register', (_, e) => ({ value: { tool: `mcp__compact-timing__${e.name}` } }) as never)
  on('session.start', () => ({}) as never)
  on('session.usage', () => ({
    value: {
      startedAt: Date.now(),
      context: { tokens: 310_000, window: 1_000_000, percent: 31, breakdown: { autoCompactThreshold: 400_000, rawMaxTokens: 400_000 } },
      rateLimits: [],
    },
  }) as never)
  on('session.messages', () => ({ value: currentMessages }) as never)
  on('session.append', (_, e, next) => next(e))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('turn.start', () => ({}) as never)
  on('turn.complete', (_, e) => ({ text: e.answer ?? '' }))
  on('session.measure', (_, e) => ({ changed: e.changed }) as never)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context, origin: e.origin }) as never)
  on('command.run', async (_, e) => {
    if (e.command === 'compact') {
      const res = await $.session.compact({ trigger: 'manual', instructions: e.args, messages: currentMessages } as never)
      if (res && !('skip' in res && res.skip !== undefined) && Array.isArray(res.messages)) {
        seen.installed.push(res.messages.map(m => ({ role: m.role, text: m.text, handle: m.handle })))
      }
      return { text: 'Compacted' } as never
    }
    return { text: '' } as never
  })
  on('session.compact', (_, e) => ({ messages: [{ role: 'user', text: `SUMMARY(${e.messages.length})`, toolUses: [] }] }) as never)
  if (!(await isCodeModeLoaded($))) return

  // Commit in Task 1 is recorded, then Task 2 begins with a failing test.
  await callRow($, [{ id: 'cm_c1', name: 'Bash', input: { command: 'git commit -m "Task 1"' } }])
  await resultRow($, 'cm_c1', '[main abc1234] Task 1\n 1 file changed')
  currentMessages = messages
  await $.prompt.submit({ text: 'Task 2: fix failing test', wait: false, origin: { kind: 'composer' } } as never)
  await callRow($, [{ id: 'cm_f1', name: 'Bash', input: { command: 'bun test' } }])
  await $.session.append({
    door: 'tool-result',
    origin: { kind: 'engine' },
    message: { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'cm_f1', content: 'Exit code 1\nAssertionError: boom', is_error: true }] },
  } as never)
  await endTurn($)
  // At 310k an active failure still holds the compaction back, whatever was finished before it.
  expect(seen.installed).toHaveLength(0)
  // Once the command passes, the soft limit compacts the whole conversation.
  await callRow($, [{ id: 'cm_p1', name: 'Bash', input: { command: 'bun test' } }])
  await resultRow($, 'cm_p1', 'ok')
  await endTurn($)
  expect(seen.installed.map(m => m.map(x => x.text))).toEqual([['SUMMARY(4)']])
})

test('dynamic mode in Code Mode: quiet REPL commit under busy reads HEAD reflog and records confirmed commit boundary', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const seen = { installed: [] as { role: string; text: string }[][], reflogCalls: 0 }
  on('session.id', () => ({ value: 'cm-dyn-busy-repl' }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('skill.prompt', (_, e) => ({ text: e.text }) as never)
  on('tool.register', (_, e) => ({ value: { tool: `mcp__compact-timing__${e.name}` } }) as never)
  on('session.start', () => ({}) as never)
  on('session.usage', () => ({
    value: {
      startedAt: Date.now(),
      context: { tokens: 210_000, window: 1_000_000, percent: 21, breakdown: { autoCompactThreshold: 400_000, rawMaxTokens: 400_000 } },
      rateLimits: [],
    },
  }) as never)
  const msgs = [
    { role: 'user' as const, text: 'Task 1', toolUses: [], handle: 'h0' },
    { role: 'assistant' as const, text: 'Done', toolUses: [], handle: 'h1' },
  ]
  on('session.messages', () => ({ value: msgs }) as never)
  on('session.append', (_, e, next) => next(e))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'git' && e.argv.includes('reflog')) {
      seen.reflogCalls++
      const nowSec = Math.floor(Date.now() / 1000)
      return { value: { exitCode: 0, stdout: `HEAD@{${nowSec}}\tcommit: Fix bug\n`, stderr: '' } } as never
    }
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', (_, e) => ({ text: e.answer ?? '' }))
  on('session.measure', (_, e) => ({ changed: e.changed }) as never)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context, origin: e.origin }) as never)
  on('command.run', async (_, e) => {
    if (e.command === 'compact') {
      const res = await $.session.compact({ trigger: 'manual', instructions: e.args, messages: msgs } as never)
      if (res && !('skip' in res && res.skip !== undefined) && Array.isArray(res.messages)) {
        seen.installed.push(res.messages.map(m => ({ role: m.role, text: m.text })))
      }
      return { text: 'Compacted' } as never
    }
    return { text: '' } as never
  })
  on('session.compact', (_, e) => ({ messages: [{ role: 'user', text: `SUMMARY(${e.messages.length})`, toolUses: [] }] }) as never)
  if (!(await isCodeModeLoaded($))) return

  // Set a busy mark first, then run a quiet commit from a REPL script.
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy\nworking on fix') } as never)).text).toContain('`busy`')
  await callRow($, [
    { id: 'toolu_repl_1', name: 'REPL', input: { code: 'git commit -qm "Fix bug"' } },
    { id: 'repl_1', name: 'Bash', input: { command: 'git commit -qm "Fix bug"' } },
  ])
  await resultRow($, 'repl_1', '')
  await endTurn($)
  expect(seen.reflogCalls).toBe(1)
  expect(seen.installed).toHaveLength(1)
})

test('dynamic mode in Code Mode: later git commit --dry-run never reuses an earlier REPL commit reflog entry to clear a newer busy mark', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const seen = { installed: [] as { role: string; text: string }[][] }
  const msgs = [
    { role: 'user' as const, text: 'Task 1', toolUses: [], handle: 'h0' },
    { role: 'assistant' as const, text: 'Done', toolUses: [], handle: 'h1' },
  ]
  on('session.id', () => ({ value: 'cm-dyn-no-reuse' }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('skill.prompt', (_, e) => ({ text: e.text }) as never)
  on('tool.register', (_, e) => ({ value: { tool: `mcp__compact-timing__${e.name}` } }) as never)
  on('session.start', () => ({}) as never)
  on('session.usage', () => ({
    value: {
      startedAt: Date.now(),
      context: { tokens: 210_000, window: 1_000_000, percent: 21, breakdown: { autoCompactThreshold: 400_000, rawMaxTokens: 400_000 } },
      rateLimits: [],
    },
  }) as never)
  on('session.messages', () => ({ value: msgs }) as never)
  on('session.append', (_, e, next) => next(e))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'git' && e.argv.includes('reflog')) {
      const nowSec = Math.floor(Date.now() / 1000)
      return { value: { exitCode: 0, stdout: `HEAD@{${nowSec}}\tcommit: Real commit\n`, stderr: '' } } as never
    }
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', (_, e) => ({ text: e.answer ?? '' }))
  on('session.measure', (_, e) => ({ changed: e.changed }) as never)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context, origin: e.origin }) as never)
  on('command.run', async (_, e) => {
    if (e.command === 'compact') {
      const res = await $.session.compact({ trigger: 'manual', instructions: e.args, messages: msgs } as never)
      if (res && !('skip' in res && res.skip !== undefined) && Array.isArray(res.messages)) {
        seen.installed.push(res.messages.map(m => ({ role: m.role, text: m.text })))
      }
      return { text: 'Compacted' } as never
    }
    return { text: '' } as never
  })
  on('session.compact', (_, e) => ({ messages: [{ role: 'user', text: `SUMMARY(${e.messages.length})`, toolUses: [] }] }) as never)
  if (!(await isCodeModeLoaded($))) return

  // Step 1: real quiet REPL commit runs, then model sets a fresh busy mark, then runs a dry-run in the same script window.
  await callRow($, [
    { id: 'toolu_repl_2', name: 'REPL', input: { code: 'git commit -qm "Real commit"; git commit --dry-run' } },
    { id: 'repl_real', name: 'Bash', input: { command: 'git commit -qm "Real commit"' } },
    { id: 'repl_dry', name: 'Bash', input: { command: 'git commit --dry-run' } },
  ])
  await resultRow($, 'repl_real', '')
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy\nactive work after commit') } as never)).text).toContain('`busy`')
  await resultRow($, 'repl_dry', 'On branch main\nnothing to commit')
  await endTurn($)
  expect(seen.installed).toHaveLength(0)
})

test('dynamic mode in Code Mode: output-confirmed commit consumes hash against retry, while two same-second same-subject commits with distinct hashes (including SHA-256) both count', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const seen = { installed: [] as { role: string; text: string }[][] }
  const msgs = [
    { role: 'user' as const, text: 'Task 1', toolUses: [], handle: 'h0' },
    { role: 'assistant' as const, text: 'Done', toolUses: [], handle: 'h1' },
  ]
  let reflogMode: 'first' | 'two-sha256' = 'first'
  on('session.id', () => ({ value: 'cm-dyn-hash-dedup' }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('skill.prompt', (_, e) => ({ text: e.text }) as never)
  on('tool.register', (_, e) => ({ value: { tool: `mcp__compact-timing__${e.name}` } }) as never)
  on('session.start', () => ({}) as never)
  on('session.usage', () => ({
    value: {
      startedAt: Date.now(),
      context: { tokens: 210_000, window: 1_000_000, percent: 21, breakdown: { autoCompactThreshold: 400_000, rawMaxTokens: 400_000 } },
      rateLimits: [],
    },
  }) as never)
  on('session.messages', () => ({ value: msgs }) as never)
  on('session.append', (_, e, next) => next(e))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'git' && e.argv.includes('reflog')) {
      // Compute timestamp at query time so wall-clock second rollover never flakes this test.
      const nowSec = Math.floor(Date.now() / 1000)
      const h1 = 'abc1234567890abcdef1234567890abcdef1234567890abcdef1234567890abc'
      const h2 = 'def5678901234abcdef5678901234abcdef5678901234abcdef5678901234def'
      const stdout =
        reflogMode === 'first'
          ? `${h1}\tHEAD@{${nowSec}}\tcommit: Same subject\n`
          : `${h2}\tHEAD@{${nowSec}}\tcommit: Same subject\n${h1}\tHEAD@{${nowSec}}\tcommit: Same subject\n`
      return { value: { exitCode: 0, stdout, stderr: '' } } as never
    }
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', (_, e) => ({ text: e.answer ?? '' }))
  on('session.measure', (_, e) => ({ changed: e.changed }) as never)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context, origin: e.origin }) as never)
  on('command.run', async (_, e) => {
    if (e.command === 'compact') {
      const res = await $.session.compact({ trigger: 'manual', instructions: e.args, messages: msgs } as never)
      if (res && !('skip' in res && res.skip !== undefined) && Array.isArray(res.messages)) {
        seen.installed.push(res.messages.map(m => ({ role: m.role, text: m.text })))
      }
      return { text: 'Compacted' } as never
    }
    return { text: '' } as never
  })
  on('session.compact', (_, e) => ({ messages: [{ role: 'user', text: `SUMMARY(${e.messages.length})`, toolUses: [] }] }) as never)
  if (!(await isCodeModeLoaded($))) return

  // Case 1: output-confirmed commit prints [main abc1234]; then busy is set; then a non-committing retry in the same second runs.
  await callRow($, [
    { id: 'toolu_r1', name: 'REPL', input: { code: 'git commit -m "Same subject"; git commit -qm "Same subject" || true' } },
    { id: 'repl_out', name: 'Bash', input: { command: 'git commit -m "Same subject"' } },
    { id: 'repl_retry', name: 'Bash', input: { command: 'git commit -qm "Same subject" || true' } },
  ])
  await resultRow($, 'repl_out', '[main abc1234] Same subject\n 1 file changed')
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy\nkeep busy') } as never)).text).toContain('`busy`')
  await resultRow($, 'repl_retry', '')
  await endTurn($)
  expect(seen.installed).toHaveLength(0)

  // Case 2: a genuinely NEW commit in the same second with the SAME subject has a distinct 64-char SHA-256 %H hash -> supersedes busy and compacts!
  reflogMode = 'two-sha256'
  await callRow($, [
    { id: 'toolu_r2', name: 'REPL', input: { code: 'git commit -qm "Same subject"' } },
    { id: 'repl_second', name: 'Bash', input: { command: 'git commit -qm "Same subject"' } },
  ])
  await resultRow($, 'repl_second', '')
  await endTurn($)
  expect(seen.installed).toHaveLength(1)
})

test('dynamic mode in Code Mode: REPL commit followed by busy inside same script preserves busy, and paused skill.prompt busy does not override a later commit', { options: { dynamicMode: true, sidecarJudge: false } }, async ($, on) => {
  const seen = { installed: [] as { role: string; text: string }[][] }
  const msgs = [
    { role: 'user' as const, text: 'Task 1', toolUses: [], handle: 'h0' },
    { role: 'assistant' as const, text: 'Done', toolUses: [], handle: 'h1' },
  ]
  const skillGate: { hit?: () => void; release?: () => void } = {}
  const skillPaused = new Promise<void>(r => {
    skillGate.hit = r
  })
  let pauseNextSkill = false
  on('session.id', () => ({ value: 'cm-dyn-repl-order' }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('skill.prompt', async (_, e) => {
    if (pauseNextSkill) {
      pauseNextSkill = false
      skillGate.hit?.()
      await new Promise<void>(r => {
        skillGate.release = r
      })
    }
    return { text: e.text } as never
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__compact-timing__${e.name}` } }) as never)
  on('session.start', () => ({}) as never)
  on('session.usage', () => ({
    value: {
      startedAt: Date.now(),
      context: { tokens: 210_000, window: 1_000_000, percent: 21, breakdown: { autoCompactThreshold: 400_000, rawMaxTokens: 400_000 } },
      rateLimits: [],
    },
  }) as never)
  on('session.messages', () => ({ value: msgs }) as never)
  on('session.append', (_, e, next) => next(e))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'git' && e.argv.includes('reflog')) {
      const nowSec = Math.floor(Date.now() / 1000)
      return { value: { exitCode: 0, stdout: `1111111111111111111111111111111111111111\tHEAD@{${nowSec}}\tcommit: Step 1\n`, stderr: '' } } as never
    }
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', (_, e) => ({ text: e.answer ?? '' }))
  on('session.measure', (_, e) => ({ changed: e.changed }) as never)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context, origin: e.origin }) as never)
  on('command.run', async (_, e) => {
    if (e.command === 'compact') {
      const res = await $.session.compact({ trigger: 'manual', instructions: e.args, messages: msgs } as never)
      if (res && !('skip' in res && res.skip !== undefined) && Array.isArray(res.messages)) {
        seen.installed.push(res.messages.map(m => ({ role: m.role, text: m.text })))
      }
      return { text: 'Compacted' } as never
    }
    return { text: '' } as never
  })
  on('session.compact', (_, e) => ({ messages: [{ role: 'user', text: `SUMMARY(${e.messages.length})`, toolUses: [] }] }) as never)
  if (!(await isCodeModeLoaded($))) return

  // Case A: REPL starts -> runs commit -> calls mark busy LIVE -> REPL finishes and appends repl_c1 then repl_skill.
  // Because repl_c1 ran BEFORE mark busy in that script, busy MUST survive!
  await callRow($, [{ id: 'toolu_repl_order', name: 'REPL', input: { code: 'git commit -qm "Step 1"; Skill("mark", "busy")' } }])
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy\nnow debugging') } as never)).text).toContain('`busy`')
  await callRow($, [
    { id: 'repl_c1', name: 'Bash', input: { command: 'git commit -qm "Step 1"' } },
    { id: 'repl_s1', name: 'Skill', input: { skill: markSkill, args: 'busy\nnow debugging' } },
  ])
  await resultRow($, 'repl_c1', '')
  await endTurn($)
  expect(seen.installed).toHaveLength(0)

  // Case B: REPL starts -> calls mark busy LIVE -> THEN runs a confirmed commit -> THEN passes invalid `busywork` -> commit still supersedes busy!
  await callRow($, [{ id: 'toolu_repl_order_2', name: 'REPL', input: { code: 'Skill("mark", "busy"); git commit -m "Step 2"; Skill("mark", "busywork")' } }])
  expect((await $.skill.prompt({ skill: markSkill, text: skillText('busy\nbefore commit') } as never)).text).toContain('`busy`')
  await callRow($, [
    { id: 'repl_s2', name: 'Skill', input: { skill: markSkill, args: 'busy\nbefore commit' } },
    { id: 'repl_c2', name: 'Bash', input: { command: 'git commit -m "Step 2"' } },
    { id: 'repl_s_invalid', name: 'Skill', input: { skill: markSkill, args: 'busywork' } },
  ])
  await resultRow($, 'repl_c2', '[main 3333333] Step 2\n 1 file changed')
  await endTurn($)
  expect(seen.installed).toHaveLength(1)

  // Case C: skill.prompt(busy) starts and pauses inside next(e), while a later direct commit arrives -> commit supersedes busy!
  pauseNextSkill = true
  const busyPromise = $.skill.prompt({ skill: markSkill, text: skillText('busy\nolder busy') } as never)
  await skillPaused
  await callRow($, [{ id: 'direct_c2', name: 'Bash', input: { command: 'git commit -m "Later direct"' } }])
  await resultRow($, 'direct_c2', '[main 2222222] Later direct\n 1 file changed')
  skillGate.release?.()
  await busyPromise
  await endTurn($)
  expect(seen.installed).toHaveLength(2)
})
