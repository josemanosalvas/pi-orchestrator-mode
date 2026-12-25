/**
 * What the lifecycle test files share: the harness of the running test, its cleanup, and assertions.
 * The harness sets process.env and a global, so tests in one file run one at a time. Files run in
 * parallel, each in its own process.
 */
import assert from "node:assert/strict";
import { afterEach } from "node:test";
import { cleanup, createHarness, type Harness } from "./harness.ts";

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

export async function harness(opts: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
	h = await createHarness(opts);
	roots.push(h.root);
	return h;
}

/** Check and close a harness but keep its files, so a second one can resume its session. */
export async function closeForResume(t: Harness): Promise<void> {
	roots.splice(roots.indexOf(t.root), 1);
	// Its step errors would otherwise be lost with it.
	t.verify();
	await t.dispose();
	h = undefined;
}

export function assertPlanTools(tools: string[]): void {
	assert.ok(tools.includes("exit_plan_mode"), `plan tools should include exit_plan_mode: ${tools}`);
	assert.ok(!tools.includes("write") && !tools.includes("edit"), `plan tools must not include write/edit: ${tools}`);
	assert.ok(!tools.includes("request_plan_review"), `plan tools must not include request_plan_review: ${tools}`);
	assert.ok(tools.includes("read") && tools.includes("bash"), `plan tools keep read and bash: ${tools}`);
}

export function assertPlannerPrompt(system: string): void {
	assert.match(system, /you are the planner/);
	assert.doesNotMatch(system, /you are the executor/);
}

export function assertExecutorPrompt(system: string): void {
	assert.match(system, /you are the executor/);
	assert.doesNotMatch(system, /you are the planner/);
}

/** Pi 1.7.0's default active tools (`DEFAULT_TOOL_NAMES`): what a user has before the loop runs. */
export const PI_DEFAULT_TOOLS = ["bash", "edit", "read", "write"];
export const PRE_PLAN_EXEC = [...PI_DEFAULT_TOOLS, "request_plan_review"].sort();

export function sorted(names: readonly string[]): string[] {
	return [...names].sort();
}

export function assertSearchTools(tools: string[]): void {
	for (const name of ["grep", "find", "ls"]) assert.ok(tools.includes(name), `plan tools include ${name}: ${tools}`);
}

export const STATE_ENTRY = "plan-execute-state";

export function stateEntries(t: Harness): Array<{ phase: string; removedTools: string[]; enabled: boolean }> {
	return t.runtime.session.sessionManager
		.getEntries()
		.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY)
		.map((e) => (e as { data: { phase: string; removedTools: string[]; enabled: boolean } }).data);
}

export function assertExecTools(tools: string[]): void {
	assert.ok(tools.includes("write") && tools.includes("edit"), `exec tools include write/edit: ${tools}`);
	assert.ok(tools.includes("request_plan_review"), `exec tools include request_plan_review: ${tools}`);
	assert.ok(!tools.includes("exit_plan_mode"), `exec tools must not include exit_plan_mode: ${tools}`);
}
