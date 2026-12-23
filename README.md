# pi-orchestrator-mode

A strong model plans and hands a written plan to a cheaper model, which does the work and hands back when it meets a decision the plan did not make. Modelled on the Orchestrator mode of [Antigravity](https://antigravity.google).

[`extensions/plan-execute/`](extensions/plan-execute/) is a [Pi](https://pi.dev) extension that runs the loop in one conversation, switching model, tools and prompt at each hand-off.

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

## How it works

1. Every user message goes to the planner, which can read, search and run tests.
2. The planner answers a question itself. Otherwise it reads what the open decisions need, then hands off a plan: the design, where the work belongs, how to prove it, the details left to the executor, and a "Re-plan if:" list of signs that the plan is wrong.
3. The executor carries out the plan. It hands back when a step or the verification fails twice, the plan assumed something that is not so or left a choice open, the work would go beyond the plan, or a "Re-plan if:" sign appears.
4. After a hand-back, the planner hands off a corrected plan, reports that the work is done, or asks the user.

- The executor sees the whole conversation.
- The planner has no `write` or `edit` tool. Its `bash` is not checked unless `bashGuard` is `allowlist`.
- The planner is told to make at most eight tool calls before the first hand-off.
- If you write while the executor works, the run stops and the planner takes over.
- The planner checks finished work only if `review` is `final`. `reviewEveryToolCalls` adds a review every so many executor tool calls.

## Benchmarks

[orchestrator-bench](https://github.com/josemanosalvas/orchestrator-bench) tests the extension in Pi with no other extensions or skills loaded. With the earlier planner prompt and `bashGuard` set to `allowlist`, the pair solved about as many tasks as the strong model alone and usually cost more. In one [exploratory test](https://github.com/josemanosalvas/orchestrator-bench/blob/main/docs/reports/2026-12-19-astra-lean-planner/README.md), the current prompt cost less than the planner alone. Judges ranked its patches below the earlier prompt's and, with Opus planning, below those of Opus alone.

## Removed skill

The `plan-execute` skill was removed because in early runs in Claude Code it cost more than Opus alone. Its last version is at [9b34204](https://github.com/josemanosalvas/pi-orchestrator-mode/tree/9b342041524670d26cb3615ff3e68d3ad05209d6/skills/plan-execute).

## Development

```sh
npm install && npm run check
```

## License

[MIT](LICENSE). Third-party notices are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
