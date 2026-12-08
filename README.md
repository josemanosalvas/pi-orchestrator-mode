# pi-orchestrator-mode

A two-model plan-and-execute workflow for coding agents, modelled on the Orchestrator mode of [Antigravity](https://antigravity.google). A strong model plans without touching the workspace and hands a written plan to a cheaper model, which does the work and hands back whenever it meets a decision the plan did not make.

- [`extensions/plan-execute/`](extensions/plan-execute/) is a [Pi](https://pi.dev) extension that runs the loop inside one conversation, switching the model, tools and prompt at each hand-off.
- [`skills/plan-execute/`](skills/plan-execute/) is an agent skill that follows the same protocol by prompt alone, with the executor as a delegated child. It is written for [T3 Code](https://github.com/pingdotgg/t3code).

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

## Benchmarks

The harness that compares this workflow with a strong model working alone, the tasks it uses and the results it has produced are kept in [orchestrator-bench](https://github.com/josemanosalvas/orchestrator-bench), not in this repository. This repository holds only the extension, the skill and their documentation. Earlier commits of this repository still contain the harness under `evals/`.

## Development

```sh
npm install && npm run check
```

## License

[MIT](LICENSE). Third-party notices are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
