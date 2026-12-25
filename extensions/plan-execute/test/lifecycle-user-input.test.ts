/**
 * Lifecycle tests against a real Pi runtime with a scripted faux model: user messages and aborts while the loop runs.
 * Run with: npm test   (Node >= 22.19)
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EXECUTOR, type Harness, PLANNER, reply, textOf, toolCall } from "./harness.ts";
import { assertPlannerPrompt, assertPlanTools, harness } from "./lifecycle-helpers.ts";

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
