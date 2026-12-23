/**
 * Pure state machine for the plan/execute loop. No Pi imports: the adapter in index.ts
 * feeds it events and carries out the actions it returns.
 *
 * Phases:
 * - "plan"    — the planner model works read-only. `planKind` says whether the run was
 *               started by the user ("user") or by a hand-back from the executor ("review").
 * - "execute" — the executor model carries out the accepted plan.
 *
 * Which phase a run is in is decided by what started it (see `classifyRunStart`), never by an
 * in-memory flag. The in-memory bridges are `pending`, a hand-off accepted during a run and
 * dispatched once that run has settled, and `inFlight`, a dispatched hand-off whose run has not
 * started yet. A run started by a hand-off message only takes the target phase when its
 * transition id matches the one in flight (see `checkTransitionStart`).
 */

export type Phase = "plan" | "execute";
export type PlanKind = "user" | "review";

/** Custom message types this extension sends to start runs. */
export const HANDOFF_MESSAGE_TYPE = "plan-execute";
export const REVIEW_MESSAGE_TYPE = "plan-review";
/** Custom message type used to steer the executor towards a scheduled review. */
export const CHECKPOINT_MESSAGE_TYPE = "plan-execute-checkpoint";
/** Custom entry types (not sent to the model). */
export const STATE_ENTRY_TYPE = "plan-execute-state";
export const DONE_ENTRY_TYPE = "plan-execute-done";

export const PLAN_TOOL = "exit_plan_mode";
export const REVIEW_TOOL = "request_plan_review";
export const HANDOFF_TOOLS: ReadonlySet<string> = new Set([PLAN_TOOL, REVIEW_TOOL]);

/** Why a review turn was started. `final`: the executor finished the plan (`review: "final"`). */
export type ReviewTrigger = "executor" | "scheduled" | "user" | "final";

export interface ImageAttachment {
	type: "image";
	data: string;
	mimeType: string;
}

export type PendingTransition =
	| { to: "execute"; id: number; plan: string }
	| {
			to: "review";
			id: number;
			trigger: ReviewTrigger;
			/** Executor's report, when it handed back itself; its closing message in a final review. */
			report?: string;
			/** User text typed while the executor was working. */
			userText: string[];
			userImages: ImageAttachment[];
			/** The user wrote after a plan hand-off was dispatched but before the executor started. */
			cancelledHandoff?: boolean;
	  };

/** Why this extension aborted the current run itself (a user abort is never recorded here). */
export type OwnAbort = false | "interrupt" | "stale" | "switch_failed";

export interface State {
	enabled: boolean;
	phase: Phase;
	planKind: PlanKind;
	/** Id of the transition that started the current phase; 0 before the first hand-off. */
	transitionId: number;
	/** Monotonic counter used to number transitions. */
	transitionSeq: number;
	pending: PendingTransition | null;
	/** Executor tool calls finished since the current execute phase started. */
	executorToolCalls: number;
	/** Tool-call count at which the last scheduled-review steer was sent (0 = none yet). */
	lastCheckpointAt: number;
	/**
	 * A scheduled review is due: `sent` once the steer is queued, `enforced` from the first
	 * assistant message after it, when every executor tool but the hand-back is refused.
	 */
	checkpointDue: false | "sent" | "enforced";
	/** User input arrived during execution; stop after the current tool batch. */
	interruptRequested: boolean;
	/** A hand-off dispatched after its run settled; cleared when the run it sent starts. */
	inFlight: { transition: PendingTransition; cancelled: boolean } | null;
	/** Set only when this extension aborted the current run; any other abort is the user's. */
	ownAbort: OwnAbort;
	/** The executor's latest message in this execute run; null before the first one. */
	executorReply: ExecutorReply | null;
	/** The final review for the user's latest message has started; there is no second one. */
	finalReviewDone: boolean;
}

export interface ExecutorReply {
	text: string;
	stopReason?: string;
}

export function initialState(enabled = false): State {
	return {
		enabled,
		phase: "plan",
		planKind: "user",
		transitionId: 0,
		transitionSeq: 0,
		pending: null,
		executorToolCalls: 0,
		lastCheckpointAt: 0,
		checkpointDue: false,
		interruptRequested: false,
		inFlight: null,
		ownAbort: false,
		executorReply: null,
		finalReviewDone: false,
	};
}

// ---------------------------------------------------------------------------
// Run start
// ---------------------------------------------------------------------------

export type RunTrigger = { messageType: "user" } | { messageType: "custom"; customType: string };

