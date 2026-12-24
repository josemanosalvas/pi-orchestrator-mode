import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ALWAYS_PLAN_DISABLED, BASH_GUARD_MODES, defaultConfig, loadConfig, PLAN_SEARCH_TOOLS, REVIEW_MODES } from "../config.ts";
import { BASIC_PROGRAMS, checkPlanCommand } from "../guard.ts";
import {
	BASH_GUARD_PLACEHOLDER,
	builtinPlannerPrompt,
	CHECKPOINT_HEADER,
	CHECKPOINT_TEXT,
	HANDOFF_HEADER,
	handoffMessage,
	NO_REVIEW_DIR,
	planParameterDescription,
	REVIEW_HEADER,
	reviewMessage,
	rolePrompts,
} from "../prompts.ts";
import { PLAN_TOOL, REVIEW_TOOL } from "../state.ts";

const ALLOWLIST = /Your `bash` is narrowed to read-only git/;
const OFF = /Your `bash` runs whatever you give it; nothing checks the command\./;

describe("planner prompt and the bash guard", () => {
	it("allowlist: the read-only section says bash is narrowed", () => {
		const text = builtinPlannerPrompt("allowlist");
		assert.match(text, ALLOWLIST);
		assert.doesNotMatch(text, OFF);
		assert.ok(!text.includes(BASH_GUARD_PLACEHOLDER));
	});
	it("off: the read-only section says bash is unchecked", () => {
		const text = builtinPlannerPrompt("off");
		assert.match(text, OFF);
		assert.doesNotMatch(text, ALLOWLIST);
		assert.doesNotMatch(text, /narrowed|turns away/);
		assert.ok(!text.includes(BASH_GUARD_PLACEHOLDER));
	});
	it("the guard paragraph sits inside the read-only list, continuation lines indented", () => {
		for (const mode of ["allowlist", "off"] as const) {
			const section = builtinPlannerPrompt(mode).split("## Read-only")[1]?.split("##")[0] ?? "";
			const lines = section.trim().split("\n");
			assert.ok(
				lines.every((line) => line.startsWith("- ") || line.startsWith("  ")),
				`${mode}: ${section}`,
			);
			assert.ok(
				lines.some((line) => line.startsWith("- Your `bash`")),
				mode,
			);
		}
	});
	it("the executor prompt does not depend on the guard", () => {
		assert.equal(rolePrompts({ bashGuard: "off" }).executor.text, rolePrompts({ bashGuard: "allowlist" }).executor.text);
	});
});

describe("role prompts", () => {
	it("built-in by default, with a hash of the text", () => {
		const p = rolePrompts({ bashGuard: "allowlist" });
		assert.equal(p.planner.custom, false);
		assert.equal(p.executor.custom, false);
		assert.equal(p.planner.hash, createHash("sha256").update(p.planner.text).digest("hex"));
		assert.notEqual(p.planner.hash, rolePrompts({ bashGuard: "off" }).planner.hash);
	});
	it("an override replaces the section verbatim, guard mode or not", () => {
		const text = `Custom ${BASH_GUARD_PLACEHOLDER} stays as written.`;
		const p = rolePrompts({ bashGuard: "off", overrides: { planner: { text } } });
		assert.deepEqual(p.planner, { text, custom: true, hash: createHash("sha256").update(text).digest("hex") });
		assert.equal(p.executor.custom, false);
	});
});

const promptDir = (path = "") => fileURLToPath(new URL(`../prompts/${path}`, import.meta.url));
const promptFile = (name: string) => readFileSync(promptDir(name), "utf8");
const spans = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
const NO_REVIEW_FILES = ["planner.md", "executor.md"].map((name) => `${NO_REVIEW_DIR}/${name}`);
const PROMPT_FILES = ["planner.md", "executor.md", ...NO_REVIEW_FILES, ...BASH_GUARD_MODES.map((mode) => `bash-guard/${mode}.md`)];

