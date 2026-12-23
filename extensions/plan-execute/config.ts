/**
 * Configuration: a JSON file in Pi's agent directory, overridable by environment variables
 * and CLI flags. No model ids live in source; they come from the user's configuration.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { observeEntryWords } from "./guard.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface RoleConfig {
	provider: string;
	model: string;
	thinking?: ThinkingLevel;
}

export const BASH_GUARD_MODES = Object.freeze(["allowlist", "off"] as const);
export type BashGuardMode = (typeof BASH_GUARD_MODES)[number];

/**
 * When the planner reviews the executor's work: `never`; `stuck`, when the executor hands back;
 * `final`, as `stuck` and once more when the executor says the plan is done. A user message during
 * execution always goes to the planner.
 */
export const REVIEW_MODES = Object.freeze(["never", "stuck", "final"] as const);
export type ReviewMode = (typeof REVIEW_MODES)[number];

export interface PlanExecuteConfig {
	enabled: boolean;
	planner?: RoleConfig;
	executor?: RoleConfig;
	bashGuard: BashGuardMode;
	/**
	 * Command prefixes the planner may run (project test, type-check and lint commands). They run
	 * project code. A configured list replaces the default one.
	 */
	observeCommands: string[];
	/** Extra tools to disable while planning, on top of the built-in `write` and `edit`. */
	planDisabledTools: string[];
	/**
	 * While planning, activate Pi's read-only built-in tools `grep`, `find` and `ls` (those that
	 * are registered and not already active); executing drops them again.
	 */
	planSearchTools: boolean;
	review: ReviewMode;
	/** Steer the executor to hand back after this many tool calls; 0 disables. Off when `review` is `never`. */
	reviewEveryToolCalls: number;
	/** JSONL telemetry file; unset disables telemetry. */
	telemetryPath?: string;
	/** File whose text replaces the built-in planner prompt section. */
	plannerPromptPath?: string;
	/** File whose text replaces the built-in executor prompt section. */
	executorPromptPath?: string;
}

/** A prompt section read from `plannerPromptPath` / `executorPromptPath`. */
export interface PromptOverride {
	text: string;
}

export interface PromptOverrides {
	planner?: PromptOverride;
	executor?: PromptOverride;
}

export const CONFIG_FILE_NAME = "plan-execute.json";

/**
 * Default `observeCommands`: common test, type-check and lint commands that run what the project
 * already has (its package scripts, Node's test runner, and the Python, Rust, Go and make
 * commands), in forms that do not write in normal use (no builds). No `npx` and no bare
 * JavaScript tool such as `tsc`: those tools are normally installed in the project, so the bare
 * name runs whatever is first on PATH instead, and npx can reach npm's install routine and run a
 * global binary. Test runners still write their own caches.
 */
export const DEFAULT_OBSERVE_COMMANDS: readonly string[] = [
	"npm test",
	"npm run test",
	"npm run check",
	"npm run lint",
	"npm run typecheck",
	"pnpm test",
	"pnpm run test",
	"pnpm run lint",
	"pnpm run typecheck",
	"yarn test",
	"yarn lint",
	"yarn typecheck",
	"node --test",
	"pytest",
	"python -m pytest",
	"python3 -m pytest",
	"ruff check",
	"mypy",
	"cargo test",
	"cargo check",
	"cargo clippy",
	"go test",
	"go vet",
	"make test",
	"make check",
	"make lint",
];
export const ALWAYS_PLAN_DISABLED = ["write", "edit"] as const;
/** Pi's read-only built-in tools that are registered but inactive by default (Pi 1.7.0). */
export const PLAN_SEARCH_TOOLS = ["grep", "find", "ls"] as const;

export const ENV = {
	config: "PI_PLAN_EXECUTE_CONFIG",
	enabled: "PI_PLAN_EXECUTE_ENABLED",
	planner: "PI_PLAN_EXECUTE_PLANNER",
	executor: "PI_PLAN_EXECUTE_EXECUTOR",
	bashGuard: "PI_PLAN_EXECUTE_BASH_GUARD",
	review: "PI_PLAN_EXECUTE_REVIEW",
	reviewEvery: "PI_PLAN_EXECUTE_REVIEW_EVERY",
	telemetry: "PI_PLAN_EXECUTE_TELEMETRY",
	planSearchTools: "PI_PLAN_EXECUTE_PLAN_SEARCH_TOOLS",
	plannerPrompt: "PI_PLAN_EXECUTE_PLANNER_PROMPT",
	executorPrompt: "PI_PLAN_EXECUTE_EXECUTOR_PROMPT",
} as const;

export const FLAGS = {
	config: "plan-execute-config",
	telemetry: "plan-execute-telemetry",
} as const;

export function defaultConfig(): PlanExecuteConfig {
	return {
		enabled: true,
		bashGuard: "off",
		observeCommands: [...DEFAULT_OBSERVE_COMMANDS],
		planDisabledTools: [],
		planSearchTools: true,
		review: "stuck",
		reviewEveryToolCalls: 0,
	};
}

