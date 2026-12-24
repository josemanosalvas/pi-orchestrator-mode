/**
 * Lifecycle tests against a real Pi runtime with a scripted faux model.
 * Run with: npm test   (Node >= 22.19)
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { builtinPlannerPrompt, rolePrompts } from "../prompts.ts";
import { cleanup, createHarness, EXECUTOR, type Harness, LATE, lateProvider, PLANNER, reply, textOf, toolCall } from "./harness.ts";

let h: Harness | undefined;
const roots: string[] = [];

afterEach(async () => {
	try {
		// A failed assertion inside a scripted step never reaches the test body (Pi turns it into an
		// assistant error message); fail the test here instead.
		h?.verify();
	} finally {
		await h?.dispose();
		h = undefined;
		for (const r of roots.splice(0)) cleanup(r);
	}
});

async function harness(opts: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
	h = await createHarness(opts);
	roots.push(h.root);
	return h;
}

function assertPlanTools(tools: string[]): void {
	assert.ok(tools.includes("exit_plan_mode"), `plan tools should include exit_plan_mode: ${tools}`);
	assert.ok(!tools.includes("write") && !tools.includes("edit"), `plan tools must not include write/edit: ${tools}`);
	assert.ok(!tools.includes("request_plan_review"), `plan tools must not include request_plan_review: ${tools}`);
	assert.ok(tools.includes("read") && tools.includes("bash"), `plan tools keep read and bash: ${tools}`);
}

function assertPlannerPrompt(system: string): void {
	assert.match(system, /you are the planner/);
	assert.doesNotMatch(system, /you are the executor/);
}

function assertExecutorPrompt(system: string): void {
	assert.match(system, /you are the executor/);
	assert.doesNotMatch(system, /you are the planner/);
}

/** Pi 1.7.0's default active tools (`DEFAULT_TOOL_NAMES`): what a user has before the loop runs. */
const PI_DEFAULT_TOOLS = ["bash", "edit", "read", "write"];
/** The executor's tools when it can hand back. */
const PRE_PLAN_EXEC = [...PI_DEFAULT_TOOLS, "request_plan_review"].sort();
/** `review` is `never` unless a test asks for hand-backs. */
const STUCK = { PI_PLAN_EXECUTE_REVIEW: "stuck" };

function sorted(names: readonly string[]): string[] {
	return [...names].sort();
}

function assertSearchTools(tools: string[]): void {
	for (const name of ["grep", "find", "ls"]) assert.ok(tools.includes(name), `plan tools include ${name}: ${tools}`);
}

const STATE_ENTRY = "plan-execute-state";

function stateEntries(t: Harness): Array<{ phase: string; removedTools: string[]; enabled: boolean }> {
	return t.runtime.session.sessionManager
		.getEntries()
		.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY)
		.map((e) => (e as { data: { phase: string; removedTools: string[]; enabled: boolean } }).data);
}

function assertExecTools(tools: string[], handBack: boolean): void {
	assert.ok(tools.includes("write") && tools.includes("edit"), `exec tools include write/edit: ${tools}`);
	assert.equal(tools.includes("request_plan_review"), handBack, `request_plan_review in exec tools: ${tools}`);
	assert.ok(!tools.includes("exit_plan_mode"), `exec tools must not include exit_plan_mode: ${tools}`);
}

