import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_OBSERVE_COMMANDS, loadConfig, parseModelRef, planDisabledTools } from "../config.ts";

const files = (map: Record<string, string>) => (path: string) => map[path];

describe("config", () => {
	it("default observe commands run only what the project has: no npx, no bare tsc", () => {
		for (const command of DEFAULT_OBSERVE_COMMANDS) {
			const program = command.split(/\s+/)[0];
			assert.notEqual(program, "npx", command);
			assert.notEqual(program, "tsc", command);
		}
	});
	it("reports observe entries that are not one simple command and drops them", () => {
		const observeCommands = ["pytest -m 'slow or flaky'", "npm test && rm -rf x", "make check > out.txt", "pytest 'unterminated", "", "go test; ls"];
		const { config, errors } = loadConfig({
			agentDir: "/a",
			env: {},
			readFile: files({ "/a/plan-execute.json": JSON.stringify({ observeCommands }) }),
		});
		assert.deepEqual(config.observeCommands, ["pytest -m 'slow or flaky'"]);
		assert.equal(errors.length, 5, JSON.stringify(errors));
		for (const error of errors) assert.match(error, /observeCommands. entry .* is ignored/);
	});
	it("reports an observe entry with an unquoted glob and drops it", () => {
		const observeCommands = ["make test *", "node --test '*'", "pytest -k *slow*"];
		const { config, errors } = loadConfig({
			agentDir: "/a",
			env: {},
			readFile: files({ "/a/plan-execute.json": JSON.stringify({ observeCommands }) }),
		});
		assert.deepEqual(config.observeCommands, ["node --test '*'"]);
		assert.equal(errors.length, 2, JSON.stringify(errors));
		for (const error of errors) assert.match(error, /observeCommands. entry .* is ignored: .*glob/);
	});
	it("reports an observe entry with a leading NAME=value assignment and drops it", () => {
		const observeCommands = ["CI=1 npm test", "npm test"];
		const { config, errors } = loadConfig({
			agentDir: "/a",
			env: {},
			readFile: files({ "/a/plan-execute.json": JSON.stringify({ observeCommands }) }),
		});
		assert.deepEqual(config.observeCommands, ["npm test"]);
		assert.equal(errors.length, 1, JSON.stringify(errors));
		assert.match(errors[0] as string, /"CI=1 npm test" is ignored: .*assignment/);
	});
	it("planSearchTools defaults to on and can be turned off by file or environment", () => {
		assert.equal(loadConfig({ agentDir: "/a", env: {}, readFile: files({}) }).config.planSearchTools, true);
		const file = loadConfig({ agentDir: "/a", env: {}, readFile: files({ "/a/plan-execute.json": '{"planSearchTools": false}' }) });
		assert.deepEqual(file.errors, []);
		assert.equal(file.config.planSearchTools, false);
		const env = loadConfig({ agentDir: "/a", env: { PI_PLAN_EXECUTE_PLAN_SEARCH_TOOLS: "off" }, readFile: files({}) });
		assert.equal(env.config.planSearchTools, false);
		const bad = loadConfig({ agentDir: "/a", env: {}, readFile: files({ "/a/plan-execute.json": '{"planSearchTools": "no"}' }) });
		assert.equal(bad.errors.length, 1);
	});
	it("reads <agentDir>/plan-execute.json", () => {
		const { config, errors, source } = loadConfig({
			agentDir: "/agent",
			env: {},
			readFile: files({
				"/agent/plan-execute.json": JSON.stringify({
					planner: { provider: "p", model: "big", thinking: "high" },
					executor: { provider: "p", model: "small" },
					observeCommands: ["npm test"],
					planDisabledTools: ["mcp__x__write"],
					review: "stuck",
					reviewEveryToolCalls: 10,
					telemetryPath: "/t.jsonl",
				}),
			}),
		});
		assert.deepEqual(errors, []);
		assert.equal(source, "/agent/plan-execute.json");
		assert.deepEqual(config.planner, { provider: "p", model: "big", thinking: "high" });
		assert.deepEqual(config.executor, { provider: "p", model: "small" });
		assert.equal(config.reviewEveryToolCalls, 10);
		assert.equal(config.bashGuard, "off");
		assert.deepEqual(planDisabledTools(config), ["write", "edit", "mcp__x__write"]);
	});
	it("env overrides the file; flags override env", () => {
		const { config, errors } = loadConfig({
			agentDir: "/agent",
			env: {
				PI_PLAN_EXECUTE_CONFIG: "/custom.json",
				PI_PLAN_EXECUTE_PLANNER: "prov/org/model-x:xhigh",
				PI_PLAN_EXECUTE_ENABLED: "off",
				PI_PLAN_EXECUTE_REVIEW: "stuck",
				PI_PLAN_EXECUTE_REVIEW_EVERY: "3",
				PI_PLAN_EXECUTE_TELEMETRY: "/env.jsonl",
				PI_PLAN_EXECUTE_BASH_GUARD: "off",
			},
			flags: { telemetry: "/flag.jsonl" },
			readFile: files({ "/custom.json": JSON.stringify({ executor: { provider: "e", model: "m" } }) }),
		});
		assert.deepEqual(errors, []);
		assert.deepEqual(config.planner, { provider: "prov", model: "org/model-x", thinking: "xhigh" });
		assert.deepEqual(config.executor, { provider: "e", model: "m" });
		assert.equal(config.enabled, false);
		assert.equal(config.reviewEveryToolCalls, 3);
		assert.equal(config.bashGuard, "off");
		assert.equal(config.telemetryPath, "/flag.jsonl");
	});
	it("reports invalid values and a missing explicit file", () => {
		const bad = loadConfig({
			agentDir: "/a",
			env: {},
			readFile: files({ "/a/plan-execute.json": JSON.stringify({ planner: { provider: "x" }, bashGuard: "maybe", reviewEveryToolCalls: -1 }) }),
		});
		assert.equal(bad.errors.length, 3);
		assert.equal(bad.config.planner, undefined);
		const missing = loadConfig({ agentDir: "/a", env: {}, flags: { config: "/nope.json" }, readFile: files({}) });
		assert.match(missing.errors[0] ?? "", /not found/);
		const nofile = loadConfig({ agentDir: "/a", env: {}, readFile: files({}) });
		assert.deepEqual(nofile.errors, []);
		assert.equal(nofile.source, undefined);
	});
	it("rejects an unknown review mode, and drops scheduled reviews when there are none", () => {
		const load = (file: object, env: Record<string, string> = {}) =>
			loadConfig({ agentDir: "/a", env, readFile: files({ "/a/plan-execute.json": JSON.stringify(file) }) });
		const bad = load({ review: "always" }, { PI_PLAN_EXECUTE_REVIEW: "yes" });
		assert.equal(bad.config.review, "never");
		assert.deepEqual(
			bad.errors.map((e) => /must be one of never, stuck, final/.test(e)),
			[true, true],
		);
		for (const never of [load({ reviewEveryToolCalls: 5 }), load({ review: "stuck", reviewEveryToolCalls: 5 }, { PI_PLAN_EXECUTE_REVIEW: "never" })]) {
			assert.equal(never.config.review, "never");
			assert.equal(never.config.reviewEveryToolCalls, 0);
			assert.match(never.errors.join(), /`reviewEveryToolCalls` is ignored/);
		}
		assert.deepEqual(load({ review: "stuck", reviewEveryToolCalls: 5 }).errors, []);
		assert.deepEqual(load({ review: "final", reviewEveryToolCalls: 5 }).errors, []);
	});
	it("parses model refs", () => {
		assert.deepEqual(parseModelRef("a/b"), { provider: "a", model: "b" });
		assert.deepEqual(parseModelRef("a/b:c"), { provider: "a", model: "b:c" });
		assert.deepEqual(parseModelRef("a/b:low"), { provider: "a", model: "b", thinking: "low" });
		assert.equal(parseModelRef("nope"), undefined);
		assert.equal(parseModelRef("a/"), undefined);
	});
});