export type RunStartDecision =
	| { kind: "plan"; planKind: PlanKind }
	| { kind: "execute" }
	/** A run started by something else (another extension's custom message): keep the phase. */
	| { kind: "keep" };

export function classifyRunStart(trigger: RunTrigger): RunStartDecision {
	if (trigger.messageType === "user") return { kind: "plan", planKind: "user" };
	if (trigger.customType === HANDOFF_MESSAGE_TYPE) return { kind: "execute" };
	if (trigger.customType === REVIEW_MESSAGE_TYPE) return { kind: "plan", planKind: "review" };
	return { kind: "keep" };
}

/**
 * Whether a run started by a hand-off message (`transitionId` from its details) may take the
 * target phase: only when that transition is the one in flight and the user has not cancelled it
 * by writing in the meantime. Anything else is a stale hand-off that must not run.
 */
export function checkTransitionStart(state: State, transitionId: unknown): boolean {
	return state.inFlight !== null && !state.inFlight.cancelled && state.inFlight.transition.id === transitionId;
}

/**
 * Apply a run-start decision. The adapter sets the tools and prompt section for the resulting
 * phase whether or not the model switch succeeded.
 */
export function enterRun(state: State, decision: RunStartDecision, transitionId?: number): State {
	if (decision.kind === "keep") return { ...state };
	const next: State = { ...state, pending: null, interruptRequested: false, inFlight: null, ownAbort: false, checkpointDue: false, executorReply: null };
	// One final review per user message, whether it opened the run or cut into the executor's.
	const started = state.inFlight?.transition;
	if (decision.kind === "plan" && (decision.planKind === "user" || (started?.to === "review" && started.trigger === "user"))) {
		next.finalReviewDone = false;
	} else if (started?.to === "review" && started.trigger === "final") {
		next.finalReviewDone = true;
	}
	if (decision.kind === "plan") {
		next.phase = "plan";
		next.planKind = decision.planKind;
		next.transitionId = decision.planKind === "user" ? 0 : (transitionId ?? state.transitionId);
		return next;
	}
	next.phase = "execute";
	next.transitionId = transitionId ?? state.transitionId;
	next.executorToolCalls = 0;
	next.lastCheckpointAt = 0;
	return next;
}

/**
 * A hand-off run started that must not run (cancelled or stale): the adapter aborts it and keeps
 * the current phase. A review the user's input turned it into stays pending for the settle.
 */
export function abortStaleRun(state: State): State {
	return { ...state, inFlight: null, ownAbort: "stale" };
}

/** The executor model could not be selected when its run started: abort it, stay in plan. */
export function abortFailedRun(state: State): State {
	return { ...state, inFlight: null, pending: null, ownAbort: "switch_failed" };
}

// ---------------------------------------------------------------------------
// Hand-off tools
// ---------------------------------------------------------------------------

/**
 * A hand-off tool must be the only tool call in its assistant message. Returns the reason to
 * block `toolName` given the names of every tool call in the same message, or undefined.
 */
export function batchViolation(toolName: string, batch: readonly string[]): string | undefined {
	const handoffs = batch.filter((name) => HANDOFF_TOOLS.has(name));
	if (handoffs.length === 0 || batch.length <= 1) return undefined;
	const which = [...new Set(handoffs)].join(" / ");
	if (HANDOFF_TOOLS.has(toolName)) {
		const others = [...batch];
		others.splice(others.indexOf(toolName), 1);
		return `${toolName} was rejected: it must be the only tool call in its message, but this message also called ${others.join(", ")}. Nothing in this message was executed. Finish any other tool calls first, then call ${toolName} alone.`;
	}
	return `${toolName} was not executed: this message also called ${which}, which must be the only tool call in its message. Nothing in this message was executed. Make the other calls first, then call ${which} alone in a later message.`;
}

export type HandoffResult = { ok: true; state: State; id: number } | { ok: false; error: string };

export function acceptPlan(state: State, plan: string): HandoffResult {
	if (!state.enabled) return { ok: false, error: "plan-execute is off." };
	if (state.phase !== "plan") return { ok: false, error: `${PLAN_TOOL} is only available while planning.` };
	if (!plan.trim()) return { ok: false, error: `${PLAN_TOOL} needs a non-empty plan.` };
	const id = state.transitionSeq + 1;
	return { ok: true, id, state: { ...state, transitionSeq: id, pending: { to: "execute", id, plan } } };
}

