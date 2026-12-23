#!/usr/bin/env bun
/**
 * The `recall` tool as an MCP server for `scripts/quiz.ts`: the plugin's description, input and search, on the transcript
 * given as the first argument. Every call is appended to the file given as the second. The answering model gets this
 * tool alone, so it cannot open the quiz's own files.
 */
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { recallDescription, recallSchema, searchTranscript } from '../hooks/recall'

const [transcript, log] = process.argv.slice(2)
if (!transcript || !log) throw new Error('usage: quiz-recall-server.ts <transcript> <log>')
const root = resolve(import.meta.dir, '..')

/** What `$.process.run` does in the plugin. */
const runProcess: Parameters<typeof searchTranscript>[0] = async (argv, init) => {
  const child = Bun.spawn([...argv], {
    cwd: init?.cwd,
    env: { ...process.env, ...init?.env },
    stdin: new Blob([init?.stdin ?? '']),
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: init?.timeoutMs,
  })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

const answer = async (method: string, params: { protocolVersion?: string; arguments?: { query?: unknown } }) => {
  if (method === 'initialize')
    return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'compact-timing', version: '1' } }
  if (method === 'tools/list')
    return { tools: [{ name: 'recall', description: recallDescription, inputSchema: recallSchema, annotations: { readOnlyHint: true } }] }
  if (method === 'tools/call') {
    const query = String(params.arguments?.query ?? '')
    const startedAt = performance.now()
    const text = await searchTranscript(runProcess, root, transcript, query)
    appendFileSync(log, `${JSON.stringify({ query, ms: Math.round(performance.now() - startedAt), text })}\n`)
    return { content: [{ type: 'text', text }] }
  }
  return {}
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue
  const message = JSON.parse(line)
  // A notification has no id and gets no answer. Calls run side by side, as Claude Code sends them.
  if (message.id !== undefined)
    void answer(message.method, message.params ?? {}).then(
      result => console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result })),
      error => console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error) } })),
    )
}
