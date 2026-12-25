/**
 * Lifecycle tests against a real Pi runtime with a scripted faux model: resume, fork and tree navigation.
 * Run with: npm test   (Node >= 22.19)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EXECUTOR, type Harness, PLANNER, reply, toolCall } from "./harness.ts";
import {
	assertExecTools,
	assertPlannerPrompt,
	assertPlanTools,
	assertSearchTools,
	closeForResume,
	harness,
	PI_DEFAULT_TOOLS,
	PRE_PLAN_EXEC,
	sorted,
	stateEntries,
} from "./lifecycle-helpers.ts";

describe("resume and fork", () => {
	it("restores the phase, tools and model on resume, and plans again on the next user message", async () => {
		const first = await harness({ persist: true });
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
		await closeForResume(first);

		const second = await harness({ root, openSession: sessionFile, persist: true });
		assert.equal(second.runtime.session.model?.id, EXECUTOR.model, "model reconciled with the restored execute phase");
		const tools = second.runtime.session.getActiveToolNames();
		assertExecTools(tools);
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
		const t = await harness({ persist: true });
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
		const t = await harness();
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
		await closeForResume(first);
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
				assert.deepEqual(sorted(call.tools), PRE_PLAN_EXEC, "executor tools equal the pre-plan list");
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
