#!/usr/bin/env bun
/**
 * Handoff quiz: how many factual questions about the earlier work can the next context answer from a handoff?
 *
 *   bun scripts/quiz.ts list  [--dir <cases>]
 *   bun scripts/quiz.ts run   [--dir <cases>] [--arms a,b] [--cases 0,3] [--repeats 2] [--grades 2] [--jobs 8]
 *   bun scripts/quiz.ts build --transcript <file.jsonl> --boundary <row> [--dir <cases>]
 *
 * `--dir` defaults to ~/.local/share/compact-timing-quiz. It holds `cases.json` and gets `results/<time>.json`. The cases
 * hold real conversations: keep the folder out of this repository.
 *
 * A case is one compaction of a real session: 12 questions written from the full conversation, the pointer the plugin
 * made and a native summary. Each arm's handoff is built with the plugin's current functions from the parts of the
 * stored pointer, so a change of wording or of what a handoff holds is tested. A model without tools answers from the
 * handoff alone; the arms with `recall` get that one tool, on a copy of the transcript that ends at the compaction. A
 * second model grades the answers of all arms together, not knowing which is which.
 *
 * Every arm is answered `--repeats` times and each set of answers graded `--grades` times. The scores of those runs
 * differ by a few points; the report gives the lowest and highest, and a difference inside that range says nothing.
 */
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { once } from 'node:events'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { handoffText, pointerText, type PointerParts } from '../code-mode/hooks/logic'
import { recallHow } from '../hooks/recall'

const args = process.argv.slice(2)
const command = args[0]?.startsWith('--') || !args[0] ? 'run' : args[0]
const option = (name: string, fallback: string) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1]! : fallback
}
const count = (name: string, fallback: number) => {
  const value = Number(option(name, String(fallback)))
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number of 1 or more`)
  return value
}

type Question = { q: string; a: string }
type Case = {
  transcript: string
  // The row of the compaction in the transcript, from 0.
  boundaryIndex: number
  // The tokens the context held before it.
  pre: number
  questions: Question[]
  pointer: string
  summary: string
}

const casesFolder = resolve(option('--dir', join(homedir(), '.local', 'share', 'compact-timing-quiz')))
const casesFile = join(casesFolder, 'cases.json')
const answerModel = option('--answer-model', 'claude-opus-5-6')
const gradeModel = option('--grade-model', 'claude-sonnet-5-6')
const recallTool = 'mcp__compact-timing__recall'

// --- Handoffs ---

// The headings of a pointer, in the order the plugin writes them. The work digest's heading has two endings.
const titles = {
  focus: 'Focus',
  requests: "The user's requests",
  userSteps: 'Open steps you gave the user',
  work: 'Your work (?:after the last commit|since the conversation started or was last compacted)',
  reply: 'Your last message',
  files: 'Files written this session with Write, Edit or NotebookEdit',
  uncommitted: 'Uncommitted changes',
  transcript: 'Transcript',
  commits: 'Commits',
}
type Title = keyof typeof titles
const optionalTitles: Title[] = ['work', 'uncommitted']

/** Takes a stored pointer apart into what `pointerText` was given. */
export const partsOf = (pointer: string, tokens: number): { parts: PointerParts; reply: string; work: string } => {
  const starts: { title: Title; at: number }[] = []
  let from = 0
  for (const title of Object.keys(titles) as Title[]) {
    const found = [...pointer.matchAll(new RegExp(`\\n\\n## ${titles[title]}\\n`, 'g'))]
    const at = found[0]?.index ?? -1
    // A focus or a message that quotes the plugin's own heading leaves no way to tell where the part ends.
    if (found.length > 1 || (at >= 0 && at < from)) throw new Error(`the stored pointer has a second or misplaced "${titles[title]}" heading`)
    if (at < 0) {
      if (optionalTitles.includes(title)) continue
      throw new Error(`the stored pointer has no "${titles[title]}" part`)
    }
    starts.push({ title, at })
    from = at + 2
  }
  const whole = (title: Title) => {
    const index = starts.findIndex(start => start.title === title)
    return index < 0 ? '' : pointer.slice(starts[index]!.at + 2, starts[index + 1]?.at)
  }
  // Without its heading, and without the line that explains the part.
  const body = (title: Title, introLines = 0) => whole(title).split('\n').slice(1 + introLines).join('\n')
  return {
    parts: {
      tokens,
      focus: body('focus'),
      requests: body('requests', 1),
      userSteps: body('userSteps'),
      files: body('files', 1),
      uncommitted: body('uncommitted'),
      transcriptPath: body('transcript').split('\n')[0]!,
      commits: body('commits'),
    },
    reply: body('reply'),
    work: whole('work'),
  }
}

