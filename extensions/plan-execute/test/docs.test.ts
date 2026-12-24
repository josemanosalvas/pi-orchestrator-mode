/**
 * The reference content of docs/pi-extension.md and README.md, pinned to the code. Both docs must
 * exist, and every section, table or passage a check reads must be found: a missing or reworded
 * one fails, naming what was expected, instead of skipping. What is there must be complete and
 * correct.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	BASH_GUARD_MODES,
	CONFIG_FILE_NAME,
	DEFAULT_OBSERVE_COMMANDS,
	defaultConfig,
	ENV,
	FLAGS,
	loadConfig,
	type PlanExecuteConfig,
	REVIEW_MODES,
	THINKING_LEVELS,
} from "../config.ts";
import { BASIC_PROGRAMS, checkPlanCommand, GIT_DENIED_LONG, GIT_EXACT_OPTIONS, GIT_LIST_FORMS, GIT_READ_ONLY, OBSERVE_FLAGS } from "../guard.ts";
import planExecute from "../index.ts";
import { CHECKPOINT_HEADER, HANDOFF_HEADER, REVIEW_HEADER } from "../prompts.ts";
import type { PromptUse, TelemetryRecord, UsageRecord } from "../telemetry.ts";
import { between, codeSpans, fencedBlocks, repo, requireRepoFile, section, tableWithHeader } from "./markdown.ts";

const DOC_PATH = "docs/pi-extension.md";
const README_PATH = "README.md";
const DOC = requireRepoFile(DOC_PATH);
const README = requireRepoFile(README_PATH);
const DOCS: [string, string][] = [
	[DOC_PATH, DOC],
	[README_PATH, README],
];

/** Every key of `PlanExecuteConfig`; `satisfies` makes the compiler reject a missing or extra key. */
const CONFIG_KEYS = Object.keys({
	enabled: true,
	planner: true,
	executor: true,
	bashGuard: true,
	observeCommands: true,
	planDisabledTools: true,
	planSearchTools: true,
	review: true,
	reviewEveryToolCalls: true,
	telemetryPath: true,
	plannerPromptPath: true,
	executorPromptPath: true,
} satisfies Record<keyof PlanExecuteConfig, true>) as (keyof PlanExecuteConfig)[];

/** A value per config key that differs from its default, as an environment variable would give it. */
const ENV_SAMPLE: Record<keyof PlanExecuteConfig, string | undefined> = {
	enabled: "0",
	planner: "p/m",
	executor: "p/m",
	bashGuard: "allowlist",
	observeCommands: undefined,
	planDisabledTools: undefined,
	planSearchTools: "0",
	review: "final",
	reviewEveryToolCalls: "3",
	telemetryPath: "/sample/telemetry.jsonl",
	plannerPromptPath: "/sample/planner.md",
	executorPromptPath: "/sample/executor.md",
};

type RecordType = TelemetryRecord["type"];
type FieldsOf<T extends RecordType> = Exclude<keyof Extract<TelemetryRecord, { type: T }>, "type">;
const fields = <T extends RecordType>(f: Record<FieldsOf<T>, true>) => Object.keys(f);
/** Every telemetry record type with its fields; `satisfies` makes the compiler reject a missing or extra one. */
const TELEMETRY_FIELDS = {
	assistant_message: fields<"assistant_message">({
		enabled: true,
		phase: true,
		planKind: true,
		transitionId: true,
		provider: true,
		model: true,
		thinking: true,
		stopReason: true,
		usage: true,
		cost: true,
		messageTimestamp: true,
	}),
	transition: fields<"transition">({ transitionId: true, from: true, to: true, trigger: true, provider: true, model: true }),
	transition_failed: fields<"transition_failed">({ transitionId: true, to: true, error: true }),
	checkpoint_steer: fields<"checkpoint_steer">({ transitionId: true, executorToolCalls: true }),
	plan_fingerprint: fields<"plan_fingerprint">({ transitionId: true, planKind: true, at: true, hash: true, statusLines: true, changed: true }),
	bash_blocked: fields<"bash_blocked">({ phase: true, command: true }),
	session_config: fields<"session_config">({ enabled: true, bashGuard: true, review: true, plannerPrompt: true, executorPrompt: true }),
	workflow_done: fields<"workflow_done">({ enabled: true, reason: true, phase: true, transitionId: true }),
} satisfies Record<RecordType, string[]>;
const NESTED_FIELDS = new Set([
	...Object.keys({ input: true, output: true, cacheRead: true, cacheWrite: true, totalTokens: true, reasoning: true } satisfies Record<
		keyof UsageRecord,
		true
	>),
	...Object.keys({ custom: true, hash: true } satisfies Record<keyof PromptUse, true>),
]);