describe("plan → execute", () => {
	it("hands off to exactly one executor run on the executor model, which cannot hand back by default", async () => {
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
				assertExecTools(call.tools, false);
				assert.deepEqual(sorted(call.tools), PI_DEFAULT_TOOLS);
				assert.match(call.system, /you are the executor/);
				assert.doesNotMatch(call.system, /you are the planner/);
				assert.doesNotMatch(call.system, /request_plan_review/);
				assert.equal(call.last?.role, "user");
				assert.match(textOf(call.last), /^\[plan handoff\]/);
				assert.doesNotMatch(textOf(call.last), /request_plan_review/);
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
		const t = await harness({ env: STUCK });
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Edit src/a.js.\n\nRe-plan if: src/a.js is missing." })),
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				assertExecTools(call.tools, true);
				assert.match(call.system, /request_plan_review/);
				assert.match(textOf(call.last), /request_plan_review/);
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
				assertExecTools(call.tools, true);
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

describe("review modes", () => {
	const plan = (text: string) => () => reply(toolCall("exit_plan_mode", { plan: text }));
	const transitions = (t: Harness) =>
		t
			.telemetry()
			.filter((r) => r.type === "transition")
			.map((r) => [r.to, r.trigger]);
	const planDescription = (t: Harness) => {
		const tool = t.runtime.session.getAllTools().find((x) => x.name === "exit_plan_mode");
		return JSON.stringify(tool?.parameters);
	};

	it("final: the planner gets the finished work once, and its corrections are not reviewed again", async () => {
		const t = await harness({ env: { PI_PLAN_EXECUTE_REVIEW: "final" } });
		t.script([
			plan("Create a.txt."),
			(call) => {
				assertExecTools(call.tools, true);
				return reply(toolCall("write", { path: "a.txt", content: "one\n" }));
			},
			() => reply("Created a.txt."),
			(call) => {
				assert.equal(call.model, PLANNER.model);
				assertPlanTools(call.tools);
				assertPlannerPrompt(call.system);
				const text = textOf(call.last);
				assert.match(text, /^\[plan review\]\nFinal review:/);
				assert.match(text, /<executor_report>\nCreated a\.txt\.\n<\/executor_report>/);
				assert.equal(readFileSync(join(t.work, "a.txt"), "utf8"), "one\n");
				return reply(toolCall("exit_plan_mode", { plan: "Put two in a.txt instead." }));
			},
			() => reply(toolCall("write", { path: "a.txt", content: "two\n" })),
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				return reply("Corrected a.txt.");
			},
		]);
		await t.promptUntilDone("Add a.txt");
		assert.equal(t.pendingSteps(), 0);
		assert.equal(readFileSync(join(t.work, "a.txt"), "utf8"), "two\n");
		assert.deepEqual(transitions(t), [
			["execute", "plan"],
			["review", "final"],
			["execute", "plan"],
		]);
		assert.deepEqual(
			t.doneEntries().map((d) => d.reason),
			["completed"],
		);
		assert.equal(t.telemetry().find((r) => r.type === "session_config")?.review, "final");
	});

	it("final: comes after a hand-back too, and again for the next user message", async () => {
		const t = await harness({ env: { PI_PLAN_EXECUTE_REVIEW: "final" } });
		t.script([
			plan("Do X."),
			() => reply(toolCall("request_plan_review", { report: "Stuck." })),
			plan("Do Y."),
			() => reply("Did Y."),
			() => reply("Right and complete."),
		]);
		await t.promptUntilDone("Go");
		assert.equal(t.pendingSteps(), 0);
		assert.deepEqual(transitions(t), [
			["execute", "plan"],
			["review", "executor"],
			["execute", "plan"],
			["review", "final"],
		]);
		assert.equal(t.doneEntries().length, 1);
		t.script([plan("Do Z."), () => reply("Did Z."), () => reply("Fine.")]);
		await t.promptUntilDone("More");
		assert.deepEqual(transitions(t).slice(4), [
			["execute", "plan"],
			["review", "final"],
		]);
	});

	it("final: no review when the planner answers by itself", async () => {
		const t = await harness({ env: { PI_PLAN_EXECUTE_REVIEW: "final" } });
		t.script([() => reply("It is 4.")]);
		await t.promptUntilDone("2 + 2?");
		assert.deepEqual(transitions(t), []);
	});

	it("final: no review when the executor's run ended on a provider error", async () => {
		const t = await harness({ env: { PI_PLAN_EXECUTE_REVIEW: "final" } });
		t.script([plan("Do X."), () => ({ ...reply("Half"), stopReason: "error", errorMessage: "provider down" })]);
		await t.promptUntilDone("Go");
		assert.equal(t.calls.length, 2);
		assert.deepEqual(transitions(t), [["execute", "plan"]]);
	});

	it("never: the executor has no hand-back tool, a call to it fails, and finished work is not reviewed", async () => {
		const t = await harness({ env: { PI_PLAN_EXECUTE_REVIEW: "never" } });
		t.script([
			(call) => {
				assertPlanTools(call.tools);
				assert.doesNotMatch(call.system, /request_plan_review|Re-plan if/);
				return reply(toolCall("exit_plan_mode", { plan: "Do X." }));
			},
			(call) => {
				assert.deepEqual(sorted(call.tools), PI_DEFAULT_TOOLS);
				assertExecutorPrompt(call.system);
				assert.doesNotMatch(call.system, /request_plan_review/);
				assert.doesNotMatch(textOf(call.last), /request_plan_review/);
				return reply(toolCall("request_plan_review", { report: "Stuck." }));
			},
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				assert.equal((call.last as { isError?: boolean }).isError, true);
				return reply("Did X my way.");
			},
		]);
		await t.promptUntilDone("Go");
		assert.equal(t.pendingSteps(), 0);
		assert.deepEqual(transitions(t), [["execute", "plan"]]);
		assert.doesNotMatch(planDescription(t), /Re-plan if/);
		assert.equal(t.telemetry().find((r) => r.type === "session_config")?.review, "never");
	});

	it("a changed setting changes the exit_plan_mode description on reload, both ways", async () => {
		const t = await harness();
		assert.doesNotMatch(planDescription(t), /Re-plan if/);
		process.env.PI_PLAN_EXECUTE_REVIEW = "stuck";
		await t.runtime.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		assert.match(planDescription(t), /Re-plan if/);
		assertPlanTools(t.runtime.session.getActiveToolNames());
		delete process.env.PI_PLAN_EXECUTE_REVIEW;
		await t.runtime.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		assert.doesNotMatch(planDescription(t), /Re-plan if/);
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
		const t = await harness({ env: STUCK });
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
				assertExecTools(call.tools, false);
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

describe("user input during execution", () => {
	it("lets the running tool finish, stops, and starts a review turn with the user's message", async () => {
		const t = await harness();
		let steered: Promise<string> | undefined;
		const unsubscribe = t.runtime.session.subscribe((event) => {
			// tool_execution_update fires once the bash tool is running and has printed output.
			if (event.type === "tool_execution_update" && event.toolName === "bash" && !steered) {
				steered = t.runtime.session.steer("Stop, use port 8080 instead.");
			}
		});
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Run the slow step.\n\nRe-plan if: never." })),
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				return reply(toolCall("bash", { command: "echo started; sleep 0.5; echo finished > slow.txt" }));
			},
			(call) => {
				assert.equal(call.model, PLANNER.model, "the next call is the planner's review, not the executor");
				assertPlanTools(call.tools);
				const text = textOf(call.last);
				assert.match(text, /^\[plan review\]/);
				assert.match(text, /user wrote while the executor was working/);
				assert.match(text, /use port 8080/);
				return reply("Understood; switching to port 8080 needs a new plan. Which service?");
			},
		]);
		await t.promptUntilDone("Run the slow step");
		unsubscribe();
		assert.equal(await steered, "handled");
		assert.equal(readFileSync(join(t.work, "slow.txt"), "utf8").trim(), "finished", "running tool finished");
		assert.deepEqual(
			t.calls.map((c) => c.model),
			[PLANNER.model, EXECUTOR.model, PLANNER.model],
		);
		assert.equal(t.doneEntries().length, 1);
		const review = t.telemetry().find((r) => r.type === "transition" && r.to === "review");
		assert.equal(review?.trigger, "user");
	});

	it("blocks tool calls that had not started when the user wrote", async () => {
		const t = await harness();
		let steered: Promise<string> | undefined;
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Write two files.\n\nRe-plan if: never." })),
			() => {
				steered = t.runtime.session.steer("Wait, don't write those.");
				return reply(toolCall("write", { path: "late.txt", content: "x" }));
			},
			(call) => {
				assert.equal(call.model, PLANNER.model);
				assert.match(textOf(call.last), /don't write those/);
				return reply("OK, nothing written.");
			},
		]);
		await t.promptUntilDone("Write files");
		assert.equal(await steered, "handled");
		assert.equal(existsSync(join(t.work, "late.txt")), false);
	});
});

describe("user abort", () => {
	it("cancels a hand-off accepted in the aborted run", async () => {
		const t = await harness();
		let accepted = false;
		const unsubscribe = t.runtime.session.subscribe((event) => {
			// The tool has run, so the hand-off is pending when the user aborts.
			if (event.type === "tool_execution_end" && event.toolName === "exit_plan_mode") {
				accepted = !event.isError;
				void t.runtime.session.abort();
			}
		});
		t.script([() => reply(toolCall("exit_plan_mode", { plan: "Do Z.\n\nRe-plan if: never." }))]);
		await t.promptUntilDone("Do Z");
		unsubscribe();
		assert.ok(accepted, "exit_plan_mode executed and accepted the plan");
		assert.ok(
			t.notifications.some((n) => /pending hand-off was cancelled/.test(n.message)),
			JSON.stringify(t.notifications),
		);
		assert.equal(t.runs(), 1, "no executor run after the user aborted");
		assert.deepEqual(
			t.doneEntries().map((d) => [d.reason, d.phase]),
			[["aborted", "plan"]],
		);
		assert.equal(t.runtime.session.model?.id, PLANNER.model);
		const tools = t.runtime.session.getActiveToolNames();
		assert.ok(tools.includes("exit_plan_mode") && !tools.includes("write"), `still plan tools: ${tools}`);
	});

	it("starts no review turn when the user steers mid-execution and then aborts", async () => {
		const t = await harness();
		let steered: Promise<string> | undefined;
		const unsubscribe = t.runtime.session.subscribe((event) => {
			if (event.type === "tool_execution_update" && event.toolName === "bash" && !steered) {
				steered = t.runtime.session.steer("Stop, use port 8080 instead.").then((result) => {
					// Esc before the running tool (and so the turn) has finished.
					void t.runtime.session.abort();
					return result;
				});
			}
		});
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Run the slow step.\n\nRe-plan if: never." })),
			() => reply(toolCall("bash", { command: "echo started; sleep 2; echo finished > slow.txt" })),
		]);
		await t.promptUntilDone("Run the slow step");
		unsubscribe();
		assert.equal(await steered, "handled");
		assert.deepEqual(
			t.calls.map((c) => c.model),
			[PLANNER.model, EXECUTOR.model],
			"no planner review after the user abort",
		);
		assert.equal(t.runs(), 2);
		assert.deepEqual(
			t.doneEntries().map((d) => d.reason),
			["aborted"],
		);
		assert.equal(t.telemetry().filter((r) => r.type === "transition" && r.to === "review").length, 0);
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(t.runs(), 2, "nothing started after the settle");
		// The held message is not lost: it is quoted in the notice and back in the editor.
		const notice = t.notifications.find((n) => /not delivered/.test(n.message));
		assert.ok(notice, JSON.stringify(t.notifications));
		assert.equal(notice.type, "warning");
		assert.match(notice.message, /"Stop, use port 8080 instead\."/);
		assert.deepEqual(t.editorTexts, ["Stop, use port 8080 instead."]);
	});
});

