# claude-codemode

A Claude Code plugin (function-hooks API) that gives the model one tool, `mcp__codemode__run`, in
place of every tool that only moves data: built-ins (Read, Write, Edit, Bash, WebFetch, …) and all
MCP tools. The model writes a TypeScript async-function body; it runs in a Secure Exec VM and
reaches tools only through `tools.call(name, input)`, `tools.search(query)`,
`tools.zoom(filePath, region)` and `inputs`.

## Layout

```text
.claude-plugin/plugin.json   # manifest
.claude-plugin/types/        # written by Claude Code when it loads the plugin; gitignored, never edit
hooks/register.ts            # plugin side: registers `run`, hides relayed tools, runs and backgrounds runs
hooks/run-tool.ts            # `run`'s name, schema, description, the tools it relays; its result
hooks/server-process.ts      # spawns the server, and again whenever it exits
hooks/server-exit.ts         # why the server stopped, in plain words: its stderr's runtime chatter left out
hooks/server-connection.ts   # asks the server; checks, kills and replaces one that stopped answering
hooks/tool-relay.ts          # runs the programs' tool calls and posts the answers back
hooks/call-log.ts            # opt-in rows summing up a run's calls (CLAUDE_CODEMODE_CALL_LOG, off by default)
hooks/run-owners.ts          # runs a subagent started: never backgrounded, Bash kept in the foreground
hooks/codemode.test.ts       # `claude plugin test .`
codemode/server.ts           # Bun child: socket server, runs by id, stopping them
codemode/program.ts          # one program: type check, evaluate in a pooled context, its reply; VM failures spotted
codemode/checker.ts          # warm TypeScript language service: type check, last expression returned, types stripped
codemode/guest.ts            # guestApi: the program's globals ($, read, write, edit, keep, tools), injected as source
codemode/shorthands.ts       # host side of $, read, write, edit: quoting, relative paths, results parsed
codemode/scratch.ts          # the server's own TMPDIR, gone servers' swept; imported first by server.ts
codemode/install.ts          # `bun install` once per plugin directory: a pid lock, Bun's unpacking in our own dir
codemode/prune.ts            # after a version's install: older cached versions nothing holds open, removed
codemode/vm.ts               # the VM: made by the first run, again when it fails or its sidecar grows, shut down when idle
codemode/host-functions.ts   # what a program reaches the host through: tools, shorthands, runs; tickets; keep
codemode/sidecar-memory.ts   # the sidecar process and its resident memory, from /proc
codemode/relay.ts            # tool calls out as stdout lines, answers in from `/answer`; whole output; the call limit
codemode/waiting.ts          # a promise waited on a while, durations as people say them, a call named in a message
codemode/image.ts            # returned pictures out of the value, PDF page pictures, zoom
codemode/png.ts              # Bun.Image's RGBA PNGs to pixels and back, for the crop
codemode/catalog.ts          # tool input types from the generated d.ts, type-check prelude, search
codemode/server.spec.ts      # `bun test`; spec-harness.ts spawns the real server and plays the plugin
codemode/shorthands.spec.ts  # the shorthands, keep, runs, cap, background pictures, scratch directory
codemode/memory.spec.ts      # sidecar memory flat over hundreds of runs; recycled, and shut down when idle; servers of its own
codemode/install.spec.ts     # one install for sessions started together; a killed one's lock and leftovers taken over
codemode/prune.spec.ts       # old versions removed unless held, current and newer kept, links never followed, no prune in a checkout
codemode/spec-answers.ts     # the canned tool answers and fixture files the specs' stand-in engine uses
codemode/package.json        # runtime deps only (secure-exec, typescript, zod), `bun install`ed on first session start
                             # until node_modules/.codemode-installed says one finished: a cut-short install broke every start
package.json                 # dev tooling only: oxlint, oxfmt, begone-slop, typescript, @types/bun;
                             # its empty `overrides` keeps Claude Code's plugin install from installing them
.githooks/                   # pre-commit and pre-push, wired by `prepare`
.claude/settings.json        # developing this repo only: refuses Bash commands that skip the hooks
```

## Two runtimes

- `hooks/` runs inside Claude Code's plugin environment: no Node, no npm packages, no `eval`, no
  WebAssembly. It can import other plugin files and types from `'claude-code'`, nothing else. Talk
  to the outside through `$` only. The API's types are in
  `.claude-plugin/types/claude-code/index.d.ts`; grep it for the event or noun at hand.
