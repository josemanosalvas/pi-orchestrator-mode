/**
 * Lifecycle tests against a real Pi runtime with a scripted faux model: the hand-off, the planning phase and /plan-execute.
 * Run with: npm test   (Node >= 22.19)
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EXECUTOR, LATE, lateProvider, PLANNER, reply, textOf, toolCall } from "./harness.ts";
import {
	assertExecTools,
	assertExecutorPrompt,
	assertPlannerPrompt,
	assertPlanTools,
	harness,
	PI_DEFAULT_TOOLS,
	sorted,
	stateEntries,
} from "./lifecycle-helpers.ts";

describe("plan → execute", () => {
	it("hands off to exactly one executor run on the executor model", async () => {
		const t = await harness();
		t.script([
			(call) => {
				assert.equal(call.model, PLANNER.model);
				assertPlanTools(call.tools);
				assert.match(call.system, /you are the planner/);
				return reply(toolCall("exit_plan_mode", { plan: "Create hello.txt containing hi.\n\nRe-plan if: the file exists." }));
			},
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				assertExecTools(call.tools);
				assert.match(call.system, /you are the executor/);
				assert.doesNotMatch(call.system, /you are the planner/);
				assert.equal(call.last?.role, "user");
				assert.match(textOf(call.last), /^\[plan handoff\]/);
				assert.match(textOf(call.last), /Create hello\.txt/);
				return reply(toolCall("write", { path: "hello.txt", content: "hi\n" }));
			},
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				return reply("Created hello.txt. Verified: file contains hi.");
			},
		]);
		await t.promptUntilDone("Please add hello.txt");
		assert.equal(t.pendingSteps(), 0);
		assert.equal(t.calls.length, 3);
		assert.equal(t.runs(), 2, "one planner run and exactly one executor run");
		assert.equal(readFileSync(join(t.work, "hello.txt"), "utf8"), "hi\n");
		assert.deepEqual(
			t.doneEntries().map((d) => d.reason),
			["completed"],
		);
		assert.equal(t.runtime.session.model?.id, EXECUTOR.model);

		const tel = t.telemetry();
		const types = tel.map((r) => r.type);
		assert.equal(types[types.length - 1], "workflow_done");
		const msgs = tel.filter((r) => r.type === "assistant_message");
		assert.deepEqual(
			msgs.map((r) => [r.phase, r.model, r.thinking, r.enabled]),
			[
				["plan", PLANNER.model, "high", true],
				["execute", EXECUTOR.model, "low", true],
				["execute", EXECUTOR.model, "low", true],
			],
		);
		const transition = tel.find((r) => r.type === "transition");
		assert.equal(transition?.to, "execute");
		assert.equal(transition?.model, EXECUTOR.model);
		const fps = tel.filter((r) => r.type === "plan_fingerprint");
		assert.deepEqual(
			fps.map((r) => r.at),
			["start", "end"],
		);
		assert.equal(fps[1]?.changed, false);
	});
});

describe("execute → review → execute", () => {
	it("hands back with request_plan_review and resumes with a corrected plan", async () => {
		const t = await harness();
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Edit src/a.js.\n\nRe-plan if: src/a.js is missing." })),
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				return reply(
					toolCall("request_plan_review", {
						report: "Done: nothing. Observed: src/a.js does not exist. Left: all. Decision: which file?",
					}),
				);
			},
			(call) => {
				assert.equal(call.model, PLANNER.model);
				assertPlanTools(call.tools);
				assert.match(call.system, /you are the planner/);
				assert.equal(call.last?.role, "user");
				assert.match(textOf(call.last), /^\[plan review\]/);
				assert.match(textOf(call.last), /src\/a\.js does not exist/);
				return reply(toolCall("exit_plan_mode", { plan: "Create notes.txt instead.\n\nRe-plan if: notes.txt exists." }));
			},
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				assertExecTools(call.tools);
				assert.match(textOf(call.last), /Create notes\.txt instead/);
				return reply("Created nothing; reporting done for the test.");
			},
		]);
		await t.promptUntilDone("Change a.js");
		assert.equal(t.pendingSteps(), 0);
		assert.deepEqual(
			t.calls.map((c) => c.model),
			[PLANNER.model, EXECUTOR.model, PLANNER.model, EXECUTOR.model],
		);
		assert.equal(t.runs(), 4);
		assert.equal(t.doneEntries().length, 1, "workflow-done only once, at the very end");
		const transitions = t.telemetry().filter((r) => r.type === "transition");
		assert.deepEqual(
			transitions.map((r) => [r.to, r.trigger, r.transitionId]),
			[
				["execute", "plan", 1],
				["review", "executor", 2],
				["execute", "plan", 3],
			],
		);
		const msgs = t.telemetry().filter((r) => r.type === "assistant_message");
		assert.deepEqual(
			msgs.map((r) => [r.phase, r.planKind ?? null]),
			[
				["plan", "user"],
				["execute", null],
				["plan", "review"],
				["execute", null],
			],
		);
	});
});

describe("mixed tool batch", () => {
	it("rejects a hand-off that shares its message with other tool calls", async () => {
		const t = await harness();
		t.script([
			() => reply([toolCall("bash", { command: "ls" }), toolCall("exit_plan_mode", { plan: "Do X.\n\nRe-plan if: never." })]),
			(call) => {
				assert.equal(call.model, PLANNER.model, "still planning after the rejected batch");
				const results = call.messages.filter((m) => m.role === "toolResult");
				assert.equal(results.length, 2);
				for (const r of results) {
					assert.equal((r as { isError?: boolean }).isError, true);
					assert.match(textOf(r), /only tool call/);
				}
				return reply(toolCall("exit_plan_mode", { plan: "Do X.\n\nRe-plan if: never." }));
			},
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				return reply("Done.");
			},
		]);
		await t.promptUntilDone("Do X");
		assert.equal(t.pendingSteps(), 0);
		assert.equal(t.runs(), 2);
		assert.deepEqual(
			t.calls.map((c) => c.model),
			[PLANNER.model, PLANNER.model, EXECUTOR.model],
		);
	});

	it("rejects request_plan_review batched with an edit and runs neither", async () => {
		const t = await harness();
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Write x.txt.\n\nRe-plan if: never." })),
			() =>
				reply([
					toolCall("write", { path: "x.txt", content: "x" }),
					toolCall("request_plan_review", { report: "Done: x. Observed: ok. Left: none. Decision: none." }),
				]),
			(call) => {
				assert.equal(call.model, EXECUTOR.model, "still executing");
				return reply("Stopping here.");
			},
		]);
		await t.promptUntilDone("Write x");
		assert.equal(existsSync(join(t.work, "x.txt")), false, "write in the rejected batch did not run");
		assert.equal(t.runs(), 2);
	});
});

describe("model switch failure", () => {
	it("stays in the planning phase with a visible error when the executor has no credentials", async () => {
		const t = await harness({
			config: {
				planner: { ...PLANNER },
				executor: { provider: "nokey", model: "locked-model" },
			},
			env: { PI_PLAN_EXECUTE_TELEMETRY: "" },
		});
		t.script([() => reply(toolCall("exit_plan_mode", { plan: "Do Y.\n\nRe-plan if: never." }))]);
		await t.promptUntilDone("Do Y");
		assert.equal(t.calls.length, 1);
		assert.equal(t.runs(), 1, "no executor run");
		assert.equal(t.runtime.session.model?.id, PLANNER.model);
		assert.deepEqual(
			t.doneEntries().map((d) => [d.reason, d.phase]),
			[["switch_failed", "plan"]],
		);
		assert.ok(
			t.notifications.some((n) => n.type === "error" && /no credentials for nokey/.test(n.message)),
			JSON.stringify(t.notifications),
		);
		const tools = t.runtime.session.getActiveToolNames();
		assert.ok(tools.includes("exit_plan_mode") && !tools.includes("write"), `still plan tools: ${tools}`);
	});

	it("plans again on the planner after a failed hand-off", async () => {
		const t = await harness({
			config: {
				planner: { ...PLANNER },
				executor: { provider: "nokey", model: "locked-model" },
			},
		});
		t.script([
			(call) => {
				assert.equal(call.model, PLANNER.model);
				assertPlanTools(call.tools);
				assertPlannerPrompt(call.system);
				return reply(toolCall("exit_plan_mode", { plan: "Do Y.\n\nRe-plan if: never." }));
			},
			(call) => {
				assert.equal(call.model, PLANNER.model);
				assertPlanTools(call.tools);
				assertPlannerPrompt(call.system);
				return reply("Still planning.");
			},
		]);
		await t.promptUntilDone("Do Y");
		await t.promptUntilDone("And now?");
		assert.equal(t.pendingSteps(), 0);
		assert.equal(t.runs(), 2, "no executor run");
	});

	it("gives a user message the plan role on the active model, with a warning each time, when the planner cannot be selected", async () => {
		const t = await harness({
			config: {
				planner: { provider: "nokey", model: "locked-model" },
				executor: { ...EXECUTOR },
			},
		});
		t.script([
			(call) => {
				assert.equal(call.model, EXECUTOR.model, "the planner cannot be selected, so the active model plans");
				assertPlanTools(call.tools);
				assertPlannerPrompt(call.system);
				return reply(toolCall("exit_plan_mode", { plan: "Write e.txt.\n\nRe-plan if: never." }));
			},
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				assertExecTools(call.tools);
				assertExecutorPrompt(call.system);
				return reply("Done.");
			},
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				assertPlanTools(call.tools);
				assertPlannerPrompt(call.system);
				return reply("Answer.");
			},
		]);
		await t.promptUntilDone("Write e");
		await t.promptUntilDone("Question?");
		assert.equal(t.pendingSteps(), 0);
		const warnings = t.notifications.filter((n) => n.type === "warning" && /planner model nokey\/locked-model cannot be selected.*planning on/.test(n.message));
		assert.equal(warnings.length, 2, `one warning per user message: ${JSON.stringify(t.notifications)}`);
		assert.match(warnings[0]?.message ?? "", /planning on faux\/executor-model/);
	});

	it("retries a switch Pi refuses while it refreshes credentials for a provider registered moments ago", async () => {
		let authAtRegistration: boolean | undefined;
		const t = await harness({
			config: { planner: { ...LATE }, executor: { ...EXECUTOR } },
			hooks: {
				// Runs just before plan-execute's session_start, which selects the planner model.
				sessionStart: (pi, ctx) => {
					pi.registerProvider(lateProvider());
					const model = ctx.modelRegistry.find(LATE.provider, LATE.model);
					assert.ok(model, "registered");
					authAtRegistration = ctx.modelRegistry.hasConfiguredAuth(model);
				},
			},
		});
		assert.equal(authAtRegistration, false, "Pi's credential snapshot does not list the provider yet");
		assert.equal(t.runtime.session.model?.id, LATE.model, "the planner was selected after the refresh");
		assert.deepEqual(
			t.notifications.filter((n) => n.type !== "info"),
			[],
		);
	});

	it("/plan-execute on refuses to enable when the planner cannot be selected", async () => {
		const t = await harness({
			config: {
				enabled: false,
				planner: { provider: "nokey", model: "locked-model" },
				executor: { ...EXECUTOR },
			},
		});
		await t.runtime.session.prompt("/plan-execute on");
		assert.ok(
			t.notifications.some((n) => n.type === "error" && /cannot turn on.*nokey\/locked-model/.test(n.message)),
			JSON.stringify(t.notifications),
		);
		const tools = t.runtime.session.getActiveToolNames();
		assert.ok(!tools.includes("exit_plan_mode") && tools.includes("write"), `tools unchanged: ${tools}`);
		await t.runtime.session.prompt("/plan-execute status");
		assert.match(t.notifications[t.notifications.length - 1]?.message ?? "", /off, phase plan/);
		t.script([
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				assert.doesNotMatch(call.system, /you are the planner|you are the executor/);
				assert.ok(call.tools.includes("write") && !call.tools.includes("exit_plan_mode"));
				return reply("Plain answer.");
			},
		]);
		await t.runtime.session.prompt("Hello");
		assert.equal(t.pendingSteps(), 0);
		assert.ok(
			stateEntries(t).every((e) => !e.enabled),
			"no enabled state was persisted",
		);
	});
});

describe("planning without a hand-off", () => {
	it("answers a question directly and blocks writes through bash (guard allowlist)", async () => {
		const t = await harness({ env: { PI_PLAN_EXECUTE_BASH_GUARD: "allowlist" } });
		t.script([
			() => reply(toolCall("bash", { command: "touch planned.txt" })),
			(call) => {
				const result = call.messages.filter((m) => m.role === "toolResult").pop();
				assert.match(textOf(result), /read-only/);
				assert.match(textOf(result), /Use the read, grep, find and ls tools/, "the hint names the tools the planner has");
				return reply(toolCall("bash", { command: "git status --short" }));
			},
			() => reply("The repository has one file, README.md."),
		]);
		await t.promptUntilDone("What is in this repo?");
		assert.equal(t.runs(), 1);
		assert.equal(existsSync(join(t.work, "planned.txt")), false);
		const tel = t.telemetry();
		assert.ok(tel.some((r) => r.type === "bash_blocked" && r.command === "touch planned.txt"));
		const end = tel.find((r) => r.type === "plan_fingerprint" && r.at === "end");
		assert.equal(end?.changed, false);
		assert.deepEqual(
			t.doneEntries().map((d) => [d.reason, d.phase]),
			[["completed", "plan"]],
		);
	});

	it("records a changed fingerprint when planning modifies the workspace (guard off, the default)", async () => {
		const t = await harness();
		t.script([() => reply(toolCall("bash", { command: "echo x > sneaky.txt" })), () => reply("Done.")]);
		await t.promptUntilDone("Look around");
		const end = t.telemetry().find((r) => r.type === "plan_fingerprint" && r.at === "end");
		assert.equal(end?.changed, true);
	});
});

describe("/plan-execute command", () => {
	it("turns the loop off and on", async () => {
		const t = await harness();
		assert.equal(t.runtime.session.model?.id, PLANNER.model, "on at session start: the planner is selected");
		await t.runtime.session.prompt("/plan-execute off");
		let tools = t.runtime.session.getActiveToolNames();
		assert.ok(!tools.includes("exit_plan_mode") && tools.includes("write"), `off restores tools: ${tools}`);
		assert.deepEqual(sorted(tools), PI_DEFAULT_TOOLS, "off restores exactly Pi's default tools");
		assert.equal(t.runtime.session.model?.id, PLANNER.model, "turning off keeps the active model");
		// While off the extension never switches models: the model the user picks is the one called.
		const executor = t.runtime.session.modelRuntime.getModel(EXECUTOR.provider, EXECUTOR.model);
		assert.ok(executor);
		await t.runtime.session.setModel(executor);
		t.script([
			(call) => {
				assert.equal(call.model, EXECUTOR.model, "no model switch while off");
				assert.doesNotMatch(call.system, /you are the planner|you are the executor/);
				assert.ok(call.tools.includes("write") && !call.tools.includes("exit_plan_mode"), `plain tools: ${call.tools}`);
				return reply("Plain answer.");
			},
		]);
		await t.runtime.session.prompt("Hello");
		assert.equal(t.pendingSteps(), 0);
		assert.equal(t.runtime.session.model?.id, EXECUTOR.model);
		await t.runtime.session.prompt("/plan-execute on");
		tools = t.runtime.session.getActiveToolNames();
		assert.ok(tools.includes("exit_plan_mode") && !tools.includes("write"), `on applies plan tools: ${tools}`);
		assert.equal(t.runtime.session.model?.id, PLANNER.model);
		await t.runtime.session.prompt("/plan-execute status");
		assert.ok(t.notifications.some((n) => /on, phase plan/.test(n.message)));
	});
});
