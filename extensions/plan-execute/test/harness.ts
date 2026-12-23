/**
 * Lifecycle test harness: a real Pi AgentSession runtime (SDK) with this extension loaded from
 * its file path and a scripted faux provider (pi-ai's `fauxProvider`) standing in for the
 * models. No network, no credentials, no files outside a temporary directory.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AssistantMessage,
	createFauxCore,
	createProvider,
	fauxAssistantMessage,
	fauxProvider,
	getCurrentSystemPrompt,
	getCurrentTools,
	type JsonValue,
	type Model,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type ExtensionUIContext,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { TestHooks } from "./fixtures/test-hooks.ts";

export const EXTENSION_PATH = fileURLToPath(new URL("../index.ts", import.meta.url));
/** Test-only extension loaded before plan-execute; see fixtures/test-hooks.ts. */
export const HOOKS_PATH = fileURLToPath(new URL("./fixtures/test-hooks.ts", import.meta.url));
export const PLANNER = { provider: "faux", model: "planner-model" };
export const EXECUTOR = { provider: "faux", model: "executor-model" };

/** What the scripted model saw on one call. */
export interface Call {
	index: number;
	model: string;
	tools: string[];
	system: string;
	messages: TranscriptContext["messages"];
	/** Last non-system message in the request. */
	last: TranscriptContext["messages"][number] | undefined;
}

export type Step = (call: Call) => AssistantMessage | Promise<AssistantMessage>;

export interface HarnessOptions {
	config?: Record<string, unknown>;
	/** Extra env for the extension (PI_PLAN_EXECUTE_*). */
	env?: Record<string, string>;
	/** Model the session starts on. Default: the executor, to prove the planner switch. */
	startModel?: string;
	/** Persist the session to a file (for resume/fork tests). */
	persist?: boolean;
	/** Reuse an existing temp root (for resume). */
	root?: string;
	/** Open this session file instead of creating a new session. */
	openSession?: string;
	/** Initialise the work dir as a git repository. Default true. */
	git?: boolean;
	/** Test hooks installed before the session starts (see fixtures/test-hooks.ts). */
	hooks?: TestHooks;
	/** Extra Pi settings (for example `defaultTools`). */
	settings?: Record<string, unknown>;
	/** Pi's `excludeTools` session option: these tools are never registered. */
	excludeTools?: string[];
}

export interface Harness {
	root: string;
	work: string;
	telemetryPath: string;
	runtime: AgentSessionRuntime;
	calls: Call[];
	/** Number of `agent_start` events seen (low-level runs). */
	runs: () => number;
	events: string[];
	notifications: Array<{ message: string; type?: string }>;
	statuses: Array<string | undefined>;
	/** Texts the extension put in the editor (`ctx.ui.setEditorText`). */
	editorTexts: string[];
	extensionErrors: unknown[];
	/**
	 * Errors thrown by scripted steps (failed assertions included). Pi turns a provider exception
	 * into an assistant message with stopReason "error" and `prompt()` resolves, so these are
	 * checked by `verify()` in a shared afterEach hook, whatever the test awaited.
	 */
	stepErrors: unknown[];
	/** Throw the first step error or extension error, if any. */
	verify: () => void;
	script: (steps: Step[]) => void;
	pendingSteps: () => number;
	/** Prompt and wait until the extension writes a workflow-done entry (or timeout). */
	promptUntilDone: (text: string, timeoutMs?: number) => Promise<void>;
	waitForDone: (count: number, timeoutMs?: number) => Promise<void>;
	doneEntries: () => Array<{ reason: string; phase: string }>;
	telemetry: () => Array<Record<string, unknown>>;
	dispose: () => Promise<void>;
	rebind: () => Promise<void>;
	/** Install callbacks that run in an extension loaded before plan-execute. */
	setHooks: (hooks: TestHooks | undefined) => void;
}