export function acceptReviewRequest(state: State, report: string, scheduled: boolean): HandoffResult {
	if (!state.enabled) return { ok: false, error: "plan-execute is off." };
	if (state.phase !== "execute") return { ok: false, error: `${REVIEW_TOOL} is only available while executing.` };
	if (!report.trim()) return { ok: false, error: `${REVIEW_TOOL} needs a report.` };
	const existing = state.pending?.to === "review" ? state.pending : undefined;
	const id = existing?.id ?? state.transitionSeq + 1;
	return {
		ok: true,
		id,
		state: {
			...state,
			transitionSeq: Math.max(state.transitionSeq, id),
			pending: {
				to: "review",
				id,
				trigger: existing?.trigger === "user" ? "user" : scheduled ? "scheduled" : "executor",
				report,
				userText: existing?.userText ?? [],
				userImages: existing?.userImages ?? [],
			},
		},
	};
}

// ---------------------------------------------------------------------------
// User input while a run is streaming
// ---------------------------------------------------------------------------

export type InputDecision =
	/** Let Pi deliver the input normally (a new prompt, or a steer/follow-up into the current run). */
	| { kind: "pass" }
	/** Swallow the input; it starts a review turn once the current run has settled. */
	| { kind: "intercept"; reason: "execution" | "cancelled_handoff" };

/**
 * User input (typed, RPC, SDK; never this extension's own messages). `streaming` is true when Pi
 * reports a streaming behaviour, i.e. a run is active.
 */
export function onUserInput(
	state: State,
	text: string,
	images: readonly ImageAttachment[],
	streaming: boolean,
): { state: State; decision: InputDecision } {
	if (!state.enabled) return { state, decision: { kind: "pass" } };
	// A hand-off was dispatched but its run has not started (or started and is being aborted as
	// stale): cancel it and plan with the user's message instead.
	if (state.inFlight || (state.ownAbort === "stale" && state.pending?.to === "review")) {
		const cancelled = state.inFlight?.transition;
		const base = state.pending?.to === "review" ? state.pending : cancelled?.to === "review" ? cancelled : undefined;
		const id = state.pending?.id ?? state.transitionSeq + 1;
		const pending: PendingTransition = {
			to: "review",
			id,
			trigger: "user",
			report: base?.report,
			userText: [...(base?.userText ?? []), text],
			userImages: [...(base?.userImages ?? []), ...images],
			cancelledHandoff: cancelled?.to === "execute" || base?.cancelledHandoff === true,
		};
		return {
			state: {
				...state,
				transitionSeq: Math.max(state.transitionSeq, id),
				pending,
				inFlight: state.inFlight ? { ...state.inFlight, cancelled: true } : null,
			},
			decision: { kind: "intercept", reason: "cancelled_handoff" },
		};
	}
	if (!streaming) return { state, decision: { kind: "pass" } };
	if (state.phase === "plan") {
		// P1: the user's message belongs to the planner. If the planner already handed off in
		// this run, drop that hand-off: the planner answers the new message first.
		return { state: { ...state, pending: null }, decision: { kind: "pass" } };
	}
	const existing = state.pending?.to === "review" ? state.pending : undefined;
	const id = existing?.id ?? state.transitionSeq + 1;
	const pending: PendingTransition = {
		to: "review",
		id,
		trigger: "user",
		report: existing?.report,
		userText: [...(existing?.userText ?? []), text],
		userImages: [...(existing?.userImages ?? []), ...images],
	};
	return {
		state: {
			...state,
			transitionSeq: Math.max(state.transitionSeq, id),
			pending,
			interruptRequested: true,
		},
		decision: { kind: "intercept", reason: "execution" },
	};
}

// ---------------------------------------------------------------------------
// Scheduled review
// ---------------------------------------------------------------------------

/**
 * Count one finished executor tool call; returns whether to steer towards a review now. Only
 * calls that actually ran and succeeded count (`executed`): blocked calls and calls that failed
 * do not.
 */
export function countExecutorToolCall(
	state: State,
	toolName: string,
	reviewEvery: number,
	executed = true,
): { state: State; steer: boolean } {
	if (!executed || !state.enabled || state.phase !== "execute" || HANDOFF_TOOLS.has(toolName)) return { state, steer: false };
	const executorToolCalls = state.executorToolCalls + 1;
	let steer = false;
	let lastCheckpointAt = state.lastCheckpointAt;
	if (
		reviewEvery > 0 &&
		state.pending === null &&
		!state.interruptRequested &&
		executorToolCalls - lastCheckpointAt >= reviewEvery
	) {
		steer = true;
		lastCheckpointAt = executorToolCalls;
	}
	return { state: { ...state, executorToolCalls, lastCheckpointAt, checkpointDue: steer ? "sent" : state.checkpointDue }, steer };
}

