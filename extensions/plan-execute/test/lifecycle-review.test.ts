/**
 * Lifecycle tests against a real Pi runtime with a scripted faux model: review modes and scheduled reviews.
 * Run with: npm test   (Node >= 22.19)
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EXECUTOR, type Harness, PLANNER, reply, textOf, toolCall } from "./harness.ts";
import { assertExecTools, assertExecutorPrompt, assertPlannerPrompt, assertPlanTools, harness, PI_DEFAULT_TOOLS, sorted } from "./lifecycle-helpers.ts";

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
				assertExecTools(call.tools);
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
		assert.match(planDescription(t), /Re-plan if/);
		process.env.PI_PLAN_EXECUTE_REVIEW = "never";
		await t.runtime.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		assert.doesNotMatch(planDescription(t), /Re-plan if/);
		assertPlanTools(t.runtime.session.getActiveToolNames());
		delete process.env.PI_PLAN_EXECUTE_REVIEW;
		await t.runtime.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		assert.match(planDescription(t), /Re-plan if/);
	});
});

describe("scheduled review", () => {
	it("steers the executor to hand back after N tool calls", async () => {
		const t = await harness({ env: { PI_PLAN_EXECUTE_REVIEW_EVERY: "2" } });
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
		const t = await harness({ env: { PI_PLAN_EXECUTE_REVIEW_EVERY: "1" } });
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
		const t = await harness({ env: { PI_PLAN_EXECUTE_REVIEW_EVERY: "2" } });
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