const ENV_KEYS = [
	"PI_CODING_AGENT_DIR",
	"PI_PLAN_EXECUTE_CONFIG",
	"PI_PLAN_EXECUTE_ENABLED",
	"PI_PLAN_EXECUTE_PLANNER",
	"PI_PLAN_EXECUTE_EXECUTOR",
	"PI_PLAN_EXECUTE_BASH_GUARD",
	"PI_PLAN_EXECUTE_REVIEW",
	"PI_PLAN_EXECUTE_REVIEW_EVERY",
	"PI_PLAN_EXECUTE_TELEMETRY",
	"PI_PLAN_EXECUTE_PLAN_SEARCH_TOOLS",
	"PI_PLAN_EXECUTE_PLANNER_PROMPT",
	"PI_PLAN_EXECUTE_EXECUTOR_PROMPT",
	"PI_OFFLINE",
];

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	const root = options.root ?? mkdtempSync(join(tmpdir(), "pi-plan-execute-test-"));
	const agentDir = join(root, "agent");
	const work = join(root, "work");
	const sessionDir = join(root, "sessions");
	const telemetryPath = join(root, "telemetry.jsonl");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(work, { recursive: true });
	if (options.git !== false && !existsSync(join(work, ".git"))) {
		execFileSync("git", ["init", "-q"], { cwd: work });
		writeFileSync(join(work, "README.md"), "fixture\n");
		execFileSync("git", ["add", "."], { cwd: work });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init"], { cwd: work });
	}
	const config = options.config ?? {
		planner: { ...PLANNER, thinking: "high" },
		executor: { ...EXECUTOR, thinking: "low" },
		telemetryPath,
	};
	writeFileSync(join(agentDir, "plan-execute.json"), JSON.stringify(config, null, 2));

	for (const key of ENV_KEYS) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
	for (const [k, v] of Object.entries(options.env ?? {})) process.env[k] = v;

	setHooks(options.hooks);
	const calls: Call[] = [];
	const stepErrors: unknown[] = [];
	let steps: Step[] = [];
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{ id: PLANNER.model, name: "Planner (faux)", reasoning: true },
			{ id: EXECUTOR.model, name: "Executor (faux)", reasoning: true },
		],
		tokensPerSecond: 0,
	});
	const respond = async (context: TranscriptContext, model: Model<string>): Promise<AssistantMessage> => {
		const nonSystem = context.messages.filter((m) => m.role !== "system");
		const call: Call = {
			index: calls.length,
			model: model.id,
			tools: getCurrentTools(context.messages).map((t) => t.name),
			system: getCurrentSystemPrompt(context.messages) ?? "",
			messages: context.messages,
			last: nonSystem[nonSystem.length - 1],
		};
		calls.push(call);
		const step = steps.shift();
		try {
			if (!step) throw new Error(`Unscripted model call #${call.index} on ${model.id}`);
			return await step(call);
		} catch (error) {
			stepErrors.push(error);
			throw error;
		}
	};
	// One factory per call; the queue is refilled so every request goes through `respond`.
	const refill = () =>
		faux.setResponses(
			Array.from({ length: 64 }, () => (context: TranscriptContext, _o: unknown, _s: unknown, model: Model<string>) => respond(context, model)),
		);
	refill();

	// A provider whose models exist but which never has credentials.
	const noKey = createFauxCore({ provider: "nokey", models: [{ id: "locked-model" }] });
	const noKeyProvider = createProvider({
		id: "nokey",
		auth: { apiKey: { name: "No key", resolve: async () => undefined } },
		models: noKey.models,
		api: { stream: noKey.stream, streamSimple: noKey.streamSimple },
	});

	const events: string[] = [];
	let runCount = 0;
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false },
		...options.settings,
	});

	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			resourceLoaderOptions: {
				additionalExtensionPaths: [HOOKS_PATH, EXTENSION_PATH],
				extensionFactories: [
					(pi) => {
						pi.registerProvider(faux.provider);
						pi.registerProvider(noKeyProvider);
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			},
		});
		const loadErrors = services.resourceLoader.getExtensions().errors;
		if (loadErrors.length > 0) throw new Error(`Extension load errors: ${JSON.stringify(loadErrors)}`);
		const startModel = faux.getModel(options.startModel ?? EXECUTOR.model);
		return {
			...(await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				model: options.openSession ? undefined : startModel,
				thinkingLevel: "off",
				...(options.excludeTools ? { excludeTools: options.excludeTools } : {}),
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};

	const sessionManager = options.openSession
		? SessionManager.open(options.openSession, sessionDir)
		: options.persist
			? SessionManager.create(work, sessionDir)
			: SessionManager.inMemory(work);
	const runtime = await createAgentSessionRuntime(createRuntime, { cwd: work, agentDir, sessionManager });

	let unsubscribe: (() => void) | undefined;
	const notifications: Array<{ message: string; type?: string }> = [];
	const statuses: Array<string | undefined> = [];
	const editorTexts: string[] = [];
	let editorText = "";
	const extensionErrors: unknown[] = [];
	// Minimal UI: records notify/setStatus; every other UI method is a no-op.
	const noop = () => undefined;
	const uiMethods = [
		"addAutocompleteProvider",
		"confirm",
		"custom",
		"editor",
		"getAllThemes",
		"getEditorComponent",
		"getTheme",
		"getToolsExpanded",
		"input",
		"onTerminalInput",
		"pasteToEditor",
		"select",
		"setEditorComponent",
		"setFooter",
		"setHeader",
		"setHiddenThinkingLabel",
		"setTheme",
		"setTitle",
		"setToolsExpanded",
		"setWidget",
		"setWorkingIndicator",
		"setWorkingMessage",
		"setWorkingVisible",
	];
	const uiContext = Object.fromEntries(uiMethods.map((name) => [name, noop])) as unknown as ExtensionUIContext;
	Object.assign(uiContext, {
		notify: (message: string, type?: string) => notifications.push({ message, type }),
		setStatus: (_key: string, text: string | undefined) => statuses.push(text),
		getEditorText: () => editorText,
		setEditorText: (text: string) => {
			editorText = text;
			editorTexts.push(text);
		},
	});
	const rebind = async () => {
		unsubscribe?.();
		const session = runtime.session;
		await session.bindExtensions({ uiContext, mode: "rpc", onError: (e) => extensionErrors.push(e) });
		unsubscribe = session.subscribe((event) => {
			events.push(event.type);
			if (event.type === "agent_start") runCount++;
		});
	};
	// Registering a provider makes Pi refresh credential availability in the background; wait for
	// it before session_start, so tests do not depend on that timing (the extension also retries).
	const readyBy = Date.now() + 5_000;
	while (!runtime.session.modelRuntime.hasConfiguredAuth("faux")) {
		if (Date.now() > readyBy) throw new Error("faux provider credentials never became available");
		await new Promise((r) => setTimeout(r, 5));
	}
	await rebind();

	const doneEntries = () =>
		runtime.session.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom" && e.customType === "plan-execute-done")
			.map((e) => (e as { data: { reason: string; phase: string } }).data);

	const waitForDone = async (count: number, timeoutMs = 10_000) => {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			if (stepErrors.length > 0) throw stepErrors[0];
			if (doneEntries().length >= count && runtime.session.isIdle) return;
			await new Promise((r) => setTimeout(r, 10));
		}
		throw new Error(
			`Timed out waiting for workflow-done #${count}; have ${doneEntries().length}; calls=${calls
				.map((c) => c.model)
				.join(",")}; events=${events.slice(-30).join(",")}`,
		);
	};

	return {
		root,
		work,
		telemetryPath,
		runtime,
		calls,
		runs: () => runCount,
		events,
		notifications,
		statuses,
		editorTexts,
		extensionErrors,
		stepErrors,
		verify: () => {
			if (stepErrors.length > 0) throw stepErrors[0];
			if (extensionErrors.length > 0) throw new Error(`Extension errors: ${JSON.stringify(extensionErrors)}`);
		},
		script: (s) => {
			steps = [...s];
			refill();
		},
		pendingSteps: () => steps.length,
		promptUntilDone: async (text, timeoutMs) => {
			const before = doneEntries().length;
			await runtime.session.prompt(text);
			await waitForDone(before + 1, timeoutMs);
			if (stepErrors.length > 0) throw stepErrors[0];
			if (extensionErrors.length > 0) throw new Error(`Extension errors: ${JSON.stringify(extensionErrors)}`);
		},
		waitForDone,
		doneEntries,
		telemetry: () =>
			existsSync(telemetryPath)
				? readFileSync(telemetryPath, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((l) => JSON.parse(l))
				: [],
		dispose: async () => {
			setHooks(undefined);
			unsubscribe?.();
			await runtime.dispose();
		},
		rebind,
		setHooks,
	};
}