/**
 * An assistant message ended: one written after a checkpoint steer turns the steer into a gate.
 * The executor's latest message (`reply`) is kept for the final review.
 */
export function noteAssistantMessage(state: State, reply: ExecutorReply | null = null): State {
	if (state.phase !== "execute") return state;
	return { ...state, executorReply: reply, checkpointDue: state.checkpointDue === "sent" ? "enforced" : state.checkpointDue };
}

/** Why an executor tool call is refused while a scheduled review is due, or null when it may run. */
export function checkpointRefusal(state: State, toolName: string): string | null {
	if (!state.enabled || state.phase !== "execute" || state.checkpointDue !== "enforced" || toolName === REVIEW_TOOL) return null;
	return `Not run: a scheduled review is due. Call ${REVIEW_TOOL} now with a progress report (done, observed, left, decision needed); other tools are refused until you do.`;
}

// ---------------------------------------------------------------------------
// Final review
// ---------------------------------------------------------------------------

/**
 * An execute run has settled: with `review: "final"`, queue the final review when the executor
 * finished by itself. Not after an abort or a provider error, not when another transition is
 * pending, and not twice for one user message. Call it before `onSettled`.
 */
export function queueFinalReview(state: State, aborted: boolean): State {
	if (!state.enabled || state.phase !== "execute" || aborted || state.ownAbort || state.pending || state.finalReviewDone) return state;
	const reply = state.executorReply;
	if (!reply || reply.stopReason === "error" || reply.stopReason === "aborted") return state;
	const id = state.transitionSeq + 1;
	return {
		...state,
		transitionSeq: id,
		pending: { to: "review", id, trigger: "final", report: reply.text, userText: [], userImages: [] },
	};
}

// ---------------------------------------------------------------------------
// Settle
// ---------------------------------------------------------------------------

export type SettleAction =
	| { kind: "dispatch"; transition: PendingTransition }
	| { kind: "done"; reason: "completed" | "aborted" | "switch_failed" }
	| { kind: "idle" };

/**
 * Decide what happens when a run has settled. The pending transition is not cleared here.
 *
 * An aborted run dispatches only when this extension aborted it itself (`ownAbort`: user input
 * during execution, or a hand-off the user cancelled before it started). Any other abort (Esc, a
 * host's stop button) is the user's: it always wins, and a hand-off accepted earlier is dropped.
 */
export function onSettled(state: State, aborted: boolean): SettleAction {
	if (!state.enabled) return { kind: "idle" };
	if (aborted && !state.ownAbort) return { kind: "done", reason: "aborted" };
	if (state.pending) return { kind: "dispatch", transition: state.pending };
	if (state.ownAbort === "switch_failed") return { kind: "done", reason: "switch_failed" };
	return { kind: "done", reason: aborted ? "aborted" : "completed" };
}

/** The run has settled and its outcome was handled: forget per-run abort bookkeeping. */
export function afterSettle(state: State): State {
	return { ...state, ownAbort: false, interruptRequested: false };
}

/** The dispatch could not happen (model switch failed): drop the transition, stay in phase. */
export function dropPending(state: State): State {
	return { ...state, pending: null, inFlight: null, interruptRequested: false };
}

/** A transition is being dispatched: it is in flight until the run it sends starts. */
export function beginDispatch(state: State, transition: PendingTransition): State {
	return { ...state, pending: null, interruptRequested: false, inFlight: { transition, cancelled: false } };
}