type Arm = { name: string; hasRecall: boolean; handoff: (item: Case) => string }
const pointerOf = (item: Case, searchHow?: string) => {
  const { parts, reply, work } = partsOf(item.pointer, item.pre)
  return pointerText(parts, reply, work, searchHow)
}
const summaryAndParts = (item: Case, searchHow?: string) => `${item.summary}\n\n${handoffText(partsOf(item.pointer, item.pre).parts, 'the quiz asks for one', searchHow)}`
const arms: Arm[] = [
  { name: 'pointer', hasRecall: false, handoff: item => pointerOf(item) },
  { name: 'summary', hasRecall: false, handoff: item => item.summary },
  { name: 'summary+parts', hasRecall: false, handoff: item => summaryAndParts(item) },
  { name: 'pointer+recall', hasRecall: true, handoff: item => pointerOf(item, recallHow(recallTool)) },
  { name: 'summary+parts+recall', hasRecall: true, handoff: item => summaryAndParts(item, recallHow(recallTool)) },
]

// --- Model calls ---

// The caller's session must not reach the child: its ids, its effort, its plugin folders.
const childEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name === 'CLAUDE_CONFIG_DIR' || !/^(?:CLAUDE|T3CODE|ANTHROPIC)/.test(name)),
) as Record<string, string>

type Call = { text: string; seconds: number; inputTokens: number; outputTokens: number; turns: number; tools: string[]; offered: string[] }

async function askClaude(prompt: string, model: string, folder: string, extra: string[] = []): Promise<Call> {
  const startedAt = performance.now()
  const child = Bun.spawn(
    ['claude', '-p', '--model', model, '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--strict-mcp-config', '--tools', '', ...extra],
    { cwd: folder, env: childEnv, stdin: new Blob([prompt]), stdout: 'pipe', stderr: 'pipe', timeout: 900_000 },
  )
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  const rows = stdout.split('\n').flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
  const result = rows.findLast(row => row.type === 'result')
  if (!result || result.is_error) throw new Error(`claude failed: ${String(result?.result ?? '').slice(0, 300)} ${stderr.slice(-300)}`)
  const usage = result.usage ?? {}
  return {
    text: String(result.result),
    seconds: (performance.now() - startedAt) / 1000,
    inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
    outputTokens: usage.output_tokens ?? 0,
    turns: result.num_turns ?? 1,
    tools: rows
      .filter(row => row.type === 'assistant')
      .flatMap(row => row.message.content.filter((part: { type: string }) => part.type === 'tool_use').map((part: { name: string }) => part.name)),
    offered: rows.find(row => row.type === 'system' && row.subtype === 'init')?.tools ?? [],
  }
}

const jsonArray = (text: string, length: number): unknown[] => {
  const found = text.match(/\[[\s\S]*\]/)
  const value: unknown = found ? JSON.parse(found[0]) : null
  if (!Array.isArray(value) || value.length !== length) throw new Error(`expected a JSON array of ${length}, got: ${text.slice(0, 200)}`)
  return value
}

/** One more try: a model sometimes breaks the JSON, and a call can fail on the way. */
const twice = async <T>(make: () => Promise<T>): Promise<T> =>
  make().catch(error => {
    console.error(`trying again: ${error instanceof Error ? error.message : String(error)}`)
    return make()
  })

/** Runs the tasks with at most `size` at a time. */
async function pool<T>(size: number, tasks: readonly (() => Promise<T>)[]): Promise<T[]> {
  const results: T[] = []
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(size, tasks.length) }, async () => {
      while (next < tasks.length) {
        const index = next++
        results[index] = await tasks[index]!()
      }
    }),
  )
  return results
}

const shuffled = <T>(items: readonly T[]): T[] => {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1))
    ;[copy[index], copy[other]] = [copy[other]!, copy[index]!]
  }
  return copy
}

// --- Commands ---

const readCases = (): Case[] => (existsSync(casesFile) ? JSON.parse(readFileSync(casesFile, 'utf8')) : [])
const rowsOf = (file: string) => createInterface({ input: createReadStream(file), crlfDelay: Infinity })