/** Fails, naming the doc part a check reads, when it is absent (a reworded heading, table header or passage). */
function found<T>(value: T | undefined, what: string): asserts value is T {
	if (value === undefined) assert.fail(`${what} not found: a doc check reads it; restore it or change the check`);
}

/**
 * Whole-document scans that must find something in each doc (what each doc has today). A scan not
 * listed for a doc still checks whatever it finds there, and passes when it finds nothing.
 */
const EXPECTED_IN: Record<string, readonly string[]> = {
	[DOC_PATH]: ["config file name", "/plan-execute mentions"],
	[README_PATH]: ["JSON examples", "config file name", "/plan-execute mentions"],
};

/** The items a whole-document scan found; fails when there are none and the doc is expected to have some. */
function scanned<T>(path: string, items: T[], what: string): T[] {
	if (items.length === 0 && EXPECTED_IN[path]?.includes(what))
		assert.fail(`${path}: no ${what} found: a doc check reads them; restore them or change the check`);
	return items;
}

const sorted = (xs: Iterable<string>) => [...xs].sort();
const firstSpan = (cell: string | undefined) => codeSpans(cell ?? "")[0];
/** Remove parenthesised asides (values, explanations), innermost first. */
function withoutParens(text: string): string {
	let out = text;
	for (let prev = ""; prev !== out; ) {
		prev = out;
		out = out.replace(/\([^()]*\)/g, "");
	}
	return out;
}
/** The section under `heading` in a doc; fails naming the heading when it is absent. */
function docSection(text: string, heading: string, path = DOC_PATH): string {
	const body = section(text, heading);
	found(body, `${path} section "${heading}"`);
	return body;
}
const configSection = () => docSection(DOC, "Configure");
const guardSection = () => docSection(DOC, "The bash guard");
/** A readFile for loadConfig: the given files, and any prompt file (`.md`) reads as "x". */
const quietRead = (files: Record<string, string>) => (path: string) => files[path] ?? (path.endsWith(".md") ? "x" : undefined);

/** Register the extension against a stub Pi and record what it registers. */
function registrations() {
	const tools: { name: string; parameters: { properties: Record<string, unknown> } }[] = [];
	const commands: { name: string; completions: string[] }[] = [];
	const flags: string[] = [];
	const stub = new Proxy(
		{
			registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
			registerFlag: (name: string) => flags.push(name),
			registerCommand: (name: string, options: { getArgumentCompletions: (p: string) => { value: string }[] }) =>
				commands.push({ name, completions: options.getArgumentCompletions("").map((c) => c.value) }),
		},
		{ get: (target, key) => (target as Record<string | symbol, unknown>)[key] ?? (() => undefined) },
	);
	const agentDir = mkdtempSync(join(tmpdir(), "plan-execute-docs-"));
	const saved = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		planExecute(stub as unknown as Parameters<typeof planExecute>[0]);
	} finally {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
		rmSync(agentDir, { recursive: true, force: true });
	}
	return { tools, commands, flags };
}