export function targetPhase(transition: PendingTransition): Phase {
	return transition.to === "execute" ? "execute" : "plan";
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/** The part of the state that is persisted in session entries. */
export interface PersistedState {
	version: 1;
	enabled: boolean;
	phase: Phase;
	planKind: PlanKind;
	transitionId: number;
	transitionSeq: number;
	/** Tools this extension removed while planning, restored when executing or turned off. */
	removedTools: string[];
	/**
	 * Tools this extension activated while planning that were not active before (Pi's read-only
	 * `grep`, `find`, `ls`), deactivated again when executing or turned off. Absent in entries
	 * written before it existed.
	 */
	addedTools?: string[];
	/** Absent in entries written before it existed. */
	finalReviewDone?: boolean;
}

/** The tool bookkeeping kept next to the state: what planning removed and what it added. */
export interface ToolLedger {
	removed: string[];
	added: string[];
}

export function toPersisted(state: State, tools: ToolLedger): PersistedState {
	return {
		version: 1,
		enabled: state.enabled,
		phase: state.phase,
		planKind: state.planKind,
		transitionId: state.transitionId,
		transitionSeq: state.transitionSeq,
		removedTools: [...tools.removed],
		addedTools: [...tools.added],
		finalReviewDone: state.finalReviewDone,
	};
}

/**
 * Rebuild state from the entries of the active branch (oldest first). The last state entry
 * wins. A pending transition is never restored: it only lives between a hand-off and the
 * settle of the same run.
 */
export function restoreFromBranch(
	entries: readonly { type: string; customType?: string; data?: unknown }[],
	defaultEnabled: boolean,
): { state: State; tools: ToolLedger; found: boolean } {
	let last: PersistedState | undefined;
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE && isPersisted(entry.data)) {
			last = entry.data;
		}
	}
	if (!last) return { state: initialState(defaultEnabled), tools: { removed: [], added: [] }, found: false };
	return {
		state: {
			...initialState(last.enabled),
			phase: last.phase,
			planKind: last.planKind,
			transitionId: last.transitionId,
			transitionSeq: last.transitionSeq,
			finalReviewDone: last.finalReviewDone ?? false,
		},
		tools: { removed: [...last.removedTools], added: [...(last.addedTools ?? [])] },
		found: true,
	};
}

function isPersisted(value: unknown): value is PersistedState {
	if (!value || typeof value !== "object") return false;
	const v = value as Partial<PersistedState>;
	return (
		v.version === 1 &&
		typeof v.enabled === "boolean" &&
		(v.phase === "plan" || v.phase === "execute") &&
		(v.planKind === "user" || v.planKind === "review") &&
		typeof v.transitionId === "number" &&
		typeof v.transitionSeq === "number" &&
		Array.isArray(v.removedTools) &&
		(v.addedTools === undefined || Array.isArray(v.addedTools)) &&
		(v.finalReviewDone === undefined || typeof v.finalReviewDone === "boolean")
	);
}

// ---------------------------------------------------------------------------
// Tool loadout
// ---------------------------------------------------------------------------

/**
 * The tools the user had before planning began: the current list without what this extension
 * added and its hand-off tools, plus what planning removed. A tool recorded as added is never part
 * of it, even when an older entry also lists it as removed.
 */
export function prePlanTools(active: readonly string[], ledger: ToolLedger): string[] {
	const added = new Set(ledger.added);
	return unique([...active, ...ledger.removed].filter((name) => !HANDOFF_TOOLS.has(name) && !added.has(name)));
}

/**
 * Compute the active tool list for a phase. Only tools this extension manages are touched, so MCP
 * and other extension tools stay as they are unless listed in `planDisabled`.
 *
 * Every phase starts from the pre-plan list (`prePlanTools`) and applies the current settings, so a
 * ledger recorded under other settings (a resumed session) is never replayed. Planning removes the
 * `planDisabled` tools the user had and activates `planAdd` (registered read-only tools the adapter
 * found) that the user did not have; the ledger records exactly those. Executing gets the pre-plan
 * list plus `request_plan_review`, unless the executor cannot hand back (`handBack` false).
 */
export function toolsForPhase(
	phase: Phase,
	active: readonly string[],
	ledger: ToolLedger,
	planDisabled: readonly string[],
	planAdd: readonly string[] = [],
	handBack = true,
): { active: string[] } & ToolLedger {
	const baseline = prePlanTools(active, ledger);
	if (phase === "execute") return { active: handBack ? [...baseline, REVIEW_TOOL] : baseline, removed: [], added: [] };
	const disabled = new Set(planDisabled);
	const removed = baseline.filter((name) => disabled.has(name));
	const added = unique(planAdd.filter((name) => !disabled.has(name) && !baseline.includes(name)));
	const kept = baseline.filter((name) => !disabled.has(name));
	return { active: unique([...kept, ...added, PLAN_TOOL]), removed, added };
}

/** Tool list when the extension is turned off: the pre-plan list. */
export function toolsWhenOff(active: readonly string[], ledger: ToolLedger): string[] {
	return prePlanTools(active, ledger);
}

function unique(names: string[]): string[] {
	return [...new Set(names)];
}
