/**
 * plan-execute: a planner model and an executor model take turns in one Pi conversation.
 *
 * This file is the thin adapter between Pi's extension API and the pure state machine in
 * state.ts. See docs/pi-extension.md for behaviour and configuration.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	FLAGS,
	loadConfig,
	PLAN_SEARCH_TOOLS,
	type PlanExecuteConfig,
	type PromptOverrides,
	planDisabledTools,
	type ReviewMode,
	type RoleConfig,
} from "./config.ts";
import { type Fingerprint, workspaceFingerprint } from "./fingerprint.ts";
import { checkPlanCommand } from "./guard.ts";
import { CHECKPOINT_TEXT, handoffMessage, planParameterDescription, PROMPT_SECTION, reviewMessage, rolePrompts } from "./prompts.ts";
import {
	abortFailedRun,
	abortStaleRun,
	acceptPlan,
	acceptReviewRequest,
	afterSettle,
	batchViolation,
	beginDispatch,
	CHECKPOINT_MESSAGE_TYPE,
	checkTransitionStart,
	classifyRunStart,
	checkpointRefusal,
	countExecutorToolCall,
	DONE_ENTRY_TYPE,
	dropPending,
	enterRun,
	HANDOFF_MESSAGE_TYPE,
	type ImageAttachment,
	initialState,
	onSettled,
	onUserInput,
	type PendingTransition,
	type Phase,
	PLAN_TOOL,
	noteAssistantMessage,
	queueFinalReview,
	restoreFromBranch,
	REVIEW_MESSAGE_TYPE,
	REVIEW_TOOL,
	type RunTrigger,
	STATE_ENTRY_TYPE,
	type State,
	targetPhase,
	type ToolLedger,
	toolsForPhase,
	toolsWhenOff,
	toPersisted,
} from "./state.ts";
import { Telemetry, usageFrom } from "./telemetry.ts";

const STATUS_KEY = "plan-execute";

type ApplyResult = { ok: true } | { ok: false; error: string };

export default function planExecute(pi: ExtensionAPI): void {
	let config: PlanExecuteConfig = loadConfig({ agentDir: getAgentDir(), env: process.env }).config;
	let configSource: string | undefined;
	/** Prompt sections read from the configured prompt files (`plannerPromptPath`, `executorPromptPath`). */
	let promptOverrides: PromptOverrides = {};
	let state: State = initialState(false);
	/** Tools planning removed and added, so leaving the plan phase restores the user's set exactly. */
	let ledger: ToolLedger = { removed: [], added: [] };
	/** Names of the tool calls in the latest assistant message (the batch being executed). */
	let currentBatch: string[] = [];
	/** Fingerprint taken when the current planning turn started. */
	let planStartFingerprint: Fingerprint | undefined;
	let fingerprintTaken = false;
	const telemetry = new Telemetry();
	let telemetryErrorShown = false;

	pi.registerFlag(FLAGS.config, {
		description: "plan-execute: path to the JSON config file (default: <agent-dir>/plan-execute.json)",
		type: "string",
	});
	pi.registerFlag(FLAGS.telemetry, {
		description: "plan-execute: append JSONL telemetry to this file",
		type: "string",
	});

	// -------------------------------------------------------------------------
	// Helpers
	// -------------------------------------------------------------------------

	function rolesConfigured(): boolean {
		return config.planner !== undefined && config.executor !== undefined;
	}

	function roleFor(phase: Phase): RoleConfig | undefined {
		return phase === "plan" ? config.planner : config.executor;
	}

	function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
		if (ctx.hasUI) ctx.ui.notify(`plan-execute: ${message}`, type);
		else if (type !== "info") console.error(`plan-execute: ${message}`);
	}

	function record(ctx: ExtensionContext, rec: Parameters<Telemetry["write"]>[0]): void {
		try {
			telemetry.write(rec);
		} catch (error) {
			if (!telemetryErrorShown) {
				telemetryErrorShown = true;
				notify(ctx, `cannot write telemetry: ${(error as Error).message}`, "warning");
			}
		}
	}

	function persist(): void {
		pi.appendEntry(STATE_ENTRY_TYPE, toPersisted(state, ledger));
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		if (!state.enabled) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const label = state.phase === "execute" ? "execute" : state.planKind === "review" ? "review" : "plan";
		const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
		ctx.ui.setStatus(STATUS_KEY, `${label} · ${model}`);
	}

	function activeModel(ctx: ExtensionContext): string {
		return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
	}

	/**
	 * Select the model and thinking level of `phase`. Tools and the prompt section are set
	 * separately (`applyTools`, before_agent_start) so they follow the phase whatever happens here.
	 */
	async function selectModel(phase: Phase, ctx: ExtensionContext): Promise<ApplyResult> {
		const name = phase === "plan" ? "planner" : "executor";
		const role = roleFor(phase);
		if (!role) return { ok: false, error: `no ${name} configured` };
		const label = `${name} model ${role.provider}/${role.model}`;
		const model = ctx.modelRegistry.find(role.provider, role.model);
		if (!model) return { ok: false, error: `${label} cannot be selected (not in Pi's model registry)` };
		const current = ctx.model;
		if (!current || current.provider !== model.provider || current.id !== model.id) {
			let switched: boolean;
			try {
				switched = await pi.setModel(model);
				if (!switched) {
					// `setModel` answers from Pi's credential snapshot, which registering a provider
					// (from an extension, for example) refreshes in the background. Refresh this provider
					// now, without network, and retry once before treating the model as unavailable.
					try {
						await ctx.modelRegistry.refresh({ providers: [model.provider], allowNetwork: false });
					} catch {
						// The retry below reports the outcome.
					}
					switched = await pi.setModel(ctx.modelRegistry.find(role.provider, role.model) ?? model);
				}
			} catch (error) {
				return { ok: false, error: `${label} cannot be selected (${(error as Error).message})` };
			}
			if (!switched) return { ok: false, error: `${label} cannot be selected (no credentials for ${role.provider})` };
		}
		if (role.thinking) pi.setThinkingLevel(role.thinking);
		return { ok: true };
	}

	/**
	 * Pi's read-only built-in tools to activate while planning: `grep`, `find` and `ls` when they
	 * are registered as Pi's own (an extension tool of the same name is left alone) and not hidden.
	 * `--tools` / `--exclude-tools` can leave one unregistered; it is then not offered.
	 */
	function planSearchTools(): string[] {
		if (!config.planSearchTools) return [];
		const registered = new Set(
			pi
				.getAllTools()
				.filter((tool) => tool.sourceInfo.source === "builtin" && tool.exposure !== "hidden")
				.map((tool) => tool.name),
		);
		return PLAN_SEARCH_TOOLS.filter((name) => registered.has(name));
	}

	/** Set the tool loadout of `phase` from the current one. */
	function applyTools(phase: Phase): void {
		const tools = toolsForPhase(phase, pi.getActiveTools(), ledger, planDisabledTools(config), planSearchTools(), config.review !== "never");
		pi.setActiveTools(tools.active);
		ledger = { removed: tools.removed, added: tools.added };
	}

	function turnToolsOff(): void {
		pi.setActiveTools(toolsWhenOff(pi.getActiveTools(), ledger));
		ledger = { removed: [], added: [] };
	}

	function currentPrompts(): ReturnType<typeof rolePrompts> {
		return rolePrompts({ bashGuard: config.bashGuard, review: config.review, overrides: promptOverrides });
	}

	function promptFor(phase: Phase): string {
		const prompts = currentPrompts();
		return phase === "execute" ? prompts.executor.text : prompts.planner.text;
	}

	/** The planner cannot be selected for a planning run: plan anyway on the active model, visibly. */
	function warnPlannerFallback(ctx: ExtensionContext, error: string, transitionId: number): void {
		notify(ctx, `${error}; planning on ${activeModel(ctx)} instead.`, "warning");
		record(ctx, { type: "transition_failed", transitionId, to: "plan", error });
	}

	async function fingerprint(ctx: ExtensionContext): Promise<Fingerprint | undefined> {
		return workspaceFingerprint((cmd, args, opts) => pi.exec(cmd, args, opts), ctx.cwd);
	}

	async function recordPlanStart(ctx: ExtensionContext): Promise<void> {
		planStartFingerprint = await fingerprint(ctx);
		fingerprintTaken = true;
		record(ctx, {
			type: "plan_fingerprint",
			transitionId: state.transitionId,
			planKind: state.planKind,
			at: "start",
			hash: planStartFingerprint?.hash,
			statusLines: planStartFingerprint?.statusLines,
		});
	}

	async function recordPlanEnd(ctx: ExtensionContext): Promise<void> {
		if (!fingerprintTaken) return;
		fingerprintTaken = false;
		const end = await fingerprint(ctx);
		const changed = planStartFingerprint && end ? planStartFingerprint.hash !== end.hash : undefined;
		record(ctx, {
			type: "plan_fingerprint",
			transitionId: state.transitionId,
			planKind: state.planKind,
			at: "end",
			hash: end?.hash,
			statusLines: end?.statusLines,
			changed,
		});
		if (changed) notify(ctx, "the workspace changed while planning (planning is meant to be read-only).", "warning");
	}

	/** User text held back for a review turn that has not started yet. */
	function heldUserText(s: State): { texts: string[]; images: number } {
		const transition = s.pending?.to === "review" ? s.pending : s.inFlight?.transition.to === "review" ? s.inFlight.transition : undefined;
		return { texts: transition?.userText ?? [], images: transition?.userImages.length ?? 0 };
	}

	/**
	 * A held message will not reach the planner (the user aborted, or the hand-off was dropped):
	 * say so, quote it, and put it back in the editor when there is one. Returns false when nothing
	 * was held.
	 */
	function returnHeldInput(ctx: ExtensionContext, held: { texts: string[]; images: number }, why: string): boolean {
		if (held.texts.length === 0 && held.images === 0) return false;
		// Image-only messages hold an empty text; leave those out so no blank lines are joined in.
		const text = held.texts.filter((t) => t.trim() !== "").join("\n\n");
		let restored = false;
		if (ctx.hasUI && text) {
			try {
				const current = ctx.ui.getEditorText();
				ctx.ui.setEditorText(current ? `${text}\n\n${current}` : text);
				restored = true;
			} catch {
				// Some hosts have no editor; the notice below still quotes the message.
			}
		}
		const count = `${held.images} image${held.images === 1 ? "" : "s"}`;
		const where = restored ? " It is back in the editor." : "";
		const message = text
			? `your message was not delivered to the planner${held.images > 0 ? ` (with ${count}, not restored)` : ""}: "${text}".${where}`
			: `your message (${count}, no text) was not delivered to the planner; images are not restored.`;
		notify(ctx, `${why}; ${message}`, "warning");
		return true;
	}

	function writeDone(ctx: ExtensionContext, reason: "completed" | "aborted" | "switch_failed"): void {
		const data = { reason, phase: state.phase, transitionId: state.transitionId, enabled: state.enabled, ts: Date.now() };
		pi.appendEntry(DONE_ENTRY_TYPE, data);
		record(ctx, { type: "workflow_done", enabled: true, reason, phase: state.phase, transitionId: state.transitionId });
	}

	function reload(ctx: ExtensionContext): void {
		const flagConfig = pi.getFlag(FLAGS.config);
		const flagTelemetry = pi.getFlag(FLAGS.telemetry);
		const loaded = loadConfig({
			agentDir: getAgentDir(),
			env: process.env,
			flags: {
				config: typeof flagConfig === "string" ? flagConfig : undefined,
				telemetry: typeof flagTelemetry === "string" ? flagTelemetry : undefined,
			},
		});
		config = loaded.config;
		configSource = loaded.source;
		promptOverrides = loaded.prompts;
		if (config.review !== registeredReview) {
			registeredReview = config.review;
			registerPlanTool(registeredReview);
		}
		for (const error of loaded.errors) notify(ctx, error, "warning");
		telemetry.configure(config.telemetryPath, ctx.sessionManager.getSessionId());
		telemetryErrorShown = false;
		if (telemetry.enabled) {
			// Which prompt sections are in use: a flag and a hash per role, never a path or the text.
			const prompts = currentPrompts();
			record(ctx, {
				type: "session_config",
				enabled: config.enabled,
				bashGuard: config.bashGuard,
				review: config.review,
				plannerPrompt: { custom: prompts.planner.custom, hash: prompts.planner.hash },
				executorPrompt: { custom: prompts.executor.custom, hash: prompts.executor.hash },
			});
		}
	}

	async function restore(ctx: ExtensionContext): Promise<void> {
		const restored = restoreFromBranch(ctx.sessionManager.getBranch(), config.enabled && rolesConfigured());
		state = restored.state;
		ledger = restored.tools;
		currentBatch = [];
		fingerprintTaken = false;
		if (state.enabled && !rolesConfigured()) {
			state = { ...state, enabled: false };
			// Stay quiet when nothing is configured at all (package installed but not set up).
			if (configSource || config.planner || config.executor) {
				notify(ctx, "planner and executor must both be configured; staying off. See docs/pi-extension.md.", "warning");
			}
		}
		if (!state.enabled) {
			const active = pi.getActiveTools();
			if (active.includes(PLAN_TOOL) || active.includes(REVIEW_TOOL) || ledger.removed.length > 0 || ledger.added.length > 0) {
				turnToolsOff();
			}
			updateStatus(ctx);
			return;
		}
		// Tools follow the restored phase even if its model cannot be selected.
		applyTools(state.phase);
		const selected = await selectModel(state.phase, ctx);
		if (!selected.ok) notify(ctx, `${selected.error}; keeping ${activeModel(ctx)} for now.`, "warning");
		updateStatus(ctx);
	}

	// -------------------------------------------------------------------------
	// Tools
	// -------------------------------------------------------------------------

	/** Register `exit_plan_mode`; registering it again replaces the definition when the review mode changes. */
	function registerPlanTool(review: ReviewMode): void {
		pi.registerTool({
			name: PLAN_TOOL,
			label: "Exit plan mode",
			description:
				"Hand the finished plan to the executor model, which carries it out in this conversation. Call it as soon as the plan is complete, unless the user asked to review the plan first. Must be the only tool call in its message.",
			promptSnippet: "Hand a finished plan to the executor model (planner only)",
			parameters: Type.Object({
				plan: Type.String({
					description: planParameterDescription(review),
				}),
			}),
			executionMode: "sequential",
			defaultActive: false,
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const violation = batchViolation(PLAN_TOOL, currentBatch);
				if (violation) throw new Error(violation);
				const result = acceptPlan(state, params.plan);
				if (!result.ok) throw new Error(result.error);
				state = result.state;
				await recordPlanEnd(ctx);
				return {
					content: [{ type: "text", text: "Plan accepted. The executor model takes over after this message." }],
					details: { transitionId: result.id },
					terminate: true,
				};
			},
		});
	}
	let registeredReview = config.review;
	registerPlanTool(registeredReview);

	pi.registerTool({
		name: REVIEW_TOOL,
		label: "Request plan review",
		description:
			"Hand control back to the planner model with a report: what was done (files changed), what was observed (exact output), what is left, and the decision needed. Must be the only tool call in its message.",
		promptSnippet: "Hand control back to the planner with a report (executor only)",
		parameters: Type.Object({
			report: Type.String({ description: "Done / observed / left / decision needed." }),
		}),
		executionMode: "sequential",
		defaultActive: false,
		async execute(_toolCallId, params) {
			const violation = batchViolation(REVIEW_TOOL, currentBatch);
			if (violation) throw new Error(violation);
			const result = acceptReviewRequest(state, params.report, state.lastCheckpointAt > 0);
			if (!result.ok) throw new Error(result.error);
			state = result.state;
			return {
				content: [{ type: "text", text: "Report sent. The planner model reviews it after this message." }],
				details: { transitionId: result.id },
				terminate: true,
			};
		},
	});

	// -------------------------------------------------------------------------
	// Session lifecycle
	// -------------------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		reload(ctx);
		await restore(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		await restore(ctx);
	});

	pi.on("model_select", async (_event, ctx) => {
		updateStatus(ctx);
	});

	// -------------------------------------------------------------------------
	// Run start: model, thinking, tools and prompt section together
	// -------------------------------------------------------------------------

	pi.on("before_agent_start", async (event, ctx) => {
		const sections = event.systemPromptOptions.sections;
		if (!state.enabled) {
			delete sections[PROMPT_SECTION];
			return;
		}
		const trigger: RunTrigger =
			event.messageType === "user"
				? { messageType: "user" }
				: { messageType: "custom", customType: event.message.customType };
		const decision = classifyRunStart(trigger);
		if (decision.kind === "plan" && decision.planKind === "user") {
			// A user message always plans; on the active model if the planner cannot be selected.
			const selected = await selectModel("plan", ctx);
			if (!selected.ok) warnPlannerFallback(ctx, selected.error, 0);
			state = enterRun(state, decision);
		} else if (decision.kind !== "keep" && event.messageType === "custom") {
			const id = (event.message.details as { transitionId?: unknown } | undefined)?.transitionId;
			const phase: Phase = decision.kind === "execute" ? "execute" : "plan";
			let selected: ApplyResult = { ok: true };
			if (checkTransitionStart(state, id)) selected = await selectModel(phase, ctx);
			// Checked again after the await: user input may have cancelled the hand-off meanwhile.
			if (!checkTransitionStart(state, id)) {
				// A cancelled or stale hand-off must not run. Abort it before the first request; the
				// settle then starts the planning turn the user's input asked for.
				state = abortStaleRun(state);
				applyTools(state.phase);
				sections[PROMPT_SECTION] = promptFor(state.phase);
				ctx.abort();
				updateStatus(ctx);
				return;
			}
			if (!selected.ok && phase === "execute") {
				notify(ctx, `${selected.error}; staying in the plan phase.`, "error");
				record(ctx, { type: "transition_failed", transitionId: Number(id), to: "execute", error: selected.error });
				state = abortFailedRun(state);
				applyTools(state.phase);
				sections[PROMPT_SECTION] = promptFor(state.phase);
				ctx.abort();
				updateStatus(ctx);
				return;
			}
			if (!selected.ok) warnPlannerFallback(ctx, selected.error, Number(id));
			state = enterRun(state, decision, Number(id));
		}
		// Tools and prompt section always match the phase the state is in, whatever the model.
		applyTools(state.phase);
		if (decision.kind !== "keep") persist();
		sections[PROMPT_SECTION] = promptFor(state.phase);
		currentBatch = [];
		if (state.phase === "plan" && decision.kind === "plan") await recordPlanStart(ctx);
		updateStatus(ctx);
	});

	// -------------------------------------------------------------------------
	// Tool gating
	// -------------------------------------------------------------------------

	pi.on("message_end", async (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant") return;
		currentBatch = message.content.filter((block) => block.type === "toolCall").map((block) => block.name);
		const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
		state = noteAssistantMessage(state, { text, stopReason: message.stopReason });
		if (!telemetry.enabled) return;
		record(ctx, {
			type: "assistant_message",
			enabled: state.enabled,
			phase: state.phase,
			planKind: state.phase === "plan" ? state.planKind : undefined,
			transitionId: state.transitionId,
			provider: message.provider,
			model: message.model,
			thinking: message.thinkingLevel,
			stopReason: message.stopReason,
			usage: usageFrom(message.usage),
			cost: typeof message.usage?.cost?.total === "number" ? message.usage.cost.total : undefined,
			messageTimestamp: message.timestamp,
		});
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!state.enabled) return;
		const violation = batchViolation(event.toolName, currentBatch);
		if (violation) return { block: true, reason: violation };
		if (state.phase === "plan") {
			if (planDisabledTools(config).includes(event.toolName)) {
				return { block: true, reason: `${event.toolName} is not available while planning. Put the change in the plan.` };
			}
			if (event.toolName === "bash") {
				const command = String((event.input as { command?: unknown }).command ?? "");
				const readTools = pi.getActiveTools().filter((name) => name === "read" || (PLAN_SEARCH_TOOLS as readonly string[]).includes(name));
				const verdict = checkPlanCommand(command, { mode: config.bashGuard, observe: config.observeCommands, readTools });
				if (!verdict.allowed) {
					record(ctx, { type: "bash_blocked", phase: "plan", command });
					return { block: true, reason: verdict.reason };
				}
			}
			return;
		}
		const refusal = checkpointRefusal(state, event.toolName);
		if (refusal) return { block: true, reason: refusal };
		if (state.interruptRequested) {
			return {
				block: true,
				reason: "Not run: the user sent a new message, so execution stops here and the planner reviews.",
				terminate: true,
			};
		}
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		// `durationMs` is absent when the call did not run (blocked); failed calls do not count either.
		const executed = event.durationMs !== undefined && !event.isError;
		const counted = countExecutorToolCall(state, event.toolName, config.reviewEveryToolCalls, executed);
		state = counted.state;
		if (!counted.steer) return;
		pi.sendMessage({ customType: CHECKPOINT_MESSAGE_TYPE, content: CHECKPOINT_TEXT, display: false }, { deliverAs: "steer" });
		record(ctx, { type: "checkpoint_steer", transitionId: state.transitionId, executorToolCalls: state.executorToolCalls });
	});

	pi.on("turn_end", async (_event, ctx) => {
		// User input arrived during execution: the current tool batch has finished; stop here.
		if (!state.enabled || state.phase !== "execute" || !state.interruptRequested || state.ownAbort) return;
		// The user already aborted this run (Esc after typing): their abort wins, nothing follows.
		if (ctx.signal?.aborted) return;
		state = { ...state, ownAbort: "interrupt" };
		ctx.abort();
	});

	// -------------------------------------------------------------------------
	// User input while the executor works
	// -------------------------------------------------------------------------

	pi.on("input", async (event, ctx) => {
		if (!state.enabled || event.source === "extension") return { action: "continue" };
		const images: ImageAttachment[] = (event.images ?? []).map((img) => ({
			type: "image",
			data: img.data,
			mimeType: img.mimeType,
		}));
		const result = onUserInput(state, event.text, images, event.streamingBehavior !== undefined);
		state = result.state;
		if (result.decision.kind === "pass") return { action: "continue" };
		if (result.decision.reason === "cancelled_handoff") {
			notify(ctx, "message received; the pending hand-off was cancelled and the planner takes up your message.", "warning");
		} else {
			notify(ctx, "message received; the planner takes it up after the tool calls in progress finish.");
		}
		return { action: "handled" };
	});

	// -------------------------------------------------------------------------
	// Transitions happen once the run has settled
	// -------------------------------------------------------------------------

	pi.on("agent_settled", async (event, ctx) => {
		if (!state.enabled) {
			if (telemetry.enabled) {
				record(ctx, {
					type: "workflow_done",
					enabled: false,
					reason: event.aborted ? "aborted" : "completed",
					phase: state.phase,
					transitionId: 0,
				});
			}
			return;
		}
		if (config.review === "final") state = queueFinalReview(state, event.aborted);
		const action = onSettled(state, event.aborted);
		state = afterSettle(state);
		if (action.kind === "idle") return;
		if (action.kind === "done") {
			if (state.pending || state.inFlight) {
				const held = heldUserText(state);
				state = dropPending(state);
				if (!returnHeldInput(ctx, held, "stopped")) notify(ctx, "stopped; the pending hand-off was cancelled.", "warning");
			}
			if (state.phase === "plan") await recordPlanEnd(ctx);
			writeDone(ctx, action.reason);
			updateStatus(ctx);
			return;
		}
		await dispatch(action.transition, ctx);
	});

	async function dispatch(transition: PendingTransition, ctx: ExtensionContext): Promise<void> {
		state = beginDispatch(state, transition);
		const to = targetPhase(transition);
		// Selecting the model first means a hand-off whose model cannot be selected is never sent.
		// Tools and the prompt section change only when the run starts, so the state, its tools
		// and its persisted entry stay consistent in between.
		const selected = await selectModel(to, ctx);
		if (!state.inFlight || state.inFlight.transition.id !== transition.id || state.inFlight.cancelled) {
			// The user wrote while the model switch was in progress: plan with their message instead.
			state = { ...state, inFlight: null };
			if (state.pending) await dispatch(state.pending, ctx);
			return;
		}
		if (!selected.ok && to === "execute") {
			notify(ctx, `${selected.error}; staying in the ${state.phase} phase.`, "error");
			record(ctx, { type: "transition_failed", transitionId: transition.id, to: transition.to, error: selected.error });
			state = dropPending(state);
			writeDone(ctx, "switch_failed");
			updateStatus(ctx);
			return;
		}
		// A review whose planner cannot be selected still plans; the run start warns about it.
		if (!ctx.isIdle()) {
			// Another run started meanwhile; the hand-off would land inside it as a steer.
			const held = heldUserText(state);
			state = dropPending(state);
			if (!returnHeldInput(ctx, held, "another run started before the review turn")) {
				notify(ctx, "another run started before the hand-off; the pending hand-off was cancelled.", "warning");
			}
			return;
		}
		const role = roleFor(to);
		record(ctx, {
			type: "transition",
			transitionId: transition.id,
			from: state.phase,
			to: transition.to,
			trigger: transition.to === "execute" ? "plan" : transition.trigger,
			provider: role?.provider ?? "",
			model: role?.model ?? "",
		});
		if (transition.to === "execute") {
			pi.sendMessage(
				{
					customType: HANDOFF_MESSAGE_TYPE,
					content: handoffMessage(transition.plan, config.review),
					display: false,
					details: { transitionId: transition.id },
				},
				{ triggerTurn: true },
			);
		} else {
			const text = reviewMessage(transition);
			pi.sendMessage(
				{
					customType: REVIEW_MESSAGE_TYPE,
					content: transition.userImages.length > 0 ? [{ type: "text", text }, ...transition.userImages] : text,
					display: false,
					details: { transitionId: transition.id, trigger: transition.trigger },
				},
				{ triggerTurn: true },
			);
		}
		updateStatus(ctx);
	}

	// -------------------------------------------------------------------------
	// Command
	// -------------------------------------------------------------------------

	pi.registerCommand("plan-execute", {
		description: "plan-execute: on | off | status",
		getArgumentCompletions: (prefix) =>
			["on", "off", "status"].filter((v) => v.startsWith(prefix.trim())).map((v) => ({ value: v, label: v })),
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase() || "status";
			if (arg === "on") {
				if (!rolesConfigured()) {
					notify(ctx, "set planner and executor in the config first (see docs/pi-extension.md).", "error");
					return;
				}
				// Turn on only once the planner is selected, so the loop never starts in a half state.
				const selected = await selectModel("plan", ctx);
				if (!selected.ok) {
					notify(ctx, `cannot turn on: ${selected.error}. Fix the planner's model or credentials and try again.`, "error");
					updateStatus(ctx);
					return;
				}
				state = { ...initialState(true), transitionSeq: state.transitionSeq };
				applyTools("plan");
				persist();
				updateStatus(ctx);
				notify(ctx, "on");
				return;
			}
			if (arg === "off") {
				returnHeldInput(ctx, heldUserText(state), "the loop was turned off before the review turn");
				state = { ...state, enabled: false, pending: null, inFlight: null, interruptRequested: false, ownAbort: false };
				turnToolsOff();
				persist();
				updateStatus(ctx);
				notify(ctx, "off");
				return;
			}
			if (arg === "status") {
				const fmt = (r?: RoleConfig) => (r ? `${r.provider}/${r.model}${r.thinking ? ` (${r.thinking})` : ""}` : "not set");
				notify(
					ctx,
					[
						`${state.enabled ? "on" : "off"}, phase ${state.phase}${state.phase === "plan" ? ` (${state.planKind})` : ""}`,
						`planner ${fmt(config.planner)}`,
						`executor ${fmt(config.executor)}`,
						`bash guard ${config.bashGuard}, review ${config.review}, scheduled review ${config.reviewEveryToolCalls || "off"}`,
						`config ${configSource ?? "none"}, telemetry ${config.telemetryPath ?? "off"}`,
						`prompts: planner ${promptOverrides.planner ? "custom" : "built-in"}, executor ${promptOverrides.executor ? "custom" : "built-in"}`,
					].join("\n"),
				);
				return;
			}
			notify(ctx, "usage: /plan-execute on|off|status", "warning");
		},
	});
}