/** Copies the transcript up to and including the compaction's own row, which `recall` needs to see where it stands. */
async function cutTranscript(item: Case, target: string) {
  const output = createWriteStream(target, { mode: 0o600 })
  let index = 0
  let last = ''
  for await (const line of rowsOf(item.transcript)) {
    last = line
    if (!output.write(`${line}\n`)) await once(output, 'drain')
    if (index++ === item.boundaryIndex) break
  }
  output.end()
  await once(output, 'finish')
  if (!last.includes('"compact_boundary"')) throw new Error(`row ${item.boundaryIndex} of ${item.transcript} is not a compaction`)
}

type Search = { query: string; ms: number }
type Answered = Call & { caseIndex: number; arm: string; repeat: number; answers: string[]; searches: Search[]; handoffLength: number }
type Graded = { caseIndex: number; repeat: number; grade: number; scores: Record<string, number[]> }

const mean = (values: readonly number[]) => (values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0)
const percent = (value: number) => `${(value * 100).toFixed(1)}%`
const table = (rows: readonly (readonly string[])[]) => {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => row[column]!.length)))
  return rows.map(row => row.map((cell, column) => (column ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!))).join('  ')).join('\n')
}

async function runQuiz() {
  const all = readCases()
  if (!all.length) throw new Error(`no cases in ${casesFile}`)
  const picked = option('--cases', '') ? option('--cases', '').split(',').map(Number) : all.map((_, index) => index)
  if (picked.some(index => !all[index])) throw new Error(`--cases takes numbers from 0 to ${all.length - 1}`)
  const names = option('--arms', arms.map(arm => arm.name).join(',')).split(',')
  const unknown = names.find(name => !arms.some(arm => arm.name === name))
  if (unknown !== undefined) throw new Error(`no arm "${unknown}"; the arms are ${arms.map(arm => arm.name).join(', ')}`)
  const chosen = arms.filter(arm => names.includes(arm.name))
  const repeats = count('--repeats', 2)
  const grades = count('--grades', 2)
  const jobs = count('--jobs', 8)
  const scratch = mkdtempSync(join(tmpdir(), 'compact-timing-quiz-'))
  // An empty folder: the model reads no project instructions from it.
  const folder = join(scratch, 'empty')
  mkdirSync(folder)
  const startedAt = Date.now()
  try {
    if (chosen.some(arm => arm.hasRecall)) await Promise.all(picked.map(index => cutTranscript(all[index]!, join(scratch, `${index}.jsonl`))))

    const answerOne = async (caseIndex: number, arm: Arm, repeat: number): Promise<Answered> => {
      const item = all[caseIndex]!
      const handoff = arm.handoff(item)
      const log = join(scratch, `${caseIndex}-${arm.name}-${repeat}.log`)
      const server = { command: process.execPath, args: [join(import.meta.dir, 'quiz-recall-server.ts'), join(scratch, `${caseIndex}.jsonl`), log] }
      const extra = arm.hasRecall ? ['--mcp-config', JSON.stringify({ mcpServers: { 'compact-timing': server } }), '--allowedTools', recallTool] : []
      const how = arm.hasRecall
        ? `Answer each question from it and from what the \`${recallTool}\` tool finds in the earlier transcript. If neither says`
        : 'Answer each question from it alone. If it does not say'
      const prompt = `Here is all you know about earlier work:\n<context>\n${handoff}\n</context>\n${how}, answer "not in context"; never guess. Reply with only a JSON array of answer strings, in order.\n${JSON.stringify(item.questions.map(question => question.q))}`
      return twice(async () => {
        writeFileSync(log, '')
        const call = await askClaude(prompt, answerModel, folder, ['--no-session-persistence', ...extra])
        // Any other tool could read the reference answers.
        const allowed = arm.hasRecall ? [recallTool] : []
        if ([...call.offered, ...call.tools].some(tool => !allowed.includes(tool)) || call.offered.length !== allowed.length)
          throw new Error(`the answering model had the wrong tools: ${call.offered.join(', ') || 'none'}`)
        const searches = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Search)
        return { ...call, caseIndex, arm: arm.name, repeat, answers: jsonArray(call.text, item.questions.length).map(String), searches, handoffLength: handoff.length }
      })
    }
    const rounds = Array.from({ length: repeats }, (_, repeat) => repeat)
    const readings = Array.from({ length: grades }, (_, grade) => grade)
    const answered = await pool(jobs, rounds.flatMap(repeat => picked.flatMap(index => chosen.map(arm => () => answerOne(index, arm, repeat)))))
    console.error(`${answered.length} sets of answers after ${Math.round((Date.now() - startedAt) / 1000)} s`)

    const gradeOne = async (caseIndex: number, repeat: number, grade: number): Promise<Graded> => {
      const item = all[caseIndex]!
      const order = shuffled(chosen.map(arm => arm.name))
      // The last letters of the alphabet: X, Y, Z for three arms.
      const letters = order.map((_, index) => String.fromCharCode(91 - order.length + index))
      const answersOf = (name: string) => answered.find(one => one.caseIndex === caseIndex && one.repeat === repeat && one.arm === name)!.answers
      const items = item.questions.map((question, index) => ({
        q: question.q,
        ref: question.a,
        ...Object.fromEntries(order.map((name, at) => [letters[at]!, answersOf(name)[index]!])),
      }))
      const prompt = `Grade answers against the reference. For each question and each of the candidates ${letters.join(', ')} give 1 (correct on what matters), 0.5 (partly), 0 (missing) or -1 (wrong claim). Reply with only a JSON array, one object {${letters.map(letter => `"${letter}":..`).join(',')}} per question.\n${JSON.stringify(items)}`
      return twice(async () => {
        const call = await askClaude(prompt, gradeModel, folder, ['--no-session-persistence'])
        const rows = jsonArray(call.text, item.questions.length) as Record<string, number>[]
        const scores = Object.fromEntries(order.map((name, at) => [name, rows.map(row => row[letters[at]!]!)]))
        if (Object.values(scores).flat().some(score => ![1, 0.5, 0, -1].includes(score))) throw new Error('a grade is missing or not one of 1, 0.5, 0, -1')
        return { caseIndex, repeat, grade, scores }
      })
    }
    const graded = await pool(jobs, rounds.flatMap(repeat => picked.flatMap(index => readings.map(grade => () => gradeOne(index, repeat, grade)))))

    const summary = chosen.map(arm => {
      const runs = rounds.flatMap(repeat =>
        readings.map(grade => mean(graded.filter(one => one.repeat === repeat && one.grade === grade).flatMap(one => one.scores[arm.name]!))),
      )
      const scores = graded.flatMap(one => one.scores[arm.name]!)
      const calls = answered.filter(one => one.arm === arm.name)
      return {
        arm: arm.name,
        score: mean(runs),
        lowest: Math.min(...runs),
        highest: Math.max(...runs),
        runs,
        // In one run over all the cases, as the score is.
        wrong: scores.filter(score => score === -1).length / runs.length,
        missing: scores.filter(score => score === 0).length / runs.length,
        searches: mean(calls.map(one => one.searches.length)),
        slowestSearch: Math.max(0, ...calls.flatMap(one => one.searches.map(search => search.ms))),
        seconds: mean(calls.map(one => one.seconds)),
        inputTokens: mean(calls.map(one => one.inputTokens)),
        outputTokens: mean(calls.map(one => one.outputTokens)),
        handoffLength: mean(calls.map(one => one.handoffLength)),
        perCase: picked.map(index => mean(graded.filter(one => one.caseIndex === index).flatMap(one => one.scores[arm.name]!))),
      }
    })
    const whole = (value: number) => Math.round(value).toLocaleString('en')
    console.log(
      table([
        ['arm', 'score', 'low-high', 'wrong', 'missing', 'searches', 'slowest', 'seconds', 'tokens in', 'tokens out'],
        ...summary.map(row => [
          row.arm,
          percent(row.score),
          `${percent(row.lowest)}-${percent(row.highest)}`,
          row.wrong.toFixed(1),
          row.missing.toFixed(1),
          row.searches.toFixed(1),
          `${(row.slowestSearch / 1000).toFixed(1)} s`,
          row.seconds.toFixed(0),
          whole(row.inputTokens),
          whole(row.outputTokens),
        ]),
      ]),
    )
    const questions = picked.reduce((total, index) => total + all[index]!.questions.length, 0)
    console.log(
      `\nlow-high: ${repeats * grades} runs (${repeats} sets of answers, each graded ${grades} times). wrong and missing: of ${questions} questions, per run. The columns after them are per case.\n`,
    )
    console.log(table([['score by case', ...picked.map(String)], ...summary.map(row => [row.arm, ...row.perCase.map(score => (score * 100).toFixed(0))])]))
    const results = join(casesFolder, 'results')
    mkdirSync(results, { recursive: true, mode: 0o700 })
    const file = join(results, `${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}.json`)
    writeFileSync(file, JSON.stringify({ answerModel, gradeModel, summary, answered, graded }, null, 1), { mode: 0o600 })
    console.log(`\n${Math.round((Date.now() - startedAt) / 1000)} s. Full results: ${file}`)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

const questionPrompt =
  'Another session will continue this work with only a short handoff. Write 12 factual questions it may need answered to continue correctly, all answerable from this conversation: 3 on things the user asked for, decided or forbade; 3 on current state and what is still open; 3 on exact values (names, ids, paths, numbers, commands); 3 on what failed, was ruled out, or was learned and why. Cover the whole conversation, not only its end, and pick what matters for future work. Reply with only a JSON array of {"q":..., "a":...}; answers one or two sentences.'

const textOf = (row: { message?: { content?: unknown } }): string => {
  const content = row.message?.content
  return typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text ?? '').join('\n') : ''
}