describe("held image-only message", () => {
	it("describes an image-only held message without empty quotes", async () => {
		const t = await harness();
		let steered: Promise<string> | undefined;
		const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
		const unsubscribe = t.runtime.session.subscribe((event) => {
			if (event.type === "tool_execution_update" && event.toolName === "bash" && !steered) {
				steered = t.runtime.session.steer("", [image]).then((result) => {
					void t.runtime.session.abort();
					return result;
				});
			}
		});
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Run the slow step.\n\nRe-plan if: never." })),
			() => reply(toolCall("bash", { command: "echo started; sleep 2; echo finished > slow.txt" })),
		]);
		await t.promptUntilDone("Run the slow step");
		unsubscribe();
		assert.equal(await steered, "handled");
		const notice = t.notifications.find((n) => /not delivered/.test(n.message));
		assert.ok(notice, JSON.stringify(t.notifications));
		assert.doesNotMatch(notice.message, /""/);
		assert.match(notice.message, /1 image/);
		assert.deepEqual(t.editorTexts, [], "nothing to put back in the editor");
	});
});

describe("several held messages, some image-only", () => {
	const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };

	async function holdThenAbort(t: Harness, messages: Array<{ text: string; images?: (typeof image)[] }>): Promise<void> {
		let steered: Promise<string[]> | undefined;
		const unsubscribe = t.runtime.session.subscribe((event) => {
			if (event.type === "tool_execution_update" && event.toolName === "bash" && !steered) {
				steered = (async () => {
					const results: string[] = [];
					for (const m of messages) results.push(await t.runtime.session.steer(m.text, m.images));
					void t.runtime.session.abort();
					return results;
				})();
			}
		});
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Run the slow step.\n\nRe-plan if: never." })),
			() => reply(toolCall("bash", { command: "echo started; sleep 2; echo finished > slow.txt" })),
		]);
		await t.promptUntilDone("Run the slow step");
		unsubscribe();
		assert.deepEqual(
			await steered,
			messages.map(() => "handled"),
		);
	}

	it("two image-only messages: no empty text in the notice or the editor", async () => {
		const t = await harness();
		await holdThenAbort(t, [
			{ text: "", images: [image] },
			{ text: "", images: [image] },
		]);
		const notice = t.notifications.find((n) => /not delivered/.test(n.message));
		assert.ok(notice, JSON.stringify(t.notifications));
		assert.doesNotMatch(notice.message, /""|"\s+"/);
		assert.match(notice.message, /2 images, no text/);
		assert.deepEqual(t.editorTexts, [], "nothing to put back in the editor");
	});

	it("an image-only message followed by a text message: no leading blank lines", async () => {
		const t = await harness();
		await holdThenAbort(t, [{ text: "", images: [image] }, { text: "Use port 8080." }]);
		const notice = t.notifications.find((n) => /not delivered/.test(n.message));
		assert.ok(notice, JSON.stringify(t.notifications));
		assert.match(notice.message, /: "Use port 8080\."/);
		assert.match(notice.message, /with 1 image, not restored/);
		assert.deepEqual(t.editorTexts, ["Use port 8080."]);
	});
});