- `codemode/` is Bun ≥ 1.4 (for `Bun.Image`), spawned by the plugin as `bun <absolute path>/server.ts` with
  `$.process.spawn` for the session's life. Use Bun's own APIs (`Bun.serve`, `Bun.file`,
  `Bun.Image`, `bun:test`) before `node:*` ones; zod stays because secure-exec takes only zod.

They talk in two directions: the server writes `CODEMODE_READY {socketPath, pid}` and
`CODEMODE_TOOL_CALL {callId, input, discardResult?}` lines on stdout; the plugin `POST`s `/run`,
`/wait`, `/stop` and `/answer` (and `GET`s `/health`) on the server's Unix socket with
`$.http.fetch({ socketPath })`; every reply is JSON, a run's `{ text, images }`. Keep stdout for the
protocol alone.

## Decisions that hold

- Conversation tools stay outside `run` (`CONVERSATION_TOOLS` in `hooks/run-tool.ts`): Agent,
  AskUserQuestion, Skill, ToolSearch, plan and worktree tools, Workflow. Their output is for the
  model to read, or they change the session. `CLAUDE_CODEMODE_CUSTOM_CONVERSATION_TOOLS` adds more
  (comma separated, trailing `*` matches by prefix, e.g. `mcp__executor__*`).
- Replace, never duplicate: relayed tools stay registered but are deferred (`tool.describe`) and
  cut from the deferred-tools reminder (`prompt.attachment`). Denying them or `--disallowedTools`
  removes them from the session, and then `$.tool.call` cannot reach them either.
- Relay through `$.tool.call`, not `$.mcp.call`: the latter skips permission prompts.
- `run` only stays in the prompt list because `$.ui.invalidate('tool.describe')` follows its
  registration.
- Strings with quotes, backticks or backslashes travel in `inputs`, never inlined into `code`.
- One VM per server, and runs go side by side in it, each with its own stdout (measured). Never use
  secure-exec's one-shot `evaluate` (~9 s). The plugin names each run (`runId`), so a `/run` sent
  again after a failed fetch waits on the same program.
- Secure Exec fails any one host call past 30 s (`timed out waiting for sidecar response after
  30s`), whatever `limits.hostFunctions` or `limits.jsRuntime.syncRpcWaitTimeoutMs` say
  (measured). So `codemode.call` and `codemode.zoom` answer at once with a ticket, and the guest
  waits on it with `codemode.wait` in `HOST_WAIT_MS` (20 s) rounds.
- Every VM limit is `NO_LIMIT_MS` (a day): the server's own limits stop a run, not the VM. A run
  still going after `CLAUDE_CODEMODE_BACKGROUND_AFTER_MS` (120 s) moves to the background: `run`
  answers with its id, the plugin keeps asking `/wait`, and hands the model the reply with
  `$.prompt.submit`. Pictures cannot travel in a plugin's prompt; the message counts them.
  `tools.stopRun(id)` stops one.
- A hung run must end. A run going grows its sidecar ~4 MB a minute (0.24 GB an hour), whether
  it waits on a tool call in 20 s rounds, in 2 s rounds, or on a bare `setTimeout`, while an idle
  sidecar stays flat (measured): the growth is Secure Exec's, per minute an evaluate is pending,
  not per call. And one held a sidecar's recycling off for 6.6 h (an MCP call that never
  returned), others 9 h and 3.5 h, while the sidecar grew to 1.5 GB (seen). So a relayed call with
  no answer in 15 min fails (`CLAUDE_CODEMODE_MAX_TOOL_CALL_MS`), naming the call and how long it
  waited; Bash stops itself by 10 min, so only a hung call gets there. A run is stopped after 2 h
  (`CLAUDE_CODEMODE_MAX_RUN_MS`), naming the calls it still waited on. `0` turns either off; the
  plugin sends them per run, the server holds the defaults. The plugin's own `$.tool.call` of a cut
  call goes on (it takes no signal), and its late answer finds no call.
- An interrupt `POST`s `/stop`: the run's waiting tool calls fail first, then the evaluate is
  aborted. An abort during a host call logs a sidecar panic (`RefCell already mutably borrowed`),
  yet the run still resolves `cancelled` and the VM keeps working (measured).
