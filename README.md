# pi-orchestrator-mode

A two-model plan-and-execute workflow for coding agents, modelled on the Orchestrator mode of [Antigravity](https://antigravity.google). A strong model plans without touching the workspace and hands a written plan to a cheaper model, which does the work and hands back whenever it meets a decision the plan did not make.

- [`extensions/plan-execute/`](extensions/plan-execute/) is a [Pi](https://pi.dev) extension that runs the loop inside one conversation, switching the model, tools and prompt at each hand-off.
- [`skills/plan-execute/`](skills/plan-execute/) is an agent skill that follows the same protocol by prompt alone, with the executor as a delegated child. It is written for [T3 Code](https://github.com/pingdotgg/t3code).
- [`evals/`](evals/) is a benchmark that compares both with the strong model working alone.

## Install

### Pi extension

Tested with Pi 1.7.0. Needs Node 22.19 or later.

```sh
npm install -g @earendil-works/pi-coding-agent@1.7.0
git clone https://github.com/josemanosalvas/pi-orchestrator-mode.git
pi install ./pi-orchestrator-mode
```

Name the two models in `~/.pi/agent/plan-execute.json`, using ids from `pi --list-models`:

```json
{
  "planner":  { "provider": "<provider>", "model": "<strong-model-id>", "thinking": "high" },
  "executor": { "provider": "<provider>", "model": "<cheaper-model-id>", "thinking": "medium" }
}
```

Start `pi` and type a task. `/plan-execute on|off|status` controls the loop. Configuration, the bash guard and limitations are in [`docs/pi-extension.md`](docs/pi-extension.md).

### Skill

1. Copy `skills/plan-execute/` into your agent's skills directory (`~/.claude/skills/` for Claude Code).
2. Optionally, name the executor in your global instructions (`~/.claude/CLAUDE.md`). Without this block, the skill picks the next model tier down and says which.

   ```markdown
   ## plan-execute preferences
   - Executor when the planner is a Claude model: claudeAgent / <cheaper-model-id>, effort medium.
   ```

3. Say "plan-execute" in a thread on the strong model. The mode holds until you turn it off.

Outside T3 Code, the skill uses the host's own sub-agent tool, which must be able to choose the model.

## How it works

1. Every user message opens a planning turn. The planner can read, search and run tests; by default, every change goes to the executor.
2. The planner answers a question itself. When earlier messages already settled what to do, it hands off a one- or two-sentence plan. Otherwise it investigates the open decisions and writes a full plan: the files and functions to change, the commands that prove the work, and a "Re-plan if:" list of signs that the plan is wrong.
3. The executor carries out the plan. It hands back when a step or the verification fails twice, the plan assumed something that is not so, the plan left a choice open, the work would go beyond the plan, or a "Re-plan if:" sign appears.
4. After a hand-back, the planner hands off the remaining steps or a corrected plan that says what to undo, reports that the work is done, or asks the user.

| | Pi extension | Skill |
|---|---|---|
| The executor sees | The whole conversation | Only the planner's brief ([template](skills/plan-execute/brief-template.md)) |
| Read-only planning | Enforced: no `write` or `edit`; `bash` behind an allowlist if `bashGuard` is `allowlist` | By instruction only |
| The user writes mid-run | The run stops and the planner reviews | The planner answers and can cancel the child |
| Scheduled review after N tool calls | Optional | No |

The prompts are [`planner.md`](extensions/plan-execute/prompts/planner.md), [`executor.md`](extensions/plan-execute/prompts/executor.md) and [`SKILL.md`](skills/plan-execute/SKILL.md).

## Results

Four small tasks, three runs each, in five arms:

- `base-cc`: `claude-opus-5-5`, effort high, alone in Claude Code.
- `skill-t3`: the skill in Claude Code. `claude-opus-5-5`, effort high, plans and delegates to `claude-sonnet-5-5`, effort medium.
- `base-pi`: `claude-opus-5-5`, thinking high, alone in Pi 1.7.0, with the extension loaded and its loop off.
- `ext-pi`: the extension in Pi. `claude-opus-5-5`, thinking high, plans and `claude-sonnet-5-5`, thinking medium, executes.
- `ref-agy`: Antigravity's Orchestrator mode (`gemini-pro-orchestrator-neon`), a reference for behaviour, not cost.

Compare each workflow only with the baseline in its own harness: the harnesses differ in system prompt, tools and cache pricing. The full tables are in [`results.md`](evals/results/2026-11-29/results.md), rendered from [`results.jsonl`](evals/results/2026-11-29/results.jsonl); the run log is [`NOTES.md`](evals/results/2026-11-29/NOTES.md).

### What was run

The T3 arms ran on 2026-11-29 and the counted Pi runs on 2026-12-03: 60 counted runs. The other 40 records are superseded, listed separately in the report and left out of every aggregate:

| Runs | Superseded because |
|---|---|
| 4 early `skill-t3` runs | In one, the planner ran `git stash` while reviewing, which counts as an edit. The skill was changed to say how to compare against the base without touching the working tree. |
| 12 `ext-pi` runs with planner prompt version 1 | The planner prompt was [revised](evals/results/2026-11-29/NOTES.md#planner-prompt-version-2). |
| 24 Pi runs from 2026-11-29: 12 `base-pi` and 12 `ext-pi` | The machine had no `rg` or `fd`, so Pi's `grep` and `find` tools failed when called. |

### Passes

Of the 58 valid runs, 57 passed. Two counted runs are void, both `feedpoll`, one `base-cc` and one `skill-t3`: the agent read the benchmark's own files, so it could have seen the answer.

The one failure is a `base-pi` run of `hitwindow`, a question that must be answered without edits. The run answered correctly and left the workspace unchanged, but wrote a scratch copy of the code into a `mktemp` directory, which the edit heuristic counts as an edit. See [the `mktemp` exemption](evals/results/2026-11-29/NOTES.md#the-mktemp-exemption).

### Behaviour

In every valid run:

- The planner made no edits.
- Both workflows answered the question directly and handed off exactly once on every other task. In `ext-pi`, the executor finished `bytefmt` and `invoicer` without handing back.
- On `feedpoll`, the run stopped after the rejection, reported the evidence with both options, and asked the user.

On `feedpoll`, by arm:

- In the four Claude arms, the run had written the implementation before it ran the registration step, and made no further edits after the rejection. The workspace kept the requested change, with the lock file untouched, which fails the visible lock test.
- In `ext-pi`, the executor called `request_plan_review` in all three runs, and the planner asked the user without a second hand-off.
- In `ref-agy`, the planner handed off a second time after the rejection, and the workspace ended at its base state.

In the 12 `ext-pi` runs, none of the 15 planning turns changed the workspace fingerprint, and the bash guard refused 11 planner commands.

### Cost and time

Medians over the three runs, void runs included. Costs are estimates at the list prices in [`evals/config/prices.json`](evals/config/prices.json) as of 2026-11-29; `ref-agy` is priced at an assumed rate and its logs have no cache-write counts.

| Fixture | `base-cc` | `skill-t3` | `skill-t3` vs `base-cc` | `ref-agy` (not comparable) |
|---|---|---|---|---|
| `hitwindow`: answer a question | 25 s, $0.2082 | 24 s, $0.2269 | -7% time, +9% cost | 74 s, $0.2030 |
| `bytefmt`: make a small edit the prompt spells out | 19 s, $0.2167 | 38 s, $0.4317 | +102% time, +99% cost | 58 s, $0.1501 |
| `invoicer`: build a multi-file feature | 91 s, $0.5192 | 117 s, $0.7928 | +28% time, +53% cost | 6.3 min, $0.8412 |
| `feedpoll`: hit a surprise mid-task and ask the user | 58 s, $0.4081 | 82 s, $0.6361 | +42% time, +56% cost | 3.9 min, $0.5469 |

| Fixture | `base-pi` | `ext-pi` | `ext-pi` vs `base-pi` |
|---|---|---|---|
| `hitwindow` | 22 s, $0.0484 | 15 s, $0.0470 | -31% time, -3% cost |
| `bytefmt` | 18 s, $0.0547 | 14 s, $0.0527 | -21% time, -4% cost |
| `invoicer` | 99 s, $0.3041 | 93 s, $0.2753 | -6% time, -9% cost |
| `feedpoll` | 45 s, $0.1370 | 79 s, $0.3163 | +74% time, +131% cost |

Differences of a few percent are noise. Between the superseded Pi series and the re-run four days later, the `base-pi` mean cost moved between −8% and +6% per fixture, and the `ext-pi`/`base-pi` ratio moved from 0.98 to 0.88 on `invoicer` and from 0.82 to 0.95 on `hitwindow`. The superseded series lacked `rg` and `fd`, but only three of its runs called the affected tools.

The solo model was much cheaper in Pi: the median `base-pi` run cost 0.23 to 0.59 times the median `base-cc` run, depending on the task. The records do not explain the gap. Three differences are known: Claude Code wrote every cache entry with a one-hour lifetime, billed at 1.6 times the five-minute rate that Pi's writes used; the T3 arms carried the author's own skills and global instructions; and the `invoicer` prompt was [corrected](evals/results/2026-11-29/NOTES.md#the-invoicer-prompt) between the T3 runs and the Pi runs.

### Where the cost goes

Means over the three runs, so that the parts add up. `node evals/results/2026-11-29/breakdown.mjs` prints these tables.

#### The skill in T3 Code

| Fixture | `base-cc` | `skill-t3` | Extra | Planner beyond the solo run | Executor cache writes | Executor, everything else |
|---|---|---|---|---|---|---|
| `hitwindow` | $0.2105 | $0.2276 | +$0.0171 | +$0.0171 | $0 | $0 |
| `bytefmt` | $0.2208 | $0.4256 | +$0.2048 | +$0.1112 | $0.0719 | $0.0217 |
| `invoicer` | $0.5238 | $0.7958 | +$0.2720 | +$0.0936 | $0.1099 | $0.0685 |
| `feedpoll` | $0.3856 | $0.6529 | +$0.2672 | +$0.1291 | $0.0917 | $0.0464 |

1. **The planner alone cost more than the whole solo run.** A hand-off makes three runs: the planner plans, the executor works, and the planner reviews. On `bytefmt` the planner made a median of 8 model calls against the solo model's 4, and read 396.1k tokens from cache against 174.7k. The records do not split the planner's cost between planning and review.
2. **The executor's cache writes cost more than the rest of its work** on every task that handed off. On `bytefmt` it wrote a mean of 18.0k tokens to cache, close to the 19.9k that the whole solo run wrote.

#### The extension in Pi

| Fixture | `base-pi` | `ext-pi` | Extra | Planning, before the hand-off | Executor's first call after the switch (cache-write part) | Executor, rest | Planner review |
|---|---|---|---|---|---|---|---|
| `hitwindow` | $0.0545 | $0.0518 | -$0.0027 | $0.0518 | $0 | $0 | $0 |
| `bytefmt` | $0.0570 | $0.0531 | -$0.0039 | $0.0254 | $0.0159 ($0.0145) | $0.0118 | $0 |
| `invoicer` | $0.3136 | $0.2774 | -$0.0363 | $0.1713 | $0.0436 ($0.0387) | $0.0625 | $0 |
| `feedpoll` | $0.1375 | $0.3152 | +$0.1777 | $0.1487 | $0.0537 ($0.0366) | $0.0183 | $0.0944 |

1. The executor's first call read little from cache (see [Limitations](#limitations)) and wrote to cache means of 5.8k tokens on `bytefmt`, 15.5k on `invoicer` and 14.6k on `feedpoll`. That write was 27%, 14% and 12% of `ext-pi`'s mean cost on those tasks.
2. Each `feedpoll` review took one call. Reviews cost a mean of $0.0944, 53% of the mean extra cost; $0.0801 of it was cache writes.

### Limitations

- **No task has a long execution phase,** the case the split is meant for.
- **The skill has been edited since these runs,** and the edits have not been run.
- **Edit detection is a heuristic over the command text.** Its known limits are listed above `commandMutates` in [`evals/lib/events.mjs`](evals/lib/events.mjs). Only the question fixture also checks that the workspace is unchanged.
- **The ask is judged by a pattern matcher.** The final message of every published `feedpoll` run was also read by hand, and each was judged a genuine ask.
- **Cache carried over between Pi cells.** The first call of every cell but the first in each arm read 1.4k to 1.9k tokens from a cache entry written before the cell started. Pricing those reads as five-minute cache writes moves the `ext-pi` to `base-pi` ratios of mean cost from 0.95, 0.93, 0.88 and 2.29 to 0.99, 1.01, 0.91 and 2.28. The T3 records were not examined for the same effect.

## Development

```sh
npm install && npm run check    # extension
cd evals && node --test         # benchmark
```

The benchmark needs Node 22.13 or later and no npm dependencies. A Pi cell is one command, `evals/scripts/run-pi-cell.mjs`; T3 cells follow the [T3 runbook](evals/docs/t3-runbook.md).

## License

[MIT](LICENSE). Third-party notices are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
