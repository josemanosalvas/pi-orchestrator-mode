# The plan-execute extension for Pi

Install and first configuration are in the [README](../README.md#pi-extension).

`pi install` loads a local path in place, so edits take effect on the next start or `/reload`. For a single run without installing, use `pi -e /path/to/pi-orchestrator-mode`. `/plan-execute status` shows whether the extension loaded; it stays off until a planner and an executor are configured.

## Configure

The configuration file is `<agent-dir>/plan-execute.json`, where `<agent-dir>` is Pi's agent directory, normally `~/.pi/agent`.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Whether sessions start with the loop on. `/plan-execute on` and `off` change it for the session. |
| `planner`, `executor` | required | `provider` and `model` as `pi --list-models` names them, and optionally `thinking`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Sign in with `pi auth login <provider>`; `pi auth check --provider <provider>` verifies it. |
| `bashGuard` | `"off"` | `off`: no check. `allowlist`: the planner's `bash` runs only what [the guard](#the-bash-guard) accepts. |
| `observeCommands` | common test, type-check and lint commands | Command lines the planner may run under the guard. A list you configure replaces the default; `[]` allows none. See [Observe commands](#observe-commands). |
| `planDisabledTools` | `[]` | Tools to remove while planning, besides `write` and `edit`. Use it for MCP tools with side effects. |
| `planSearchTools` | `true` | Turn on Pi's read-only `grep`, `find` and `ls` tools while planning. |
| `review` | `"never"` | When the planner reviews the executor's work. `never`: not at all; the executor cannot hand back. `stuck`: when the executor hands back. `final`: as `stuck`, and once more when the executor finishes the plan. See [Review](#review). |
| `reviewEveryToolCalls` | `0` | After this many executor tool calls, tell the executor to finish its current step and hand back. `0` turns it off. Needs `review` set to `stuck` or `final`. |
| `telemetryPath` | unset | A JSONL file to append [telemetry](#telemetry) to. |
| `plannerPromptPath`, `executorPromptPath` | unset | A file that replaces that role's prompt. A relative path is resolved against the configuration file. See [Custom prompts](#custom-prompts). |

The default `observeCommands` are `npm test`, `npm run test|check|lint|typecheck`, `pnpm test`, `pnpm run test|lint|typecheck`, `yarn test|lint|typecheck`, `node --test`, `pytest`, `python -m pytest`, `python3 -m pytest`, `ruff check`, `mypy`, `cargo test|check|clippy`, `go test`, `go vet` and `make test|check|lint`.

Environment variables override the file, and flags override both.

| Environment variable | Overrides |
|---|---|
| `PI_PLAN_EXECUTE_CONFIG` | The configuration file's path |
| `PI_PLAN_EXECUTE_ENABLED` | `enabled` (`1`/`0`, `true`/`false`, `on`/`off`) |
| `PI_PLAN_EXECUTE_PLANNER` | `planner`, as `provider/model` or `provider/model:thinking` |
| `PI_PLAN_EXECUTE_EXECUTOR` | `executor`, in the same form |
| `PI_PLAN_EXECUTE_BASH_GUARD` | `bashGuard` |
| `PI_PLAN_EXECUTE_REVIEW` | `review` |
| `PI_PLAN_EXECUTE_REVIEW_EVERY` | `reviewEveryToolCalls` |
| `PI_PLAN_EXECUTE_TELEMETRY` | `telemetryPath` |
| `PI_PLAN_EXECUTE_PLAN_SEARCH_TOOLS` | `planSearchTools` (`1`/`0`, `true`/`false`, `on`/`off`) |
| `PI_PLAN_EXECUTE_PLANNER_PROMPT` | `plannerPromptPath`, relative to Pi's working directory |
| `PI_PLAN_EXECUTE_EXECUTOR_PROMPT` | `executorPromptPath`, relative to Pi's working directory |

| Flag | Overrides |
|---|---|
| `--plan-execute-config <path>` | The configuration file's path |
| `--plan-execute-telemetry <path>` | `telemetryPath` |

While the loop is on, the extension selects the model for each phase. A model picked with `/model` lasts only until the next run starts.

### Custom prompts

The built-in prompts are `planner.md` and `executor.md` in [`prompts/no-review/`](../extensions/plan-execute/prompts/no-review/); with `review` set to `stuck` or `final`, they are [`prompts/planner.md`](../extensions/plan-execute/prompts/planner.md) and [`prompts/executor.md`](../extensions/plan-execute/prompts/executor.md). A file named by `plannerPromptPath` or `executorPromptPath` replaces one of them verbatim. Tools, the guard and hand-offs do not change, so a replacement must still tell the planner to hand off with `exit_plan_mode` and, unless `review` is `never`, the executor to hand back with `request_plan_review`, and a planner prompt must say what `bash` may do.

A missing, unreadable or empty file produces a warning, and the built-in prompt is used.

## How the loop works

### Planning

Every user message goes to the planner. It keeps every tool the [configuration](#configure) does not remove, MCP tools and other extensions' tools included, and either answers or calls `exit_plan_mode` with a plan.

### Hand-off

After `exit_plan_mode`, the extension switches to the executor's model and thinking level and starts a new run with the plan. The executor gets the tools you had before planning, plus `request_plan_review` if `review` is `stuck` or `final`.

A hand-off tool must be the only tool call in its message. Otherwise every call in the message is rejected and the model tries again.

### Review

The planner reviews in three cases:

- **You write while the executor is working.** Running tool calls finish, the run stops, and the planner gets your message with a note that the work may be half done.
- **The executor calls `request_plan_review`**, with `review` set to `stuck` or `final`. It sends a report, because the plan does not fit or a `reviewEveryToolCalls` checkpoint came up. After a checkpoint, its other tool calls are refused until it does.
- **The executor finishes the plan**, with `review` set to `final`. The planner gets the executor's closing message, checks the work, and either ends the task or hands off a plan for the corrections. The extension starts this review itself. It happens once per message of yours, so corrections are not reviewed again unless the executor hands back. There is none after an abort or a provider error, or when the planner ended the task itself.

Unless `review` is `final`, an executor that completes the plan reports and stops; finished work is not reviewed.

With `review` set to `never`, the default, the executor has no `request_plan_review` tool, and its prompt tells it to settle problems with the plan itself. In [a test with Luna as executor](https://github.com/josemanosalvas/pi-orchestrator-mode/issues/10), hand-backs cost about 60% more and solved no more tasks.

### Interruptions and failures

- **You abort a run.** Nothing else starts, and a pending hand-off or review is cancelled.
- **You write between a hand-off and the start of the executor's run.** The hand-off is cancelled and the planner gets your message.
- **A held message cannot be delivered**, because you aborted or turned the loop off. The extension warns you, quotes the message and puts the text back in the editor. Attached images are not restored.
- **The executor's model cannot be selected.** The hand-off is not sent, and the loop stays in the planning phase.
- **The planner's model cannot be selected.** Planning runs on whichever model is active, with a warning each time. `/plan-execute on` refuses to turn the loop on.

## The bash guard

With `bashGuard` set to `"allowlist"`, a `bash` command from the planner runs only if the guard accepts the whole command line.

> [!IMPORTANT]
> The guard is not a sandbox: it only keeps a cooperative model from changing the workspace by accident. See [Limitations](#limitations).

See [`guard.ts`](../extensions/plan-execute/guard.ts) and its [tests](../extensions/plan-execute/test/guard.test.ts).

### Shell syntax

Accepted: simple commands joined by `&&`, `||`, `;`, `|`, `|&` or newlines, with quotes, backslash escapes and `#` comments.

Refused:

- `$` or a backtick outside single quotes, so no variables or command substitution;
- an unquoted `(`, `)`, `{` or `}`, so no subshells, grouping or brace expansion;
- here-documents and here-strings;
- a leading `NAME=value` assignment, and background `&`;
- every redirection except `2>&1` and redirections to `/dev/null`;
- a program given as a path, such as `./script`, unless it is configured as an observe command.

### Basic programs

`pwd`, `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `cut`, `tr`, `stat`, `realpath`, `basename`, `dirname`, `uname`, `which`, `echo`, `true` and `false` run with any arguments. `cd` is refused; use `git -C <dir>`.

### git

The only global options accepted are `-C <dir>`, `--no-pager`, `-P` and `--no-optional-locks`. `git --version` is accepted too.

| Subcommands | Accepted forms |
|---|---|
| `status`, `log`, `show`, `diff`, `blame`, `grep`, `rev-parse`, `describe`, `shortlog`, `ls-files`, `ls-tree`, `cat-file`, `merge-base`, `name-rev`, `for-each-ref`, `show-ref`, `rev-list`, `count-objects`, `cherry`, `range-diff`, `version` | Any options except those below |
| `branch`, `tag` | Listing and filtering only |
| `remote` | `remote`, `remote -v`, `remote get-url` |
| `stash` | `stash list`, `stash show` |
| `worktree` | `worktree list` |
| `reflog` | `reflog`, `reflog show`, `reflog exists` |
| `config` | `config get`, `config list`, or one `--get…` option or `--list` |

Every other subcommand is refused, including those that contact a remote. Within an allowed subcommand, the guard refuses:

- options that write a file or run a program: `--output`, `--ext-diff`, `--textconv`, `--filters`, `--show-signature`, `--open-files-in-pager`, `--upload-pack`, `--receive-pack`, `--exec`, `--edit` and their abbreviations, except the real options `--text` and `--filter`; and `-O` in `git grep`;
- the `%G…` and `%(signature)` format placeholders, which run gpg;
- help in every form (`--help`, `-h`, `git help`);
- unquoted glob characters. Quote them: `git log -- '*.ts'`.

### Observe commands

Observe commands are the project's own checks. A command is one when its words start with an entry in `observeCommands`.

> [!WARNING]
> Observe commands run project code, which can write, delete or reach the network. The guard only keeps the planner from adding arguments that change what the configured command does.

The defaults are listed under [Configure](#configure). Put type checks and linters in package scripts; add builds and other commands as your own entries.

After the configured words, the planner may add plain arguments (no leading `-` or `@`, no `=`, no unquoted glob) and these flags:

| Flag | Programs |
|---|---|
| `--` | every program except `make` |
| `-v` | `node`, `pytest`, `go`, `cargo`, `ruff`, `mypy` |
| `-vv` | `pytest`, `cargo` |
| `--verbose` | `pytest`, `cargo`, `ruff`, `mypy` |
| `-q`, `--quiet` | `pytest`, `cargo`, `ruff` |
| `-k` | `pytest` |
| `-run` | `go` |
| `--test-name-pattern` | `node` |
| `--grep` | `mocha` |
| `--testNamePattern` | `jest`, `vitest` |

Every other flag is refused.

- `make` takes no extra words at all.
- The configured words are never checked, so to allow a flag, configure it: `"go test -count=1"`, or `"npm test -- --grep"` to let the planner filter tests through a package script.
- An entry must be one simple command. One with a pipe, a redirection, a variable, a leading assignment or an unquoted glob is reported when the configuration loads and ignored.
- A command that starts with an entry is judged by the observe rule alone. With `echo` configured, `echo -n hello` is refused.

## Telemetry

With `telemetryPath` set, the extension appends one JSON object per line. Every record has `type`, `ts` (milliseconds) and `sessionId`.

| `type` | Written when | Main fields |
|---|---|---|
| `assistant_message` | An assistant message ends | `phase`, `planKind`, `transitionId`, `provider`, `model`, `thinking`, `stopReason`, `usage`, `cost` |
| `transition` | A hand-off or review is dispatched | `transitionId`, `from`, `to`, `trigger`, target `provider` and `model` |
| `transition_failed` | A model switch fails | `transitionId`, `to`, `error` |
| `checkpoint_steer` | A scheduled review is requested | `executorToolCalls` |
| `plan_fingerprint` | A planning turn starts or ends | `at`, `hash`, `statusLines`, `changed` |
| `bash_blocked` | The guard refuses a command | `command` |
| `session_config` | The configuration loads | `enabled`, `bashGuard`, `review`, and for each prompt whether it is custom and a SHA-256 of its text |
| `workflow_done` | A run ends with nothing pending | `reason` (`completed`, `aborted` or `switch_failed`), `phase`, `transitionId` |

`plan_fingerprint` hashes `HEAD`, every ref, `git status --porcelain`, the diff against `HEAD` and untracked files. `changed: true` means something changed while the planner was planning. `changed: false` does not prove that nothing did: the hash misses ignored files, files outside the repository and changes reverted before the turn ended.

With the loop off, `assistant_message` and `workflow_done` are still written, so a single-model baseline can use the same format. With the loop on, the extension also appends a `plan-execute-done` custom entry to the Pi session.

## Headless runs

[`examples/headless-driver.mjs`](../extensions/plan-execute/examples/headless-driver.mjs) starts `pi --mode rpc --no-session`, sends one prompt, waits for `workflow_done` and prints the run's telemetry:

```sh
node extensions/plan-execute/examples/headless-driver.mjs --cwd /path/to/repo \
  --telemetry /tmp/run.jsonl "Add input validation to the signup form"
```

Arguments after `--` go to `pi`. Exit codes: 0 done, 1 Pi failed, 2 timeout, 64 usage error. `pi -p "..."` works too.

## Limitations

- **The bash guard decides from the command text alone.** It cannot catch:
  - git configuration that makes read commands run programs (`core.fsmonitor`, `core.pager`, diff and `textconv` drivers), and git hooks;
  - the environment Pi was started with (`PATH`, `BASH_ENV`, `GIT_EXTERNAL_DIFF`, `LD_PRELOAD`).
- **A pending hand-off lives only in memory.** If Pi exits between the planner's hand-off and the start of the executor's run, the hand-off is lost.
- **An abort just after you type during execution may not stop the review.** The extension is already stopping the run, and the review turn still starts.