describe("user input between a hand-off and the executor run", () => {
	const USER_TEXT = "Wait, use port 8080.";
	const reviewStep = (call: Parameters<Parameters<Harness["script"]>[0][number]>[0]) => {
		assert.equal(call.model, PLANNER.model, "the planner answers; the executor never ran");
		assertPlanTools(call.tools);
		assertPlannerPrompt(call.system);
		const text = textOf(call.last);
		assert.match(text, /^\[plan review\]/);
		assert.match(text, /hand-off was cancelled/);
		assert.match(text, /use port 8080/);
		const mentions = call.messages.filter((m) => textOf(m).includes("use port 8080")).length;
		assert.equal(mentions, 1, "the user's message reaches the planner once, in the review message");
		return reply("Understood; which service should use port 8080?");
	};

	it("cancels the hand-off on input that arrives as the executor run starts", async () => {
		const t = await harness();
		let sent = false;
		t.setHooks({
			// Runs before plan-execute's own before_agent_start handler for the hand-off run.
			beforeAgentStart: async (event) => {
				if (sent || event.messageType !== "custom" || event.message.customType !== "plan-execute") return;
				sent = true;
				await t.runtime.session.prompt(USER_TEXT);
			},
		});
		t.script([() => reply(toolCall("exit_plan_mode", { plan: "Start the server on 3000.\n\nRe-plan if: never." })), reviewStep]);
		await t.promptUntilDone("Start the server");
		assert.ok(sent);
		assert.equal(t.pendingSteps(), 0);
		assert.deepEqual(
			t.calls.map((c) => c.model),
			[PLANNER.model, PLANNER.model],
		);
		assert.deepEqual(
			t.doneEntries().map((d) => [d.reason, d.phase]),
			[["completed", "plan"]],
		);
		assert.equal(t.runtime.session.model?.id, PLANNER.model);
		const tools = t.runtime.session.getActiveToolNames();
		assert.ok(tools.includes("exit_plan_mode") && !tools.includes("write"), `plan tools: ${tools}`);
	});

	it("cancels the hand-off on input queued during the executor model switch", async () => {
		const t = await harness();
		let sent = false;
		t.setHooks({
			modelSelect: async (event) => {
				if (sent || event.model.id !== EXECUTOR.model) return;
				sent = true;
				await t.runtime.session.prompt(USER_TEXT);
			},
		});
		t.script([() => reply(toolCall("exit_plan_mode", { plan: "Start the server on 3000.\n\nRe-plan if: never." })), reviewStep]);
		await t.promptUntilDone("Start the server");
		assert.ok(sent);
		assert.equal(t.pendingSteps(), 0);
		assert.deepEqual(
			t.calls.map((c) => c.model),
			[PLANNER.model, PLANNER.model],
		);
		assert.deepEqual(
			t.doneEntries().map((d) => [d.reason, d.phase]),
			[["completed", "plan"]],
		);
		const tools = t.runtime.session.getActiveToolNames();
		assert.ok(tools.includes("exit_plan_mode") && !tools.includes("write"), `plan tools: ${tools}`);
	});
});

