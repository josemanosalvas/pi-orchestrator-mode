/**
 * Lifecycle tests against a real Pi runtime with a scripted faux model: search tools and role prompts.
 * Run with: npm test   (Node >= 22.19)
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { builtinPlannerPrompt, rolePrompts } from "../prompts.ts";
import { EXECUTOR, PLANNER, reply, toolCall } from "./harness.ts";
import {
	assertExecTools,
	assertPlannerPrompt,
	assertPlanTools,
	assertSearchTools,
	harness,
	PI_DEFAULT_TOOLS,
	PRE_PLAN_EXEC,
	STATE_ENTRY,
	sorted,
} from "./lifecycle-helpers.ts";

describe("plan-phase search tools", () => {
	it("offers Pi's grep, find and ls while planning and gives the executor exactly the pre-plan tools", async () => {
		const t = await harness();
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
				assert.deepEqual(sorted(call.tools), [...PRE_PLAN_EXEC, "ls"].sort());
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
				assertExecTools(call.tools);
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