function setHooks(hooks: TestHooks | undefined): void {
	(globalThis as { __planExecuteTestHooks?: TestHooks }).__planExecuteTestHooks = hooks;
}

/**
 * A provider registered while the session runs (from a session_start hook), whose credential check
 * takes a moment: right after registration Pi's credential snapshot does not list it yet.
 */
export const LATE = { provider: "late", model: "late-model" };
export function lateProvider() {
	const core = createFauxCore({ provider: LATE.provider, models: [{ id: LATE.model }] });
	return createProvider({
		id: LATE.provider,
		auth: {
			apiKey: {
				name: "Late",
				resolve: async () => {
					await new Promise((r) => setTimeout(r, 50));
					return { auth: {} };
				},
			},
		},
		models: core.models,
		api: { stream: core.stream, streamSimple: core.streamSimple },
	});
}

export function cleanup(root: string): void {
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

let callCounter = 0;
export function toolCall(name: string, args: Record<string, JsonValue>): ToolCall {
	return { type: "toolCall", id: `call_${++callCounter}`, name, arguments: args };
}

export function reply(content: Parameters<typeof fauxAssistantMessage>[0]): AssistantMessage {
	const message = fauxAssistantMessage(content);
	const hasTools = Array.isArray(content) ? content.some((b) => b.type === "toolCall") : typeof content === "object" && content.type === "toolCall";
	return { ...message, stopReason: hasTools ? "toolUse" : "stop" };
}

/** Text of a transcript message (string or text blocks). */
export function textOf(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : "")).join("\n");
	}
	return "";
}
