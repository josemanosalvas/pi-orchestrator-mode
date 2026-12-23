# pi-orchestrator-mode

A strong model plans and hands a written plan to a cheaper model, which does the work and hands back when it meets a decision the plan did not make. Modelled on the Orchestrator mode of [Antigravity](https://antigravity.google).

- [`extensions/plan-execute/`](extensions/plan-execute/): a [Pi](https://pi.dev) extension that runs the loop in one conversation, switching model, tools and prompt at each hand-off.
- [`skills/plan-execute/`](skills/plan-execute/): an agent skill that follows the same protocol by prompt alone, with the executor as a delegated child. Written for [T3 Code](https://github.com/pingdotgg/t3code).

## Pi extension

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

## Skill

1. Copy `skills/plan-execute/` into your agent's skills directory (`~/.claude/skills/` for Claude Code).
2. Optionally, name the executor in your global instructions (`~/.claude/CLAUDE.md`). The line gives the T3 Code provider (`claudeAgent` for Claude), the model and its options. Without it, the skill picks the next model tier down and says which.

   ```markdown
   ## plan-execute preferences
   - Executor when the planner is a Claude model: claudeAgent / <cheaper-model-id>, effort medium.
   ```

3. Say "plan-execute" in a thread on the strong model. The mode holds until you turn it off.

Outside T3 Code, the skill uses the host's own sub-agent tool, which must be able to choose the model.

## How it works

1. Every user message goes to the planner, which can read, search and run tests.
2. The planner answers a question itself. Otherwise it reads what the open decisions need, then hands off a plan: the design, where the work belongs, how to prove it, the details left to the executor, and a "Re-plan if:" list of signs that the plan is wrong.
3. The executor carries out the plan. It hands back when a step or the verification fails twice, the plan assumed something that is not so or left a choice open, the work would go beyond the plan, or a "Re-plan if:" sign appears.
4. After a hand-back, the planner hands off a corrected plan, reports that the work is done, or asks the user.

| | Pi extension | Skill |
|---|---|---|
| The executor sees | The whole conversation | Only the planner's brief ([template](skills/plan-execute/brief-template.md)) |
| Reading before the first hand-off | Told to make at most eight tool calls | As much as the open decisions need |
| Read-only planning | Enforced: no `write` or `edit`; `bash` behind an allowlist if `bashGuard` is `allowlist` | By instruction only |
| The user writes mid-run | The run stops and the planner reviews | The planner answers and can cancel the child |
| The planner checks finished work | Only if `review` is `final` | Always |
| Scheduled review after N tool calls | Optional | No |

## Benchmarks

[orchestrator-bench](https://github.com/josemanosalvas/orchestrator-bench) runs the pair against each model alone. So far the pair resolves about as many tasks as the strong model alone and usually costs more per run. Against the cheaper model alone it resolves more in some comparisons and fewer in none.

## Development

```sh
npm install && npm run check
```

## License

[MIT](LICENSE). Third-party notices are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