describe("prompt files", () => {
	it("reads plannerPromptPath and executorPromptPath, relative to the config file", () => {
		const { config, prompts, errors } = loadConfig({
			agentDir: "/a",
			env: {},
			readFile: files({
				"/a/plan-execute.json": JSON.stringify({ plannerPromptPath: "p/planner.md", executorPromptPath: "/x/executor.md" }),
				"/a/p/planner.md": "\nCustom planner.\n",
				"/x/executor.md": "Custom executor.",
			}),
		});
		assert.deepEqual(errors, []);
		assert.equal(config.plannerPromptPath, "/a/p/planner.md");
		assert.equal(config.executorPromptPath, "/x/executor.md");
		assert.deepEqual(prompts, { planner: { text: "Custom planner." }, executor: { text: "Custom executor." } });
	});
	it("environment variables override the file's prompt paths", () => {
		const { config, prompts, errors } = loadConfig({
			agentDir: "/a",
			env: { PI_PLAN_EXECUTE_PLANNER_PROMPT: "/env/planner.md", PI_PLAN_EXECUTE_EXECUTOR_PROMPT: "/env/executor.md" },
			readFile: files({
				"/a/plan-execute.json": JSON.stringify({ plannerPromptPath: "/file/planner.md" }),
				"/env/planner.md": "Env planner.",
				"/env/executor.md": "Env executor.",
			}),
		});
		assert.deepEqual(errors, []);
		assert.equal(config.plannerPromptPath, "/env/planner.md");
		assert.equal(prompts.planner?.text, "Env planner.");
		assert.equal(prompts.executor?.text, "Env executor.");
	});
	it("a missing, unreadable or empty prompt file is an error and leaves the built-in prompt", () => {
		const { prompts, errors } = loadConfig({
			agentDir: "/a",
			env: {},
			readFile: (path) => {
				if (path === "/a/plan-execute.json") return JSON.stringify({ plannerPromptPath: "/missing.md", executorPromptPath: "/empty.md" });
				if (path === "/empty.md") return "  \n";
				return undefined;
			},
		});
		assert.deepEqual(prompts, {});
		assert.equal(errors.length, 2, JSON.stringify(errors));
		assert.match(errors[0] ?? "", /plannerPromptPath.*not found: \/missing\.md; using the built-in prompt/);
		assert.match(errors[1] ?? "", /executorPromptPath.*empty; using the built-in prompt/);
		const unreadable = loadConfig({
			agentDir: "/a",
			env: { PI_PLAN_EXECUTE_PLANNER_PROMPT: "/dir" },
			readFile: (path) => {
				if (path === "/dir") throw new Error("EISDIR");
				return undefined;
			},
		});
		assert.deepEqual(unreadable.prompts, {});
		assert.match(unreadable.errors[0] ?? "", /cannot read \/dir: EISDIR/);
	});
	it("rejects a prompt path that is not a string", () => {
		const { config, errors } = loadConfig({
			agentDir: "/a",
			env: {},
			readFile: files({ "/a/plan-execute.json": JSON.stringify({ plannerPromptPath: 3 }) }),
		});
		assert.equal(config.plannerPromptPath, undefined);
		assert.match(errors[0] ?? "", /plannerPromptPath. must be a string/);
	});
});

describe("observe command defaults", () => {
	it("ships a default observe list that a configured list replaces", () => {
		const defaults = loadConfig({ agentDir: "/a", env: {}, readFile: files({}) }).config;
		assert.deepEqual(defaults.observeCommands, [...DEFAULT_OBSERVE_COMMANDS]);
		assert.ok(defaults.observeCommands.includes("npm test") && defaults.observeCommands.includes("npm run typecheck"));
		assert.ok(!defaults.observeCommands.includes("npx tsc"), "plain tsc emits files");
		assert.ok(!defaults.observeCommands.some((c) => /\bbuild\b/.test(c)), "builds write output");
		const custom = loadConfig({
			agentDir: "/a",
			env: {},
			readFile: files({ "/a/plan-execute.json": JSON.stringify({ observeCommands: ["make check"] }) }),
		}).config;
		assert.deepEqual(custom.observeCommands, ["make check"]);
	});
});
