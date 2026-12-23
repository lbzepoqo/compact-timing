# Releasing

A release bumps `version` in both `.claude-plugin/plugin.json` and `code-mode/.claude-plugin/plugin.json` when the
change touches code both plugins share (`code-mode/hooks/logic.ts`), then gets a tag and a GitHub release on the bump
commit:

```sh
gh release create v<version> --target <bump commit> --title "<version> (Code Mode <code-mode version>)" --notes "<what changed, one line per change>"
```

Installs don't read tags or releases: Claude Code takes the default branch and compares `version`. The release is the
changelog. Then update the installed copies: `claude plugin marketplace update lbzepoqo` and
`claude plugin update compact-timing@lbzepoqo`. A Claude Code that loads the plugin from this checkout (listed as
`compact-timing@inline` in `claude plugin list`) has nothing to update; its next session runs the new code.

# Testing

`bun test` fails here (no `claude-code/testing` module); run the tests through Claude Code, in the repo root and in
`code-mode/`, and typecheck both:

```sh
claude plugin test . && (cd code-mode && claude plugin test .)
~/.bun/bin/bunx tsc --noEmit -p . && (cd code-mode && ~/.bun/bin/bunx tsc --noEmit -p .)
```

The search behind the `recall` tool runs as its own process, which `claude plugin test` cannot start:
`bun test ./scripts/recall-search.check.ts`.

A change to a handoff's wording or parts is measured with `bun scripts/quiz.ts run` (98 model calls, about 4 minutes; try
one case first with `--cases 0 --repeats 1 --grades 1`). Compare it with a run of the old code: a difference inside the
low-high range says nothing. The cases and results in `~/.local/share/compact-timing-quiz` are private conversations:
never commit or quote them.

`tsc` reads the Claude Code API types from `.claude-plugin/types/` (gitignored) in both folders. Claude Code rewrites
them only when an interactive session loads the plugins; `claude -p` and `claude plugin test` leave them as they are.
After a Claude Code update, start one and quit before typechecking, then check that the first line of
`.claude-plugin/types/claude-code/index.d.ts` names the version `claude --version` prints. A folder Claude Code does not
trust yet stops at the trust prompt instead.

```sh
tmux new -d -s types 'claude --plugin-dir . --plugin-dir ./code-mode'; sleep 5; tmux kill-session -t types
head -1 .claude-plugin/types/claude-code/index.d.ts code-mode/.claude-plugin/types/claude-code/index.d.ts
```
