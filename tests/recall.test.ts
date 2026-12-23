import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { handoffText, recallHow, transcriptSearchHow, withRecall } from '../hooks/register'

const transcript = '/home/user/.claude/projects/repo/0b8e.jsonl'
const recallTool = 'mcp__compact-timing__recall'

type Run = { argv: readonly string[]; stdin?: string; cwd?: string }
/** The world beneath the plugin. `run` answers each process the plugin starts; a throw is a program that is not there. */
const world = (on: On, run: (argv: readonly string[]) => string): { runs: Run[]; tools: string[] } => {
  const seen: { runs: Run[]; tools: string[] } = { runs: [], tools: [] }
  on('classic.SessionStart', () => ({}) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.register', (_, e) => {
    seen.tools.push(e.name)
    return { value: { tool: `mcp__compact-timing__${e.name}` } } as never
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/plugins/compact-timing' } }) as never)
  on('process.run', (_, e) => {
    seen.runs.push({ argv: e.argv, stdin: e.init?.stdin, cwd: e.init?.cwd })
    return { value: { exitCode: 0, stdout: run(e.argv), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  on('tool.call', () => ({ result: 'not the plugin' }) as never)
  return seen
}
const start = async ($: Engine) => {
  await $.classic.SessionStart({ source: 'startup', transcript_path: transcript })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
}
const recall = async ($: Engine, input: Record<string, unknown>) => String((await $.tool.call({ tool: recallTool, ...input } as never) as { result?: unknown }).result)

test('recall: the query and the path reach the search on standard input only, whatever the query holds', async ($, on) => {
  const seen = world(on, () => 'excerpts')
  await start($)
  const query = `"; rm -rf ~ $(touch x) \`id\` %PATH% ' & del`
  // A `path` the model makes up is ignored: only this session's transcript is searched.
  expect(await recall($, { query, path: '/etc/passwd' })).toBe('excerpts')
  expect(seen.runs).toEqual([{ argv: ['node', '/plugins/compact-timing/hooks/recall-search.mjs'], stdin: JSON.stringify({ path: transcript, query }), cwd: '/plugins/compact-timing' }])
})

test('recall: a subagent and an empty query search nothing', async ($, on) => {
  const seen = world(on, () => 'excerpts')
  await start($)
  expect(await recall($, { query: 'port', agentId: 'a1' })).toContain('Only the main conversation')
  expect(await recall($, { query: ' ' })).toContain('Nothing was searched')
  expect(seen.runs).toEqual([])
})

test('recall: without node the search runs with bun, and without both the model gets the path', async ($, on) => {
  let hasBun = true
  world(on, argv => {
    if (argv[0] === 'bun' && hasBun) return 'from bun'
    throw new Error('ENOENT')
  })
  await start($)
  expect(await recall($, { query: 'port' })).toBe('from bun')
  hasBun = false
  expect(await recall($, { query: 'port' })).toContain(transcript)
})

test('recall off: no tool, and its name is left to others', { options: { recallTool: false } }, async ($, on) => {
  const seen = world(on, () => 'excerpts')
  await start($)
  expect(seen.tools).toEqual(['mark'])
  expect(await recall($, { query: 'port' })).toBe('not the plugin')
})

test('a handoff names recall in place of the search script', () => {
  const parts = { tokens: 1, focus: 'f', userSteps: '', requests: '- r', files: 'none', uncommitted: '', transcriptPath: transcript, commits: 'none' }
  const text = withRecall(handoffText(parts, 'x'), recallTool)
  expect(text).toContain(recallHow(recallTool))
  expect(text).not.toContain(transcriptSearchHow)
})