/** A new case from a compaction the plugin made in pointer mode. Two calls, each with the whole conversation. */
async function buildCase() {
  const transcript = resolve(option('--transcript', ''))
  const boundaryIndex = Number(option('--boundary', 'x'))
  if (!args.includes('--transcript') || !Number.isInteger(boundaryIndex))
    throw new Error('build needs --transcript <file.jsonl> and --boundary <row of the compact_boundary, from 0>')
  const folder = mkdtempSync(join(tmpdir(), 'compact-timing-quiz-'))
  const session = crypto.randomUUID()
  // Where Claude Code looks for the sessions of that folder.
  const project = join(childEnv.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'))
  const copy = join(project, `${session}.jsonl`)
  mkdirSync(project, { recursive: true })
  try {
    let index = 0
    let pre = 0
    let pointer = ''
    const output = openSync(copy, 'w', 0o600)
    try {
      for await (const line of rowsOf(transcript)) {
        const row = JSON.parse(line)
        if (index < boundaryIndex) {
          if (row.sessionId) row.sessionId = session
          writeSync(output, `${JSON.stringify(row)}\n`)
        } else if (index === boundaryIndex) {
          if (row.subtype !== 'compact_boundary') throw new Error(`row ${index} is not a compaction`)
          pre = row.compactMetadata?.preTokens ?? 0
        } else if (row.type === 'user' && textOf(row).startsWith('Compacted by the compact-timing plugin') && textOf(row).includes('in pointer mode')) {
          pointer = textOf(row)
          break
        } else if (index > boundaryIndex + 12) break
        index++
      }
    } finally {
      closeSync(output)
    }
    if (!pointer) throw new Error('no pointer follows that compaction: build needs one the plugin made in pointer mode')
    partsOf(pointer, pre)
    const asked = await askClaude(questionPrompt, answerModel, folder, ['--resume', session, '--fork-session', '--no-session-persistence'])
    const questions = jsonArray(asked.text, 12) as Question[]
    await askClaude('/compact', answerModel, folder, ['--resume', session])
    const summary = readFileSync(copy, 'utf8')
      .split('\n')
      .slice(boundaryIndex)
      .filter(line => line.includes('"isCompactSummary":true'))
      .map(line => textOf(JSON.parse(line)))
      .at(-1)
    if (!summary) throw new Error('Claude Code wrote no summary')
    mkdirSync(casesFolder, { recursive: true, mode: 0o700 })
    // Read again just before the write: another build may have finished meanwhile.
    const cases = [...readCases(), { transcript, boundaryIndex, pre, questions, pointer, summary }]
    writeFileSync(casesFile, JSON.stringify(cases, null, 1), { mode: 0o600 })
    console.log(`case ${cases.length - 1} added to ${casesFile}`)
  } finally {
    rmSync(folder, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  if (command === 'run') await runQuiz()
  else if (command === 'build') await buildCase()
  else if (command === 'list') {
    console.log(`arms: ${arms.map(arm => arm.name).join(', ')}`)
    for (const [index, item] of readCases().entries()) console.log(`case ${index}: ${item.questions.length} questions, compacted at ${item.pre} tokens, ${item.transcript}`)
  } else throw new Error(`no command "${command}": list, run or build`)
}