describe("scheduled review", () => {
	it("steers the executor to hand back after N tool calls", async () => {
		const t = await harness({ env: { ...STUCK, PI_PLAN_EXECUTE_REVIEW_EVERY: "2" } });
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Echo three times.\n\nRe-plan if: never." })),
			() => reply(toolCall("bash", { command: "echo one" })),
			(call) => {
				assert.doesNotMatch(textOf(call.last), /\[checkpoint\]/);
				return reply(toolCall("bash", { command: "echo two" }));
			},
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				const texts = call.messages.map(textOf).join("\n");
				assert.match(texts, /\[checkpoint\]/, "checkpoint steer delivered before the next request");
				return reply(toolCall("request_plan_review", { report: "Done: two echoes. Observed: ok. Left: one. Decision: none." }));
			},
			(call) => {
				assert.equal(call.model, PLANNER.model);
				assert.match(textOf(call.last), /Scheduled review/);
				return reply("Two of three done; that is enough. Complete.");
			},
		]);
		await t.promptUntilDone("Echo");
		assert.equal(t.pendingSteps(), 0);
		const tel = t.telemetry();
		assert.ok(tel.some((r) => r.type === "checkpoint_steer" && r.executorToolCalls === 2));
		const review = tel.find((r) => r.type === "transition" && r.to === "review");
		assert.equal(review?.trigger, "scheduled");
	});
});

describe("scheduled review gate", () => {
	it("refuses the executor's other tools after a checkpoint until it hands back", async () => {
		const t = await harness({ env: { ...STUCK, PI_PLAN_EXECUTE_REVIEW_EVERY: "1" } });
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Echo twice.\n\nRe-plan if: never." })),
			() => reply(toolCall("bash", { command: "echo one > one.txt" })),
			(call) => {
				assert.match(call.messages.map(textOf).join("\n"), /\[checkpoint\]/);
				return reply(toolCall("bash", { command: "echo two > two.txt" }));
			},
			(call) => {
				const result = call.messages.filter((m) => m.role === "toolResult").pop();
				assert.match(textOf(result), /scheduled review is due.*request_plan_review/);
				return reply(toolCall("request_plan_review", { report: "Done: one. Observed: ok. Left: two. Decision: none." }));
			},
			(call) => {
				assert.equal(call.model, PLANNER.model);
				return reply("Enough. Complete.");
			},
		]);
		await t.promptUntilDone("Echo");
		assert.equal(existsSync(join(t.work, "one.txt")), true);
		assert.equal(existsSync(join(t.work, "two.txt")), false, "the refused call did not run");
	});
});