- Recovery, from what failed in past sessions: a call that throws, a check that cannot run, or a
  `SidecarProcessExited` failure replaces the VM (`shutdown()`, then `createVm`); a VM that cannot
  be made again exits the server. The plugin starts an exited server again (up to five times in
  five minutes). A failed fetch checks `/health`; a server that does not answer is sent SIGTERM,
  SIGKILL 3 s later, and the request goes to the next one, except a `/run`: a program that killed
  its own server ran again on the next and killed it too (measured), so that run reads as failed.
  A run lost with its server reads `no run <id> here`.
- The install runs as `bun install.ts` with `$.process.run`'s longest timeout (10 min): its default
  30 s cut every cold-cache install (1.2 GB of sidecar binaries), so none finished, every session
  start tried again, and Bun left each package it was unpacking half-written in /tmp for good
  (25 of them, 4.5 GB, seen). install.ts holds a lock directory with its pid, so sessions started
  together wait for one install, and points `BUN_TMPDIR` at `codemode/.install-tmp`, removed
  when the install ends and before the next one.
- Claude Code installs a plugin's root `package.json` itself when a lockfile sits beside it: it
  writes a `package.json` and lockfile of its own with every list, `devDependencies` included, and
  runs `npm ci --ignore-scripts` in a temporary directory, so a root `.npmrc` (`omit=dev`) is never
  read. That put the dev tooling (95 MB) in every installed version. It refuses a `package.json`
  that sets `overrides` and installs nothing, with no error shown (Claude Code 2.1.332, measured
  with an isolated `CLAUDE_CONFIG_DIR`: 95 MB of `node_modules` without it, none with
  `"overrides": {}`, the plugin enabled). npm treats an empty `overrides` as none, so the dev
  workflow is unchanged. `install.ts` runs `bun install --production`, so dev dependencies never reach the server's either.