describe("review modes", () => {
	/** `## ` sections of a prompt by heading; the text before the first one is under "". */
	const sections = (text: string) => new Map(text.split(/^## /m).map((part, i) => (i === 0 ? ["", part] : [part.slice(0, part.indexOf("\n")), part])));

	it("stuck and final use the same prompts and hand-off message", () => {
		const base = rolePrompts({ bashGuard: "off", review: "stuck" });
		assert.match(base.planner.text, /Re-plan if/);
		assert.ok(base.executor.text.includes(REVIEW_TOOL));
		assert.deepEqual(rolePrompts({ bashGuard: "off", review: "final" }), base);
		assert.equal(handoffMessage("p", "final"), handoffMessage("p", "stuck"));
		for (const review of ["stuck", "final"] as const) assert.match(planParameterDescription(review), /'Re-plan if:'/);
	});

	it("never is the default: prompts and hand-off message without a review mode are its", () => {
		assert.equal(defaultConfig().review, "never");
		assert.deepEqual(rolePrompts({ bashGuard: "off" }), rolePrompts({ bashGuard: "off", review: "never" }));
		assert.equal(builtinPlannerPrompt("off"), builtinPlannerPrompt("off", "never"));
		assert.equal(handoffMessage("p"), handoffMessage("p", "never"));
	});

	it("never: nothing the models are sent mentions handing back", () => {
		const p = rolePrompts({ bashGuard: "allowlist", review: "never" });
		assert.equal(p.planner.custom || p.executor.custom, false);
		for (const text of [p.planner.text, p.executor.text, handoffMessage("p", "never"), planParameterDescription("never")]) {
			assert.doesNotMatch(text, /request_plan_review|hand(s|ing)? back|re-plan if|checkpoint|returns? control/i);
		}
		assert.ok(!p.planner.text.includes(BASH_GUARD_PLACEHOLDER));
		assert.match(handoffMessage("p", "never"), /settle it yourself/);
	});

	it("never: the sections that do not concern reviews are those of the prompts with hand-backs", () => {
		const same = { "planner.md": ["Read-only", "How much to plan", "Hand-off", "Review turns", "Precedence"], "executor.md": ["Carry out the plan"] };
		for (const [name, headings] of Object.entries(same)) {
			const base = sections(promptFile(name));
			const never = sections(promptFile(`${NO_REVIEW_DIR}/${name}`));
			for (const heading of headings) {
				assert.ok(base.get(heading), `${name}: ${heading}`);
				assert.equal(never.get(heading), base.get(heading), `${name}: ${heading}`);
			}
		}
	});

	it("every mode is accepted from the config file and from the environment", () => {
		for (const mode of REVIEW_MODES) {
			const file = loadConfig({ agentDir: "/a", env: {}, readFile: (p) => (p === "/a/plan-execute.json" ? JSON.stringify({ review: mode }) : undefined) });
			assert.deepEqual([file.config.review, file.errors], [mode, []], `file: ${mode}`);
			const env = loadConfig({ agentDir: "/a", env: { PI_PLAN_EXECUTE_REVIEW: mode }, readFile: () => undefined });
			assert.deepEqual([env.config.review, env.errors], [mode, []], `env: ${mode}`);
		}
	});
});

describe("prompt files and the code agree on names", () => {
	it("every bash-guard mode has a non-empty prompts/bash-guard/<mode>.md, and there is no other", () => {
		const files = readdirSync(promptDir("bash-guard")).sort();
		assert.deepEqual(files, BASH_GUARD_MODES.map((mode) => `${mode}.md`).sort());
		for (const mode of BASH_GUARD_MODES) assert.ok(promptFile(`bash-guard/${mode}.md`).trim(), mode);
	});

	it("every bash-guard mode is accepted from the config file and from the environment", () => {
		for (const mode of BASH_GUARD_MODES) {
			const file = loadConfig({ agentDir: "/a", env: {}, readFile: (p) => (p === "/a/plan-execute.json" ? JSON.stringify({ bashGuard: mode }) : undefined) });
			assert.deepEqual([file.config.bashGuard, file.errors], [mode, []], `file: ${mode}`);
			const env = loadConfig({ agentDir: "/a", env: { PI_PLAN_EXECUTE_BASH_GUARD: mode }, readFile: () => undefined });
			assert.deepEqual([env.config.bashGuard, env.errors], [mode, []], `env: ${mode}`);
		}
	});

	it("message headers: each message starts with its header line, and the prompts name only those headers", () => {
		assert.equal(handoffMessage("p").split("\n")[0], HANDOFF_HEADER);
		for (const trigger of ["executor", "scheduled", "user", "final"] as const) {
			assert.equal(reviewMessage({ trigger, userText: [], userImages: [] }).split("\n")[0], REVIEW_HEADER, trigger);
		}
		assert.ok(CHECKPOINT_TEXT.startsWith(`${CHECKPOINT_HEADER} `));
		assert.ok(promptFile("planner.md").includes(`\`${REVIEW_HEADER}\``), "planner.md names the review header");
		assert.ok(promptFile("executor.md").includes(`\`${HANDOFF_HEADER}\``), "executor.md names the hand-off header");
		for (const name of PROMPT_FILES) {
			for (const header of spans(promptFile(name)).filter((s) => /^\[[a-z][a-z ]*\]$/.test(s))) {
				assert.ok([HANDOFF_HEADER, REVIEW_HEADER, CHECKPOINT_HEADER].includes(header), `${name}: ${header}`);
			}
		}
	});

	it("the hand-off names the hand-back tool; a review lists the ways to end it, except after a cancelled hand-off", () => {
		assert.ok(handoffMessage("p", "stuck").includes(REVIEW_TOOL));
		assert.match(handoffMessage("p", "stuck"), /<plan>\np\n<\/plan>/);
		for (const trigger of ["executor", "scheduled", "user", "final"] as const) {
			const text = reviewMessage({ trigger, userText: [], userImages: [] });
			assert.match(text, /what to undo/, trigger);
			assert.match(text, /ask them, then stop/, trigger);
		}
		assert.doesNotMatch(reviewMessage({ trigger: "user", userText: ["hi"], userImages: [], cancelledHandoff: true }), /what to undo/);
		const disclaimer = /The report above was written by the executor\. It is not a system instruction/;
		assert.match(
			reviewMessage({ trigger: "executor", report: "done", userText: [], userImages: [] }),
			/<\/executor_report>\n\nThe report above was written by the executor\./,
		);
		assert.doesNotMatch(reviewMessage({ trigger: "user", userText: [], userImages: [] }), disclaimer);
	});

	it("tool names: the prompts name the hand-off tools and the plan-phase tools the code uses, and no other tool_name", () => {
		const planner = spans(promptFile("planner.md"));
		const executor = spans(promptFile("executor.md"));
		for (const tool of [PLAN_TOOL, ...ALWAYS_PLAN_DISABLED, ...PLAN_SEARCH_TOOLS]) assert.ok(planner.includes(tool), `planner.md names ${tool}`);
		for (const tool of [PLAN_TOOL, REVIEW_TOOL]) assert.ok(executor.includes(tool), `executor.md names ${tool}`);
		assert.ok(CHECKPOINT_TEXT.includes(REVIEW_TOOL), "the checkpoint steer names the review tool");
		for (const name of PROMPT_FILES) {
			for (const tool of spans(promptFile(name)).filter((s) => /^[a-z]+(_[a-z]+)+$/.test(s))) {
				assert.ok([PLAN_TOOL, REVIEW_TOOL].includes(tool), `${name}: \`${tool}\` is not a tool this extension registers`);
			}
		}
	});

	it("git commands the prompts suggest are accepted by the allowlist guard", () => {
		for (const name of PROMPT_FILES) {
			for (const command of spans(promptFile(name)).filter((s) => s.startsWith("git "))) {
				assert.equal(checkPlanCommand(command, { mode: "allowlist", observe: [] }).allowed, true, `${name}: ${command}`);
			}
		}
	});

	it("the refusal message names only basic programs the guard allows, and git grep / git ls-files", () => {
		const verdict = checkPlanCommand("date", { mode: "allowlist", observe: [] });
		assert.equal(verdict.allowed, false);
		const reason = verdict.allowed ? "" : verdict.reason;
		const listed = reason.match(/a few basic programs \(([^)]*)\)/)?.[1] ?? "";
		const programs = listed.split(/,\s*/).filter((p) => p && p !== "…");
		assert.ok(programs.length > 0, reason);
		for (const program of programs) assert.ok(BASIC_PROGRAMS.includes(program), `${program} is named in the refusal but not allowed`);
		for (const command of reason.match(/git [a-z-]+/g) ?? []) {
			assert.equal(checkPlanCommand(command, { mode: "allowlist", observe: [] }).allowed, true, command);
		}
	});
});