export interface LoadConfigInput {
	agentDir: string;
	env: Record<string, string | undefined>;
	flags?: { config?: string; telemetry?: string };
	readFile?: (path: string) => string | undefined;
}

export interface LoadedConfig {
	config: PlanExecuteConfig;
	/** File that was read, if any. */
	source?: string;
	/** Prompt sections read from the configured prompt files; a role without one uses the built-in. */
	prompts: PromptOverrides;
	errors: string[];
}

function defaultReadFile(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export function loadConfig(input: LoadConfigInput): LoadedConfig {
	const errors: string[] = [];
	const readFile = input.readFile ?? defaultReadFile;
	const explicit = input.flags?.config || input.env[ENV.config];
	const path = explicit || join(input.agentDir, CONFIG_FILE_NAME);
	let config = defaultConfig();
	let source: string | undefined;

	let raw: string | undefined;
	try {
		raw = readFile(path);
	} catch (error) {
		errors.push(`Cannot read ${path}: ${(error as Error).message}`);
	}
	if (raw === undefined && explicit) errors.push(`Config file not found: ${path}`);
	if (raw !== undefined) {
		source = path;
		try {
			config = mergeFileConfig(config, JSON.parse(raw), errors);
		} catch (error) {
			errors.push(`Invalid JSON in ${path}: ${(error as Error).message}`);
		}
		// A relative prompt path in the file is relative to the file.
		for (const key of PROMPT_PATH_KEYS) {
			const value = config[key];
			if (value) config[key] = resolve(dirname(path), value);
		}
	}

	config = applyEnv(config, input.env, errors);
	if (config.review === "never" && config.reviewEveryToolCalls > 0) {
		errors.push('`reviewEveryToolCalls` is ignored: `review` is "never".');
		config.reviewEveryToolCalls = 0;
	}
	const telemetry = input.flags?.telemetry;
	if (telemetry) config.telemetryPath = telemetry;
	const prompts: PromptOverrides = {};
	for (const [role, key] of [
		["planner", "plannerPromptPath"],
		["executor", "executorPromptPath"],
	] as const) {
		const file = config[key];
		if (!file) continue;
		const override = readPromptFile(file, key, readFile, errors);
		if (override) prompts[role] = override;
	}
	return { config, source, prompts, errors };
}

const PROMPT_PATH_KEYS = ["plannerPromptPath", "executorPromptPath"] as const;

/** Read one prompt file; a missing, unreadable or empty file is an error and the built-in prompt stays. */
function readPromptFile(
	file: string,
	key: string,
	readFile: (path: string) => string | undefined,
	errors: string[],
): PromptOverride | undefined {
	let text: string | undefined;
	try {
		text = readFile(file);
	} catch (error) {
		errors.push(`\`${key}\`: cannot read ${file}: ${(error as Error).message}; using the built-in prompt.`);
		return undefined;
	}
	if (text === undefined) {
		errors.push(`\`${key}\`: file not found: ${file}; using the built-in prompt.`);
		return undefined;
	}
	if (!text.trim()) {
		errors.push(`\`${key}\`: ${file} is empty; using the built-in prompt.`);
		return undefined;
	}
	return { text: text.trim() };
}

function mergeFileConfig(base: PlanExecuteConfig, value: unknown, errors: string[]): PlanExecuteConfig {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		errors.push("Config must be a JSON object.");
		return base;
	}
	const v = value as Record<string, unknown>;
	const out: PlanExecuteConfig = { ...base };
	for (const key of ["enabled", "planSearchTools"] as const) {
		if (v[key] === undefined) continue;
		if (typeof v[key] === "boolean") out[key] = v[key];
		else errors.push(`\`${key}\` must be a boolean.`);
	}
	for (const role of ["planner", "executor"] as const) {
		if (v[role] === undefined) continue;
		const parsed = parseRole(v[role], role, errors);
		if (parsed) out[role] = parsed;
	}
	if (v.bashGuard !== undefined) {
		if (v.bashGuard === "allowlist" || v.bashGuard === "off") out.bashGuard = v.bashGuard;
		else errors.push('`bashGuard` must be "allowlist" or "off".');
	}
	for (const key of ["observeCommands", "planDisabledTools"] as const) {
		if (v[key] === undefined) continue;
		if (Array.isArray(v[key]) && (v[key] as unknown[]).every((s) => typeof s === "string")) {
			out[key] = [...(v[key] as string[])];
		} else errors.push(`\`${key}\` must be an array of strings.`);
	}
	// Observe entries are split like the commands the planner submits; one that can never match
	// (not a single simple command, an unquoted glob, a leading assignment) is reported and dropped.
	out.observeCommands = out.observeCommands.filter((entry) => {
		const parsed = observeEntryWords(entry);
		if (!parsed.ok) errors.push(`\`observeCommands\` entry ${JSON.stringify(entry)} is ignored: ${parsed.reason}`);
		return parsed.ok;
	});
	if (v.review !== undefined) {
		if (isReviewMode(v.review)) out.review = v.review;
		else errors.push(`\`review\` must be one of ${REVIEW_MODES.join(", ")}.`);
	}
	if (v.reviewEveryToolCalls !== undefined) {
		const n = v.reviewEveryToolCalls;
		if (typeof n === "number" && Number.isInteger(n) && n >= 0) out.reviewEveryToolCalls = n;
		else errors.push("`reviewEveryToolCalls` must be a non-negative integer.");
	}
	for (const key of ["telemetryPath", ...PROMPT_PATH_KEYS] as const) {
		if (v[key] === undefined) continue;
		if (typeof v[key] === "string") out[key] = (v[key] as string) || undefined;
		else errors.push(`\`${key}\` must be a string.`);
	}
	return out;
}