- Claude Code keeps every version it installs under `plugins/cache/<marketplace>/codemode/<version>/`
  and removed none: with `codemode/node_modules` (2.1 GB apparent, hardlinked from Bun's cache, so a
  version costs new disk only when that cache changed meanwhile) the laptop ran down to 1.8 GB free
  (seen). So the install that ran for a version then removes the older version directories
  (`prune.ts`), only when its own root is a semver directory under a `plugins/cache/` path, never
  a link, and only those no process holds: no `/proc/<pid>/cwd`, `exe`, `fd/*` or `maps` path
  under it, and no `.in_use/<pid>` marker (Claude Code's own, one per session) whose process runs.
  A version still held then stays until the next version's install. It logs to stderr and never
  fails the install.
- The server is spawned by its absolute path: a `pkill -f "bun server.ts"` once killed every
  session's server at once.
- Long output arrives whole: the engine cuts a long result to a `<persisted-output>` preview (Bash's
  `stdout` at 30,000 characters) and saves it under `<config>/projects/*/tool-results/`; the relay
  reads that file back, from no other directory. Read past its 256 KB cap is read again in pages
  with `offset` and `limit`.
- Host function schemas reject `z.unknown()`; use `z.looseObject({})`. Loose values (`$`'s
  interpolations, `keep`'s values) travel as JSON text and are parsed with zod on the host.
- Type checks run on the host, in a TypeScript 6 language service kept warm (`checker.ts`):
  Secure Exec's `vm.typescript.check` boots a compiler per call, ~1.4 s even for one line, against
  6–19 ms warm (measured). It mirrors what that check accepted: libs esnext + dom, `strict: false`
  (TypeScript 6 defaults to strict). TypeScript 7 is the Go port with only `unstable/*` APIs, so
  it stays a dev tool here.
- A program's last statement, when an expression, becomes its `return`. Its value is passed through
  JSON in the guest: Secure Exec fails an `undefined` value with `evaluation_serialization_failed`
  (measured), so no value reads as `null`, shown as the console output alone or `(no value)`.
- `transpileModule` puts `"use strict";` first; an evaluated expression cannot hold it, so
  `stripTypes` drops it and the closing `;`.
- Runs evaluate in contexts from a pool, one per run going side by side, never reset: a warm
  context evaluates in ~9 ms against ~95 ms fresh, and a reset context is cold again (measured).
  A stopped run's context is disposed; contexts are disposed before their VM, which otherwise logs
  `ERR_AGENTOS_VM_FORCED_PROCESS_FINALIZE`.
- Each evaluate leaves ~0.3 MB in the sidecar until its context is disposed, even `1` (measured):
  sidecars reached 1.9 GB over a long session. So a context is retired after 50 runs
  (`CODEMODE_CONTEXT_MAX_RUNS`); `memory.spec.ts` holds 400 runs under 40 MB of growth, against
  ~120 MB without it. The sidecar never hands memory back to the OS, not even after `vm.dispose()`
  and a new VM in it: only a new sidecar does. So when a run ends with none going and the sidecar
  holds over 1 GB, resident plus swapped out (`CODEMODE_SIDECAR_RECYCLE_MB`; on a laptop short of
  memory, resident alone read hundreds of MB low), the VM is made again in a new one; `keep` and
  the runs are on the host and stay. Never while a run is going: its evaluate and tickets would go,
  which is why a hung run has to end (above).
- The VM is made by the first run, not at server start, and after 10 min with no run
  (`CODEMODE_SIDECAR_IDLE_MS`, `0` for never) it is shut down with its sidecar the way a recycle
  does it, and nothing made in its place: 9 sessions' sidecars held 2.5 GB, ~200 MB each even
  with few runs, mostly swapped out (seen). The timer is armed when a run ends with none going; one
  still going skips it. A run that starts during the shutdown waits for it, then makes a new VM.
  The first run after costs ~0.9 s against ~25 ms warm (measured); `keep` stays on the host.
- `$` is Bun Shell's API, not Bun: the guest is Secure Exec's V8, and a host-side `Bun.$` would
  skip every permission check. Each command is a relayed Bash call. Bash merges stderr into stdout
  and gives no exit code in its record: a failed command's text opens `Exit code N` (measured).
  The description says "Bun Shell's `$`", never that the VM is Bun.
- `guest.ts` reaches the VM as `guestApi.toString()` (Bun's transpiled source), so it may use
  nothing outside its own body. The host functions behind it are ticketed like `codemode.call`.
- The server points `TMPDIR` at `$TMPDIR/claude-codemode/<pid>/` before Secure Exec loads: the
  sidecar's shadow roots, sockets and import caches (~21 MB each) went there, not loose in /tmp
  where a killed server left them for good (1.2 GB measured). On start, directories whose pid no
  longer runs are swept.
- A relayed `$.tool.call` gets no transcript row of its own, and an Edit no diff: only `run` shows
  (seen in a live session). The `run` row already shows the program and its value, so the extra
  rows `call-log.ts` writes are off by default: `CLAUDE_CODEMODE_CALL_LOG=run` sums up each run in
  one `$.ui.log` row (a row per call, `calls`, was a wall of rows), which the model never reads; the Edit and Write line counts
  come from the input, not the result. The engine leads every `$.ui.log` row with `codemode:`
  already, so no text adds it. Tool call lines carry their `runId` for this.
- A plugin's `$.prompt.submit` and `$.tool.call` act in the main loop, never a subagent's (only
  the test kit's `$.tool.call` takes an `agentId`): a subagent's background run reply and the
  completion notice of its relayed Bash `run_in_background` both landed in the parent session
  (seen). So a run whose `tool.call` carries an `agentId` is never backgrounded, and its relayed
  Bash refuses `run_in_background` and gets Bash's longest timeout (600 s) when it set none, since
  past its default 2 min the engine backgrounds a command itself (`run-owners.ts`).
- With Claude Code's own Code Mode on (a `REPL` tool at `session.start`), codemode registers
  nothing and leaves tool descriptions alone. The test kit cannot raise `session.start`, so this
  has no hooks test.
- Pictures reach the model only when the program returns them. The server swaps each one's
  `base64` for `[image N]` and keeps the rest of its record; `run` answers with a text block and
  `{ type: 'image', source: { type: 'base64', media_type, data } }` blocks. The engine refuses an
  MCP-style `{ content }` result, and `{ data, mimeType }` image blocks fail at the API.
- Read with `pages` hands a plugin the PDF's `outputDir`, never the page pictures: the server loads
  `page-N.*` from there after the relayed Read.
- `tools.zoom` relays Read first as its permission check (`discardResult`, so the picture's bytes
  don't travel back), and a relative path is resolved against the session's directory first, so both
  name the same file. `Bun.Image` has no crop: `png.ts` slices its RGBA PNG output, then
  `Bun.Image` enlarges each pixel to a block up to Read's 2000 px long edge.
- No `idleTimeout` on `Bun.serve`: a Unix socket has none, and a run never times out.
- `$.http.fetch` aborts any request after 30 s, undocumented. `/run` and `/wait` answer within
  `REPLY_WAIT_MS` (20 s) with the reply or `{ pendingRunId }`; the plugin polls `/wait` until done.
  A single fetch that outlived 30 s left the program running unseen, and the model retried it.
- Long commands are the session's own background tasks: relayed Bash takes `run_in_background`
  and the completion notice reaches the model. The server backgrounds nothing itself: a run in the
  background is only the plugin no longer waiting on it.

## Commands

```sh
npm install                                # dev tooling (root); the plugin installs codemode/ itself
npm run lint                               # oxlint, type-aware, warnings fail
npm run fmt                                # oxfmt; `fmt:check` to verify
npm run typecheck                          # tsc 7 over hooks/ and codemode/
npm test                                   # both suites (needs bun on PATH)
claude plugin validate .
claude --plugin-dir .                      # load it in a session
```

`claude` may be a shell alias; scripts should call the binary on `PATH`.

Installs wait three days for a new release, set in `.npmrc` as `min-release-age`. A version an exact
pin asks for fails with `ETARGET`, and a young optional dependency is skipped with no error. A
lockfile's entries aren't re-checked, so `npm ci` and a plain `npm install` keep working. A bump you
mean to make passes `--min-release-age=0` or `--before=<date>` once (all measured on npm 11.20.0).
npm 10.9.2 reads the setting and installs the young version anyway, so the guard needs a recent npm
to hold but nothing breaks without one (measured).

## Git hooks

Plain scripts in `.githooks`, and `prepare` points `core.hooksPath` at them. Formatting, lint on
staged files and the typecheck run on commit; the whole repo's lint, the format check and both test
suites run on push. `claude plugin test` needs `claude` on `PATH` and nothing else: it passed with
an empty `HOME`, no environment and no network (measured), so the hook runs all of `npm test`.

`prepare` sets the path only when `.git` sits beside `package.json`. A marketplace install copies
the plugin without `.git`, where `git config` fails, and a copy inside someone else's repo must not
repoint that repo's hooks. In a linked worktree `git config` writes the config it shares with the
main checkout, so install there with `--ignore-scripts` to leave the setting alone.

A Claude Code hook refuses the Bash commands that skip them: `--no-verify` and its abbreviations,
`git commit -n`, and changing `core.hooksPath`. It drops quoted text first, so a commit message
mentioning a flag passes. It is project settings under `.claude/`, never a plugin hook: `hooks/` and
`.claude-plugin/` are what the plugin ships to other people's sessions.

`.claude/worktrees/` is gitignored because oxlint and oxfmt walk into it otherwise, and a worktree's
files would fail the main checkout's push (measured). `claude plugin test` skips it either way.

A fresh checkout has no `.claude-plugin/types/` until Claude Code loads the plugin from it, so the
typecheck fails there. It passes `--noEmit` because that missing config is what carries `noEmit`:
without the flag `tsc` wrote a `.js` beside every source, and a server spec failed until they were
gone (measured).

## Lint

`.oxlintrc.json` extends `@jliocsar/begone-slop`'s preset; read the preset and its README rather
than restating them here. Fix rules in the begone-slop repo, never here. Off on purpose:
`begone-slop/no-comments` (comments are wanted) and `begone-slop/no-try-catch` (no Effect here).

`hooks/` has no schema library, so its two parses of the server's JSON (tool call lines, run
replies) are `SAFETY:` commented assertions with an inline disable. Everything the server receives
is parsed with zod.

Type-aware lint over all of `hooks/` can be killed (tsgolint `SIGTERM`, about 30 s in) by the
15,000-line API types. Then lint its files one at a time: `npx oxlint --type-aware --deny-warnings <file>`.

## Testing

- `hooks/*.test.ts` run against the engine via `claude plugin test`. Nothing sits beneath the
  plugin's hooks in a test, so add stand-in `on(...)` hooks for the engine's side.
- `codemode/*.spec.ts` run on `bun test`; `spec-harness.ts` spawns the real server once for every
  spec file and plays the plugin with canned answers from `spec-answers.ts`.
  It is `.spec.ts` because `claude plugin test .` loads every `*.test.ts` under the plugin root as
  a hooks test, and cannot be scoped to `hooks/`.