describe("docs: configuration reference", () => {
	it("the key table lists every config key once, with the default defaultConfig() has", () => {
		const table = tableWithHeader(configSection(), "Key", "Default");
		found(table, `${DOC_PATH} "Configure" key table`);
		const defaults = defaultConfig() as unknown as Record<string, unknown>;
		const listed: string[] = [];
		for (const [keys = "", def = ""] of table.rows) {
			const spans = codeSpans(def);
			for (const key of codeSpans(keys)) {
				listed.push(key);
				if (!(key in defaults)) {
					assert.equal(spans.length, 0, `${key} has no default in defaultConfig(), but the table gives ${def}`);
					continue;
				}
				const value = defaults[key];
				if (spans.length === 1 && def === `\`${spans[0]}\``) {
					let documented: unknown = spans[0];
					try {
						documented = JSON.parse(spans[0] as string);
					} catch {}
					assert.deepEqual(documented, value, `default of ${key}: the table says ${def}`);
				} else {
					assert.ok(Array.isArray(value), `default of ${key} is ${JSON.stringify(value)}; the table describes it as "${def}"`);
				}
			}
		}
		assert.deepEqual(sorted(listed), sorted(CONFIG_KEYS), "keys in the table vs PlanExecuteConfig");
	});

	it("the thinking levels listed for planner/executor are THINKING_LEVELS, in order", () => {
		const table = tableWithHeader(configSection(), "Key", "Default");
		const row = table?.rows.find((r) => codeSpans(r[0] ?? "").includes("planner"));
		const levels = row && between(row.join(" "), "`thinking`", /\.(\s|$)/);
		found(levels, `${DOC_PATH} planner row's thinking levels`);
		assert.deepEqual(codeSpans(levels), [...THINKING_LEVELS]);
	});

	it("the bashGuard row explains every mode in BASH_GUARD_MODES and no other", () => {
		const table = tableWithHeader(configSection(), "Key", "Default");
		const row = table?.rows.find((r) => firstSpan(r[0]) === "bashGuard");
		found(row, `${DOC_PATH} bashGuard row`);
		const explained = [...(row[2] ?? "").matchAll(/`([^`]+)`:/g)].map((m) => m[1] as string);
		assert.deepEqual(sorted(explained), sorted(BASH_GUARD_MODES));
	});

	it("the review row explains every mode in REVIEW_MODES and no other", () => {
		const table = tableWithHeader(configSection(), "Key", "Default");
		const row = table?.rows.find((r) => firstSpan(r[0]) === "review");
		found(row, `${DOC_PATH} review row`);
		const explained = [...(row[2] ?? "").matchAll(/`([^`]+)`:/g)].map((m) => m[1] as string);
		assert.deepEqual(sorted(explained), sorted(REVIEW_MODES));
	});

	it("the default observeCommands sentence expands to DEFAULT_OBSERVE_COMMANDS", () => {
		const sentence = between(configSection(), "The default `observeCommands` are", /\(the full list|\n\n/);
		found(sentence, `${DOC_PATH} default observeCommands sentence`);
		const expanded = codeSpans(sentence).flatMap((span) => {
			const words = span.split(" ");
			const last = words.pop() as string;
			return last.split("|").map((alt) => [...words, alt].join(" "));
		});
		assert.deepEqual(sorted(expanded), sorted(DEFAULT_OBSERVE_COMMANDS));
	});

	it("each environment variable row names the config key that variable really sets", () => {
		const table = tableWithHeader(configSection(), "Environment variable", "Overrides");
		found(table, `${DOC_PATH} environment variable table`);
		assert.deepEqual(sorted(table.rows.map((r) => firstSpan(r[0]) ?? "")), sorted(Object.values(ENV)), "variables in the table vs ENV");
		// Scheduled reviews need a review mode other than the default, `never`.
		const base = { [ENV.review]: "stuck" };
		const without = loadConfig({ agentDir: "/none", env: base, readFile: quietRead({}) }).config;
		for (const [name = "", overrides = ""] of table.rows) {
			const variable = firstSpan(name) as string;
			const set = CONFIG_KEYS.filter((key) => {
				const sample = ENV_SAMPLE[key];
				if (sample === undefined) return false;
				const loaded = loadConfig({ agentDir: "/none", env: { ...base, [variable]: sample }, readFile: quietRead({}) });
				return JSON.stringify(loaded.config[key]) !== JSON.stringify(without[key]);
			});
			assert.deepEqual(set, codeSpans(withoutParens(overrides)).slice(0, 1), `${variable}: the table says it overrides "${overrides}"`);
			// Values listed in parentheses, such as `1`/`0`, must be accepted.
			for (const aside of overrides.match(/\([^()]*\)/g) ?? []) {
				for (const value of codeSpans(aside)) {
					const { errors } = loadConfig({ agentDir: "/none", env: { [variable]: value }, readFile: quietRead({}) });
					assert.deepEqual(errors, [], `${variable}=${value} is documented as accepted`);
				}
			}
		}
	});

	it("each CLI flag row names a flag in FLAGS and the config key it really sets", () => {
		const table = tableWithHeader(configSection(), "Flag", "Overrides");
		found(table, `${DOC_PATH} CLI flag table`);
		const documented = new Map(table.rows.map(([flag = "", overrides = ""]) => [(firstSpan(flag) ?? "").split(" ")[0] as string, overrides]));
		assert.deepEqual(sorted(documented.keys()), sorted(Object.values(FLAGS).map((f) => `--${f}`)), "flags in the table vs FLAGS");
		for (const [option, flag] of Object.entries(FLAGS)) {
			const loaded = loadConfig({ agentDir: "/none", env: {}, flags: { [option]: "/sample/x" }, readFile: quietRead({}) });
			const set = CONFIG_KEYS.filter((key) => JSON.stringify(loaded.config[key]) !== JSON.stringify(defaultConfig()[key]));
			assert.deepEqual(set, codeSpans(documented.get(`--${flag}`) ?? "").slice(0, 1), `--${flag}`);
		}
	});

	for (const [path, text] of DOCS) {
		it(`${path}: every JSON config example uses real keys and loads without errors`, () => {
			const blocks = fencedBlocks(text, "json");
			if (!scanned(path, blocks, "JSON examples").length) return;
			for (const block of blocks) {
				const parsed = JSON.parse(block) as Record<string, unknown>;
				for (const key of Object.keys(parsed)) assert.ok((CONFIG_KEYS as string[]).includes(key), `${path}: unknown config key ${key}`);
				const { errors } = loadConfig({ agentDir: "/agent", env: {}, readFile: quietRead({ [`/agent/${CONFIG_FILE_NAME}`]: block }) });
				assert.deepEqual(errors, [], `${path}: example config\n${block}`);
			}
		});

		it(`${path}: the config file it names is <agent dir>/${CONFIG_FILE_NAME}`, () => {
			const where = path === DOC_PATH ? configSection() : docSection(text, "Pi extension", path);
			const named = codeSpans(where).filter((s) => /agent(-dir>)?\/[\w.-]+\.json$/.test(s));
			if (!scanned(path, named, "config file name").length) return;
			for (const span of named) assert.equal(span.split("/").pop(), CONFIG_FILE_NAME, span);
		});
	}
});

describe("docs: telemetry reference", () => {
	it("the record table lists every TelemetryRecord type, and only real fields", () => {
		const table = tableWithHeader(docSection(DOC, "Telemetry"), "`type`");
		found(table, `${DOC_PATH} telemetry table`);
		assert.deepEqual(sorted(table.rows.map((r) => firstSpan(r[0]) ?? "")), sorted(Object.keys(TELEMETRY_FIELDS)), "record types");
		for (const row of table.rows) {
			const type = firstSpan(row[0]) as RecordType;
			const text = withoutParens(row[row.length - 1] ?? "");
			const nested = [...text.matchAll(/\{([^}]*)\}/g)].flatMap((m) => codeSpans(m[1] as string));
			const top = codeSpans(text.replace(/\{[^}]*\}/g, ""));
			for (const field of top) assert.ok(TELEMETRY_FIELDS[type].includes(field), `${type}: \`${field}\` is not a field of that record`);
			for (const field of nested) assert.ok(NESTED_FIELDS.has(field), `${type}: \`${field}\` is not a usage or prompt field`);
		}
	});
});