function parseRole(value: unknown, role: string, errors: string[]): RoleConfig | undefined {
	if (!value || typeof value !== "object") {
		errors.push(`\`${role}\` must be an object with provider and model.`);
		return undefined;
	}
	const v = value as Record<string, unknown>;
	if (typeof v.provider !== "string" || !v.provider || typeof v.model !== "string" || !v.model) {
		errors.push(`\`${role}\` needs non-empty string \`provider\` and \`model\`.`);
		return undefined;
	}
	const out: RoleConfig = { provider: v.provider, model: v.model };
	if (v.thinking !== undefined) {
		if (isThinkingLevel(v.thinking)) out.thinking = v.thinking;
		else errors.push(`\`${role}.thinking\` must be one of ${THINKING_LEVELS.join(", ")}.`);
	}
	return out;
}

function isReviewMode(value: unknown): value is ReviewMode {
	return typeof value === "string" && (REVIEW_MODES as readonly string[]).includes(value);
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** Parse `provider/model[:thinking]`. The model id may itself contain `/` or `:`. */
export function parseModelRef(ref: string): RoleConfig | undefined {
	const trimmed = ref.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return undefined;
	const provider = trimmed.slice(0, slash);
	let model = trimmed.slice(slash + 1);
	let thinking: ThinkingLevel | undefined;
	const colon = model.lastIndexOf(":");
	if (colon > 0 && isThinkingLevel(model.slice(colon + 1))) {
		thinking = model.slice(colon + 1) as ThinkingLevel;
		model = model.slice(0, colon);
	}
	return thinking ? { provider, model, thinking } : { provider, model };
}

function applyEnv(base: PlanExecuteConfig, env: Record<string, string | undefined>, errors: string[]): PlanExecuteConfig {
	const out: PlanExecuteConfig = { ...base };
	for (const key of ["enabled", "planSearchTools"] as const) {
		const value = env[ENV[key]];
		if (value === undefined || value === "") continue;
		if (/^(1|true|on|yes)$/i.test(value)) out[key] = true;
		else if (/^(0|false|off|no)$/i.test(value)) out[key] = false;
		else errors.push(`${ENV[key]} must be 1/0, true/false, on/off.`);
	}
	for (const [role, key] of [
		["planner", ENV.planner],
		["executor", ENV.executor],
	] as const) {
		const ref = env[key];
		if (!ref) continue;
		const parsed = parseModelRef(ref);
		if (parsed) out[role] = parsed;
		else errors.push(`${key} must look like provider/model or provider/model:thinking.`);
	}
	const guard = env[ENV.bashGuard];
	if (guard) {
		if (guard === "allowlist" || guard === "off") out.bashGuard = guard;
		else errors.push(`${ENV.bashGuard} must be "allowlist" or "off".`);
	}
	const review = env[ENV.review];
	if (review) {
		if (isReviewMode(review)) out.review = review;
		else errors.push(`${ENV.review} must be one of ${REVIEW_MODES.join(", ")}.`);
	}
	const every = env[ENV.reviewEvery];
	if (every) {
		const n = Number(every);
		if (Number.isInteger(n) && n >= 0) out.reviewEveryToolCalls = n;
		else errors.push(`${ENV.reviewEvery} must be a non-negative integer.`);
	}
	const telemetry = env[ENV.telemetry];
	if (telemetry) out.telemetryPath = telemetry;
	const plannerPrompt = env[ENV.plannerPrompt];
	if (plannerPrompt) out.plannerPromptPath = resolve(plannerPrompt);
	const executorPrompt = env[ENV.executorPrompt];
	if (executorPrompt) out.executorPromptPath = resolve(executorPrompt);
	return out;
}

/** Tools to remove while planning: the built-in writers plus the configured extras. */
export function planDisabledTools(config: PlanExecuteConfig): string[] {
	return [...new Set([...ALWAYS_PLAN_DISABLED, ...config.planDisabledTools])];
}