describe("scheduled review counting", () => {
	it("counts only executed tool calls, not blocked or failed ones", async () => {
		const t = await harness({ env: { ...STUCK, PI_PLAN_EXECUTE_REVIEW_EVERY: "2" } });
		const noCheckpoint = (call: { messages: unknown[] }) => assert.doesNotMatch(call.messages.map(textOf).join("\n"), /\[checkpoint\]/, "no checkpoint yet");
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Echo twice.\n\nRe-plan if: never." })),
			// Fails: the file does not exist.
			() => reply(toolCall("read", { path: "missing.txt" })),
			(call) => {
				noCheckpoint(call);
				// Blocked: a hand-off batched with another call runs neither.
				return reply([
					toolCall("bash", { command: "echo blocked" }),
					toolCall("request_plan_review", { report: "Done: x. Observed: x. Left: x. Decision: none." }),
				]);
			},
			(call) => {
				noCheckpoint(call);
				return reply(toolCall("bash", { command: "echo one" }));
			},
			(call) => {
				noCheckpoint(call);
				return reply(toolCall("bash", { command: "echo two" }));
			},
			(call) => {
				assert.match(call.messages.map(textOf).join("\n"), /\[checkpoint\]/, "checkpoint after two executed calls");
				return reply(toolCall("request_plan_review", { report: "Done: two echoes. Observed: ok. Left: none. Decision: none." }));
			},
			(call) => {
				assert.equal(call.model, PLANNER.model);
				return reply("Complete.");
			},
		]);
		await t.promptUntilDone("Echo");
		assert.equal(t.pendingSteps(), 0);
		const steers = t.telemetry().filter((r) => r.type === "checkpoint_steer");
		assert.deepEqual(
			steers.map((r) => r.executorToolCalls),
			[2],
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

describe("resume and fork", () => {
	it("restores the phase, tools and model on resume, and plans again on the next user message", async () => {
		const first = await harness({ persist: true, env: STUCK });
		first.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Write r.txt.\n\nRe-plan if: never." })),
			() => reply(toolCall("write", { path: "r.txt", content: "r" })),
			() => reply("Done."),
		]);
		await first.promptUntilDone("Write r");
		// Leave the session on the planner model while its last phase is execute, so resuming
		// has to reconcile the model with the restored phase.
		const planner = first.runtime.session.modelRuntime.getModel(PLANNER.provider, PLANNER.model);
		assert.ok(planner);
		await first.runtime.session.setModel(planner);
		const sessionFile = first.runtime.session.sessionFile;
		assert.ok(sessionFile);
		const firstExecTools = first.runtime.session.getActiveToolNames();
		assert.deepEqual(sorted(firstExecTools), PRE_PLAN_EXEC, "execute tools before resuming");
		const root = first.root;
		roots.splice(roots.indexOf(root), 1);
		// Step errors of the first harness would otherwise be lost with it.
		first.verify();
		await first.dispose();
		h = undefined;

		const second = await harness({ root, openSession: sessionFile, persist: true, env: STUCK });
		assert.equal(second.runtime.session.model?.id, EXECUTOR.model, "model reconciled with the restored execute phase");
		const tools = second.runtime.session.getActiveToolNames();
		assertExecTools(tools, true);
		assert.deepEqual(sorted(tools), PRE_PLAN_EXEC, "resumed execute tools equal the pre-plan list");
		assert.equal(second.statuses[second.statuses.length - 1], "execute · faux/executor-model");
		second.script([
			(call) => {
				assert.equal(call.model, PLANNER.model);
				assertPlanTools(call.tools);
				assertSearchTools(call.tools);
				assertPlannerPrompt(call.system);
				return reply("r.txt exists and contains r.");
			},
		]);
		await second.promptUntilDone("Check r.txt");
		assert.equal(second.doneEntries().length, 2);
	});

	it("persists only state entries whose phase and tool list agree", async () => {
		const t = await harness({ persist: true, env: STUCK });
		t.script([
			() => reply(toolCall("exit_plan_mode", { plan: "Write p.txt.\n\nRe-plan if: never." })),
			() => reply(toolCall("request_plan_review", { report: "Done: none. Observed: x. Left: all. Decision: which?" })),
			() => reply("Stop here."),
		]);
		await t.promptUntilDone("Write p");
		const entries = stateEntries(t);
		assert.ok(entries.length >= 3, `entries: ${JSON.stringify(entries)}`);
		for (const e of entries) {
			if (e.phase === "plan") {
				assert.ok(e.removedTools.includes("write") && e.removedTools.includes("edit"), `plan entry lists removed writers: ${JSON.stringify(e)}`);
			} else {
				assert.deepEqual(e.removedTools, [], `execute entry removes nothing: ${JSON.stringify(e)}`);
			}
		}
	});

	it("restores the planning phase when forking from a point before the hand-off", async () => {
		const t = await harness({ persist: true });
		t.script([() => reply(toolCall("exit_plan_mode", { plan: "Write f.txt.\n\nRe-plan if: never." })), () => reply("Done.")]);
		await t.promptUntilDone("Write f");
		assert.equal(t.runtime.session.model?.id, EXECUTOR.model);
		const userEntry = t.runtime.session.sessionManager
			.getBranch()
			.find((e) => e.type === "message" && (e as { message: { role: string } }).message.role === "user");
		assert.ok(userEntry);
		const result = await t.runtime.fork(userEntry.id, { position: "at" });
		assert.equal(result.cancelled, false);
		await t.rebind();
		const tools = t.runtime.session.getActiveToolNames();
		assert.ok(tools.includes("exit_plan_mode") && !tools.includes("write"), `plan tools after fork: ${tools}`);
		assertSearchTools(tools);
		assert.equal(t.runtime.session.model?.id, PLANNER.model, "model reconciled with the restored plan phase");
		assert.equal(t.statuses[t.statuses.length - 1], "plan · faux/planner-model");
	});
});

describe("tree navigation", () => {
	it("rebuilds state from the branch on session_tree", async () => {
		const t = await harness({ env: STUCK });
		t.script([() => reply(toolCall("exit_plan_mode", { plan: "Write t.txt.\n\nRe-plan if: never." })), () => reply("Done.")]);
		await t.promptUntilDone("Write t");
		let tools = t.runtime.session.getActiveToolNames();
		assert.ok(tools.includes("request_plan_review"), `execute tools before navigating: ${tools}`);
		assert.deepEqual(sorted(tools), PRE_PLAN_EXEC);
		const executeLeaf = t.runtime.session.sessionManager.getLeafId();
		assert.ok(executeLeaf);
		const planner = t.runtime.session.sessionManager
			.getBranch()
			.find((e) => e.type === "message" && (e as { message: { role: string } }).message.role === "assistant");
		assert.ok(planner);
		const result = await t.runtime.session.navigateTree(planner.id, { summarize: false });
		assert.equal(result.cancelled, false);
		tools = t.runtime.session.getActiveToolNames();
		assertPlanTools(tools);
		assertSearchTools(tools);
		assert.equal(t.runtime.session.model?.id, PLANNER.model, "model reconciled with the restored plan phase");
		assert.equal(t.statuses[t.statuses.length - 1], "plan · faux/planner-model");
		await t.runtime.session.prompt("/plan-execute status");
		assert.match(t.notifications[t.notifications.length - 1]?.message ?? "", /on, phase plan \(user\)/);
		// Back to the executor's leaf: its tools are the pre-plan list again.
		const leaf = executeLeaf;
		const back = await t.runtime.session.navigateTree(leaf, { summarize: false });
		assert.equal(back.cancelled, false);
		assert.deepEqual(sorted(t.runtime.session.getActiveToolNames()), PRE_PLAN_EXEC, "execute tools after navigating back");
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

describe("plan-phase search tools", () => {
	it("offers Pi's grep, find and ls while planning and gives the executor exactly the pre-plan tools", async () => {
		const t = await harness({ env: STUCK });
		t.script([
			(call) => {
				assertPlanTools(call.tools);
				assertSearchTools(call.tools);
				return reply(toolCall("exit_plan_mode", { plan: "Say done.\n\nRe-plan if: never." }));
			},
			(call) => {
				assert.deepEqual(sorted(call.tools), PRE_PLAN_EXEC, "execute tools equal the pre-plan list");
				return reply(toolCall("request_plan_review", { report: "Done: none. Observed: x. Left: all. Decision: which?" }));
			},
			(call) => {
				assertSearchTools(call.tools);
				return reply(toolCall("exit_plan_mode", { plan: "Say done again.\n\nRe-plan if: never." }));
			},
			(call) => {
				assert.deepEqual(sorted(call.tools), PRE_PLAN_EXEC, "execute tools after a review turn");
				return reply("Done.");
			},
		]);
		await t.promptUntilDone("Do it");
		assert.equal(t.pendingSteps(), 0);
		const entries = t.runtime.session.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY)
			.map((e) => (e as { data: { phase: string; addedTools?: string[] } }).data);
		for (const e of entries) {
			if (e.phase === "plan") assert.deepEqual(sorted(e.addedTools ?? []), ["find", "grep", "ls"], JSON.stringify(e));
			else assert.deepEqual(e.addedTools ?? [], [], JSON.stringify(e));
		}
	});

	it("keeps a search tool the user already had on, during execution too", async () => {
		const t = await harness({ settings: { defaultTools: ["read", "bash", "edit", "write", "ls"] } });
		t.script([
			(call) => {
				assertSearchTools(call.tools);
				return reply(toolCall("exit_plan_mode", { plan: "Say done.\n\nRe-plan if: never." }));
			},
			(call) => {
				assert.deepEqual(sorted(call.tools), [...PI_DEFAULT_TOOLS, "ls"].sort());
				return reply("Done.");
			},
		]);
		await t.promptUntilDone("Do it");
		await t.runtime.session.prompt("/plan-execute off");
		assert.deepEqual(sorted(t.runtime.session.getActiveToolNames()), [...PI_DEFAULT_TOOLS, "ls"].sort());
	});

	it("adds only the search tools Pi has registered", async () => {
		const t = await harness({ excludeTools: ["find"] });
		t.script([
			(call) => {
				assert.ok(call.tools.includes("grep") && call.tools.includes("ls"), `${call.tools}`);
				assert.ok(!call.tools.includes("find"), `find is not registered: ${call.tools}`);
				return reply("Answer.");
			},
		]);
		await t.promptUntilDone("Look");
	});

	it("adds nothing when planSearchTools is false", async () => {
		const t = await harness({ env: { PI_PLAN_EXECUTE_PLAN_SEARCH_TOOLS: "0" } });
		t.script([
			(call) => {
				assertPlanTools(call.tools);
				for (const name of ["grep", "find", "ls"]) assert.ok(!call.tools.includes(name), `${call.tools}`);
				return reply("Answer.");
			},
		]);
		await t.promptUntilDone("Look");
	});
});

describe("resume with changed tool settings", () => {
	/** A finished planning turn (no hand-off) in a persisted session; returns its root and file. */
	async function plannedSession(): Promise<{ root: string; sessionFile: string }> {
		const first = await harness({ persist: true });
		first.script([
			(call) => {
				assertSearchTools(call.tools);
				return reply("Here is what I found.");
			},
		]);
		await first.promptUntilDone("Look around");
		const sessionFile = first.runtime.session.sessionFile;
		assert.ok(sessionFile);
		const root = first.root;
		roots.splice(roots.indexOf(root), 1);
		first.verify();
		await first.dispose();
		h = undefined;
		return { root, sessionFile };
	}

	const roles = { planner: { ...PLANNER, thinking: "high" }, executor: { ...EXECUTOR, thinking: "low" } };

	async function planThenExecute(t: Harness, checkPlan: (tools: string[]) => void): Promise<void> {
		t.script([
			(call) => {
				assertPlanTools(call.tools);
				checkPlan(call.tools);
				return reply(toolCall("exit_plan_mode", { plan: "Say done.\n\nRe-plan if: never." }));
			},
			(call) => {
				assert.deepEqual(sorted(call.tools), PI_DEFAULT_TOOLS, "executor tools equal the pre-plan list");
				return reply("Done.");
			},
		]);
		await t.promptUntilDone("Go on");
		assert.equal(t.pendingSteps(), 0);
		await t.runtime.session.prompt("/plan-execute off");
		assert.deepEqual(sorted(t.runtime.session.getActiveToolNames()), PI_DEFAULT_TOOLS, "off restores the pre-plan list");
	}

	it("unchanged settings: the planner gets the search tools again and the executor the pre-plan tools", async () => {
		const { root, sessionFile } = await plannedSession();
		const t = await harness({ root, openSession: sessionFile, persist: true });
		assertSearchTools(t.runtime.session.getActiveToolNames());
		await planThenExecute(t, assertSearchTools);
	});

	it("planSearchTools turned off before resuming: the planner no longer gets grep, find or ls", async () => {
		const { root, sessionFile } = await plannedSession();
		const t = await harness({ root, openSession: sessionFile, persist: true, env: { PI_PLAN_EXECUTE_PLAN_SEARCH_TOOLS: "0" } });
		const resumed = t.runtime.session.getActiveToolNames();
		for (const name of ["grep", "find", "ls"]) assert.ok(!resumed.includes(name), `resumed plan tools: ${resumed}`);
		await planThenExecute(t, (tools) => {
			for (const name of ["grep", "find", "ls"]) assert.ok(!tools.includes(name), `plan tools: ${tools}`);
		});
	});

	it("a search tool disabled before resuming is not given to the executor, which never had it", async () => {
		const { root, sessionFile } = await plannedSession();
		const t = await harness({ root, openSession: sessionFile, persist: true, config: { ...roles, planDisabledTools: ["grep"] } });
		await planThenExecute(t, (tools) => {
			assert.ok(!tools.includes("grep"), `plan tools: ${tools}`);
			assert.ok(tools.includes("find") && tools.includes("ls"), `plan tools: ${tools}`);
		});
		const entries = stateEntries(t) as Array<{ phase: string; removedTools: string[]; addedTools?: string[] }>;
		const last = entries.filter((e) => e.phase === "plan").at(-1);
		assert.ok(last && !last.removedTools.includes("grep"), `grep was never the user's tool: ${JSON.stringify(last)}`);
	});
});

describe("planner prompt follows the bash guard", () => {
	for (const mode of ["allowlist", "off"] as const) {
		it(`bashGuard ${mode}: the planner receives that mode's section`, async () => {
			const t = await harness({ env: { PI_PLAN_EXECUTE_BASH_GUARD: mode } });
			t.script([
				(call) => {
					assert.ok(call.system.includes(builtinPlannerPrompt(mode)), "the section is the built-in text for this mode");
					const other = mode === "off" ? /Your `bash` is narrowed/ : /nothing checks the command/;
					assert.doesNotMatch(call.system, other);
					return reply("Nothing to change.");
				},
			]);
			await t.promptUntilDone("Anything to do?");
			assert.equal(t.pendingSteps(), 0);
			const config = t.telemetry().find((r) => r.type === "session_config");
			assert.equal(config?.bashGuard, mode);
			assert.deepEqual(config?.plannerPrompt, { custom: false, hash: rolePrompts({ bashGuard: mode }).planner.hash });
		});
	}
});

describe("prompt files", () => {
	const sha = (text: string) => createHash("sha256").update(text).digest("hex");
	const PLANNER_TEXT = "# Custom planner\n\nYou plan. Hand off with exit_plan_mode.";
	const EXECUTOR_TEXT = "# Custom executor\n\nYou carry out the plan.";

	it("the sections the models receive are the files' text; telemetry has flags and hashes only", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-plan-execute-test-"));
		const plannerFile = join(root, "my-planner.md");
		const executorFile = join(root, "my-executor.md");
		writeFileSync(plannerFile, `${PLANNER_TEXT}\n`);
		writeFileSync(executorFile, EXECUTOR_TEXT);
		const t = await harness({
			root,
			env: { PI_PLAN_EXECUTE_PLANNER_PROMPT: plannerFile, PI_PLAN_EXECUTE_EXECUTOR_PROMPT: executorFile, PI_PLAN_EXECUTE_BASH_GUARD: "off" },
		});
		t.script([
			(call) => {
				assert.equal(call.model, PLANNER.model);
				assert.ok(call.system.includes(PLANNER_TEXT));
				assertPlanTools(call.tools);
				assert.doesNotMatch(call.system, /you are the planner|you are the executor/);
				return reply(toolCall("exit_plan_mode", { plan: "1. Create hello.txt containing hi.\n\nRe-plan if: the file exists." }));
			},
			(call) => {
				assert.equal(call.model, EXECUTOR.model);
				assert.ok(call.system.includes(EXECUTOR_TEXT));
				assert.ok(!call.system.includes(PLANNER_TEXT));
				assertExecTools(call.tools, false);
				return reply(toolCall("write", { path: "hello.txt", content: "hi\n" }));
			},
			() => reply("Created hello.txt."),
		]);
		await t.promptUntilDone("Please add hello.txt");
		assert.equal(t.pendingSteps(), 0);
		assert.deepEqual(
			t.notifications.filter((n) => n.type === "warning"),
			[],
		);
		const config = t.telemetry().find((r) => r.type === "session_config");
		assert.deepEqual(config?.plannerPrompt, { custom: true, hash: sha(PLANNER_TEXT) });
		assert.deepEqual(config?.executorPrompt, { custom: true, hash: sha(EXECUTOR_TEXT) });
		const raw = readFileSync(t.telemetryPath, "utf8");
		for (const leak of [plannerFile, executorFile, "my-planner", "Custom planner", "Custom executor"])
			assert.ok(!raw.includes(leak), `telemetry holds ${leak}`);
	});

	it("a missing prompt file is reported at load and the built-in prompt is used", async () => {
		const t = await harness({ env: { PI_PLAN_EXECUTE_PLANNER_PROMPT: join(tmpdir(), "pi-plan-execute-no-such-prompt.md") } });
		t.script([
			(call) => {
				assertPlannerPrompt(call.system);
				assert.ok(call.system.includes(builtinPlannerPrompt("off")));
				return reply("Nothing to change.");
			},
		]);
		await t.promptUntilDone("Anything to do?");
		assert.equal(t.pendingSteps(), 0);
		assert.ok(
			t.notifications.some((n) => n.type === "warning" && /plannerPromptPath.*file not found.*using the built-in prompt/.test(n.message)),
			JSON.stringify(t.notifications),
		);
		const config = t.telemetry().find((r) => r.type === "session_config");
		assert.equal((config?.plannerPrompt as { custom: boolean }).custom, false);
	});
});