describe("docs: bash guard reference", () => {
	it("the basic programs list is BASIC_PROGRAMS, and the one it says is refused is not in it", () => {
		const basic = docSection(guardSection(), "Basic programs");
		const list = between(basic, "", " run with any arguments");
		found(list, `${DOC_PATH} basic programs list`);
		assert.deepEqual(sorted(codeSpans(list)), sorted(BASIC_PROGRAMS));
		const refused = between(basic, "run with any arguments.", " is refused");
		found(refused, `${DOC_PATH} basic program "is refused" sentence`);
		for (const program of codeSpans(refused)) assert.ok(!BASIC_PROGRAMS.includes(program), `${program} is documented as refused`);
	});

	it("the git rules are GIT_READ_ONLY, GIT_LIST_FORMS, GIT_DENIED_LONG and GIT_EXACT_OPTIONS", () => {
		const git = docSection(guardSection(), "git");
		/** The passage of the git rules between `start` and `end`; fails naming it when absent. */
		const part = (start: string, end: string | RegExp, what: string) => {
			const text = between(git, start, end);
			found(text, `${DOC_PATH} git rules, ${what}`);
			return text;
		};
		for (const option of codeSpans(part("The only global options accepted are", /\.\s/, "accepted global options"))) {
			const command = `git ${option.replace("<dir>", ".")} status`;
			assert.equal(checkPlanCommand(command, { mode: "allowlist", observe: [] }).allowed, true, command);
		}
		const table = tableWithHeader(git, "Subcommands", "Accepted forms");
		found(table, `${DOC_PATH} git subcommand table`);
		const [readOnly, ...listed] = table.rows;
		assert.deepEqual(sorted(codeSpans(readOnly?.[0] ?? "")), sorted(GIT_READ_ONLY), "read-only subcommands");
		assert.deepEqual(sorted(listed.flatMap((r) => codeSpans(r[0] ?? ""))), sorted(GIT_LIST_FORMS), "listing-form subcommands");
		const denied = part("options that write a file or run a program:", "and their abbreviations", "denied long options");
		assert.deepEqual(sorted(codeSpans(denied).map((s) => s.replace(/^--/, ""))), sorted(GIT_DENIED_LONG), "denied long options");
		const exact = part("except the real options", ";", "exact options");
		assert.deepEqual(sorted(codeSpans(exact).map((s) => s.replace(/^--/, ""))), sorted(GIT_EXACT_OPTIONS), "exact options");
	});

	it("the observe flag table is OBSERVE_FLAGS", () => {
		const table = tableWithHeader(docSection(DOC, "Observe commands"), "Flag", "Programs");
		found(table, `${DOC_PATH} observe flag table`);
		const documented = new Map<string, Set<string> | "any">();
		for (const [flagCell = "", programs = ""] of table.rows) {
			for (const flag of codeSpans(flagCell)) {
				if (programs.startsWith("every program")) {
					documented.set(flag, "any");
					for (const excluded of codeSpans(between(programs, "except", /\(|$/) ?? "")) {
						const verdict = checkPlanCommand(`${excluded} test ${flag}`, { mode: "allowlist", observe: [`${excluded} test`] });
						assert.equal(verdict.allowed, false, `${flag} is documented as refused after ${excluded}`);
					}
					continue;
				}
				const known = documented.get(flag);
				const set = known instanceof Set ? known : new Set<string>();
				for (const program of codeSpans(programs)) set.add(program);
				documented.set(flag, set);
			}
		}
		const actual = new Map(Object.entries(OBSERVE_FLAGS).map(([flag, programs]) => [flag, programs === "any" ? "any" : sorted(programs)]));
		const shown = new Map([...documented].map(([flag, programs]) => [flag, programs === "any" ? "any" : sorted(programs)]));
		assert.deepEqual(Object.fromEntries(shown), Object.fromEntries(actual));
	});
});

describe("docs: names shared with the code", () => {
	const registered = registrations();

	for (const [path, text] of DOCS) {
		it(`${path}: hand-off tool calls are written with their real parameter names`, () => {
			const calls = codeSpans(text).filter((s) => /^\w+\(\w+\)$/.test(s));
			if (!scanned(path, calls, "tool call examples").length) return;
			for (const call of calls) {
				const [, name, param] = call.match(/^(\w+)\((\w+)\)$/) as string[];
				const tool = registered.tools.find((x) => x.name === name);
				assert.ok(tool, `${call}: no tool named ${name} is registered`);
				assert.deepEqual(Object.keys(tool.parameters.properties), [param], call);
			}
		});

		it(`${path}: /plan-execute is written with its real subcommands`, () => {
			const uses = codeSpans(text).filter((s) => s.startsWith("/plan-execute"));
			if (!scanned(path, uses, "/plan-execute mentions").length) return;
			const [command] = registered.commands;
			assert.equal(command?.name, "plan-execute");
			for (const use of uses) {
				const subs = use.split(" ").slice(1).join(" ").split(/[| ]/).filter(Boolean);
				for (const sub of subs) assert.ok(command.completions.includes(sub), `${use}: ${sub} is not a subcommand`);
			}
		});

		it(`${path}: bracketed message headers are the ones the code sends`, () => {
			const headers = codeSpans(text).filter((s) => /^\[[a-z][a-z ]*\]$/.test(s));
			if (!scanned(path, headers, "message headers").length) return;
			for (const header of headers) assert.ok([HANDOFF_HEADER, REVIEW_HEADER, CHECKPOINT_HEADER].includes(header), header);
		});

		it(`${path}: Pi and Node versions match package.json`, () => {
			const pkg = JSON.parse(readFileSync(repo("package.json"), "utf8"));
			const pi = pkg.devDependencies["@earendil-works/pi-coding-agent"] as string;
			const node = (pkg.engines.node as string).match(/(\d+\.\d+)/)?.[1];
			for (const m of text.matchAll(/\bPi\W{0,3}(\d+\.\d+\.\d+)/g)) assert.equal(m[1], pi, `${path}: "${m[0]}"`);
			for (const m of text.matchAll(/\bNode\W{0,6}(\d+\.\d+)/g)) assert.equal(m[1], node, `${path}: "${m[0]}" (engines.node: ${pkg.engines.node})`);
		});

		it(`${path}: relative links to source files resolve`, () => {
			const base = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
			for (const m of text.matchAll(/\]\(([^)#\s]+)(#[^)]*)?\)/g)) {
				const target = m[1] as string;
				if (/^[a-z]+:/.test(target) || target.endsWith(".md") || target.endsWith("/")) continue;
				assert.ok(existsSync(join(repo(base), target)), `${path}: link to ${target}`);
			}
		});

		it(`${path}: a constant named "in [file]" is exported by that file`, async () => {
			const named = [...text.matchAll(/`([A-Za-z_]\w*)` in \[`([\w-]+\.ts)`\]\(([^)]+)\)/g)];
			if (!scanned(path, named, "constants named in source files").length) return;
			for (const [, name, , link] of named) {
				const base = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
				const module = (await import(join(repo(base), link as string))) as Record<string, unknown>;
				assert.ok((name as string) in module, `${name} is not exported by ${link}`);
			}
		});
	}

	it(`${DOC_PATH}: test files it names exist`, () => {
		const named = codeSpans(DOC).filter((s) => /^test\/[\w/.-]+\.ts$/.test(s));
		if (!scanned(DOC_PATH, named, "test file names").length) return;
		for (const file of named) assert.ok(existsSync(repo(`extensions/plan-execute/${file}`)), file);
	});
});
