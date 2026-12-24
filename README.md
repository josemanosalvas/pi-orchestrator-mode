# pi-orchestrator-mode

A strong model plans and hands a written plan to a cheaper model, which does the work. Modelled on the Orchestrator mode of [Antigravity](https://antigravity.google).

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
2. The planner answers a question itself. Otherwise it reads what the open decisions need, then hands off a plan: the design, where the work belongs, how to prove it, and the details left to the executor.
3. The executor carries out the plan and settles by itself what the plan got wrong or left open.

- The executor sees the whole conversation.
- The planner has no `write` or `edit` tool. Its `bash` is not checked unless `bashGuard` is `allowlist`.
- The planner is told to make at most eight tool calls before the first hand-off.
- If you write while the executor works, the run stops and the planner takes over.
- With `review` set to `stuck`, the plan ends with a "Re-plan if:" list of signs that it is wrong, and the executor hands back to the planner when one appears, a step or the verification fails twice, the plan assumed something that is not so or left a choice open, or the work would go beyond the plan. The planner then hands off a corrected plan, reports that the work is done, or asks the user. `reviewEveryToolCalls` adds a hand-back every so many executor tool calls.
- With `review` set to `final`, the planner also checks finished work.
- Hand-backs are off by default: in [a test with Luna as executor](https://github.com/josemanosalvas/pi-orchestrator-mode/issues/10) they cost about 60% more and solved no more tasks.

## Benchmarks

[orchestrator-bench](https://github.com/josemanosalvas/orchestrator-bench) compares the pair with each model alone. With the earlier planner prompt and `bashGuard` set to `allowlist`, the pair solved about as many tasks as the strong model alone and usually cost more. In one [exploratory test](https://github.com/josemanosalvas/orchestrator-bench/blob/main/docs/reports/2026-12-19-astra-lean-planner/README.md), the current prompt cost less than the planner alone. Judges ranked its patches below the earlier prompt's and, with Opus planning, below those of Opus alone.

## Development

```sh
npm install && npm run check
```

## License

[MIT](LICENSE). Third-party notices are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
