import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	abortStaleRun,
	acceptPlan,
	acceptReviewRequest,
	afterSettle,
	batchViolation,
	beginDispatch,
	checkpointRefusal,
	checkTransitionStart,
	classifyRunStart,
	countExecutorToolCall,
	dropPending,
	enterRun,
	initialState,
	noteAssistantMessage,
	onSettled,
	onUserInput,
	queueFinalReview,
	restoreFromBranch,
	STATE_ENTRY_TYPE,
	type State,
	toolsForPhase,
	toolsWhenOff,
	toPersisted,
} from "../state.ts";

const on = (): State => initialState(true);
const executing = (): State => enterRun(on(), { kind: "execute" });

describe("classifyRunStart", () => {
	it("maps what started the run to a phase", () => {
		assert.deepEqual(classifyRunStart({ messageType: "user" }), { kind: "plan", planKind: "user" });
		assert.deepEqual(classifyRunStart({ messageType: "custom", customType: "plan-execute" }), { kind: "execute" });
		assert.deepEqual(classifyRunStart({ messageType: "custom", customType: "plan-review" }), {
			kind: "plan",
			planKind: "review",
		});
		assert.deepEqual(classifyRunStart({ messageType: "custom", customType: "other-extension" }), { kind: "keep" });
	});
});

describe("enterRun", () => {
	it("a user message always starts planning, even mid-execution", () => {
		const s = enterRun(executing(), { kind: "plan", planKind: "user" });
		assert.equal(s.phase, "plan");
		assert.equal(s.planKind, "user");
		assert.equal(s.transitionId, 0);
	});
	it("execute resets the tool-call counters", () => {
		const s = enterRun({ ...on(), executorToolCalls: 7, lastCheckpointAt: 5 }, { kind: "execute" });
		assert.equal(s.executorToolCalls, 0);
		assert.equal(s.lastCheckpointAt, 0);
	});
	it("keep leaves the phase alone", () => {
		const s = enterRun(executing(), { kind: "keep" });
		assert.equal(s.phase, "execute");
	});
});

describe("hand-off acceptance", () => {
	it("accepts a plan only while planning and numbers transitions", () => {
		const r = acceptPlan(on(), "do it");
		assert.ok(r.ok);
		assert.equal(r.id, 1);
		assert.deepEqual(r.state.pending, { to: "execute", id: 1, plan: "do it" });
		assert.equal(acceptPlan(executing(), "x").ok, false);
		assert.equal(acceptPlan(on(), "  ").ok, false);
		assert.equal(acceptPlan(initialState(false), "x").ok, false);
	});
	it("accepts a review request only while executing", () => {
		assert.equal(acceptReviewRequest(on(), "r", false).ok, false);
		const r = acceptReviewRequest(executing(), "report", false);
		assert.ok(r.ok);
		assert.equal(r.state.pending?.to, "review");
		assert.equal(r.state.pending?.to === "review" && r.state.pending.trigger, "executor");
		const s = acceptReviewRequest(executing(), "report", true);
		assert.ok(s.ok);
		assert.equal(s.state.pending?.to === "review" && s.state.pending.trigger, "scheduled");
	});
	it("a review request after user input keeps the user's text", () => {
		const interrupted = onUserInput(executing(), "hey", [], true).state;
		const r = acceptReviewRequest(interrupted, "report", false);
		assert.ok(r.ok);
		const p = r.state.pending;
		assert.ok(p?.to === "review");
		assert.equal(p.trigger, "user");
		assert.deepEqual(p.userText, ["hey"]);
		assert.equal(p.report, "report");
		assert.equal(p.id, interrupted.pending?.id);
	});
});

describe("final review", () => {
	const finished = (s = executing()): State => noteAssistantMessage(s, { text: "All done.", stopReason: "stop" });
	/** The final review of `s` dispatched and started. */
	const reviewing = (s: State): State => {
		const queued = queueFinalReview(s, false);
		assert.ok(queued.pending);
		return enterRun(beginDispatch(queued, queued.pending), { kind: "plan", planKind: "review" }, queued.pending.id);
	};

	it("queues one review with the executor's closing message when it finished by itself", () => {
		const s = queueFinalReview(finished(), false);
		assert.deepEqual(s.pending, { to: "review", id: 1, trigger: "final", report: "All done.", userText: [], userImages: [] });
		assert.equal(s.transitionSeq, 1);
		assert.equal(onSettled(s, false).kind, "dispatch");
	});
	it("queues none after an abort, a provider error, no reply, in the plan phase or when off", () => {
		const none = (s: State, aborted = false) => assert.equal(queueFinalReview(s, aborted), s);
		none(finished(), true);
		none({ ...finished(), ownAbort: "interrupt" });
		none(noteAssistantMessage(executing(), { text: "", stopReason: "error" }));
		none(noteAssistantMessage(executing(), { text: "", stopReason: "aborted" }));
		none(executing());
		none(noteAssistantMessage(on(), { text: "answer", stopReason: "stop" }));
		none({ ...finished(), enabled: false });
	});
	it("leaves a pending hand-back alone, and still comes after it", () => {
		const r = acceptReviewRequest(finished(), "stuck", false);
		assert.ok(r.ok && r.state.pending);
		assert.equal(queueFinalReview(r.state, false), r.state);
		const review = enterRun(beginDispatch(r.state, r.state.pending), { kind: "plan", planKind: "review" }, r.id);
		assert.equal(review.finalReviewDone, false);
		assert.ok(queueFinalReview(finished(enterRun(review, { kind: "execute" })), false).pending);
	});
	it("happens once: the corrections it hands off are not reviewed again", () => {
		const s = finished(enterRun(reviewing(finished()), { kind: "execute" }));
		assert.equal(s.finalReviewDone, true);
		assert.equal(queueFinalReview(s, false), s);
	});
	it("a new user message allows another one, whether it opens a run or cuts into the executor's", () => {
		assert.equal(enterRun(reviewing(finished()), { kind: "plan", planKind: "user" }).finalReviewDone, false);
		const correcting = enterRun(reviewing(finished()), { kind: "execute" });
		const cut = onUserInput(correcting, "also this", [], true).state;
		assert.ok(cut.pending);
		assert.equal(enterRun(beginDispatch(cut, cut.pending), { kind: "plan", planKind: "review" }, cut.pending.id).finalReviewDone, false);
	});
	it("one cancelled by the user before it starts does not count", () => {
		const queued = queueFinalReview(finished(), false);
		assert.ok(queued.pending);
		const cancelled = onUserInput(beginDispatch(queued, queued.pending), "wait", [], false).state;
		assert.ok(cancelled.pending?.to === "review");
		assert.equal(cancelled.pending.trigger, "user");
		assert.equal(cancelled.pending.report, "All done.");
		assert.equal(cancelled.finalReviewDone, false);
	});
	it("the reply of an earlier execute run is forgotten", () => {
		assert.equal(enterRun(finished(), { kind: "execute" }).executorReply, null);
	});
	it("survives a restart", () => {
		const data = toPersisted(reviewing(finished()), { removed: [], added: [] });
		const restore = (d: unknown) => restoreFromBranch([{ type: "custom", customType: STATE_ENTRY_TYPE, data: d }], true);
		assert.equal(restore(data).state.finalReviewDone, true);
		const { finalReviewDone: _, ...old } = data;
		assert.deepEqual([restore(old).found, restore(old).state.finalReviewDone], [true, false]);
		assert.equal(restore({ ...data, finalReviewDone: "yes" }).found, false);
	});
});

describe("batchViolation", () => {
	it("allows a hand-off alone and ordinary batches", () => {
		assert.equal(batchViolation("exit_plan_mode", ["exit_plan_mode"]), undefined);
		assert.equal(batchViolation("read", ["read", "bash"]), undefined);
	});
	it("blocks every call in a batch that mixes a hand-off with anything else", () => {
		const batch = ["bash", "exit_plan_mode"];
		assert.match(batchViolation("exit_plan_mode", batch) ?? "", /only tool call.*also called bash/);
		assert.match(batchViolation("bash", batch) ?? "", /exit_plan_mode/);
		assert.ok(batchViolation("exit_plan_mode", ["exit_plan_mode", "exit_plan_mode"]));
	});
});

describe("user input while streaming", () => {
	it("passes through while planning and drops a pending hand-off", () => {
		const accepted = acceptPlan(on(), "plan");
		assert.ok(accepted.ok);
		const r = onUserInput(accepted.state, "wait", [], true);
		assert.equal(r.decision.kind, "pass");
		assert.equal(r.state.pending, null);
	});
	it("intercepts during execution and accumulates messages", () => {
		const img = { type: "image" as const, data: "AA==", mimeType: "image/png" };
		const a = onUserInput(executing(), "one", [img], true);
		assert.deepEqual(a.decision, { kind: "intercept", reason: "execution" });
		assert.equal(a.state.interruptRequested, true);
		const b = onUserInput(a.state, "two", [], true);
		assert.deepEqual(b.decision, { kind: "intercept", reason: "execution" });
		const p = b.state.pending;
		assert.ok(p?.to === "review");
		assert.deepEqual(p.userText, ["one", "two"]);
		assert.equal(p.userImages.length, 1);
		assert.equal(p.trigger, "user");
	});
	it("passes through when off, and when idle with nothing in flight", () => {
		assert.equal(onUserInput(initialState(false), "x", [], true).decision.kind, "pass");
		assert.equal(onUserInput(executing(), "x", [], false).decision.kind, "pass");
	});
	it("cancels an in-flight hand-off, streaming or not, and plans with the message", () => {
		const accepted = acceptPlan(on(), "plan");
		assert.ok(accepted.ok && accepted.state.pending);
		const dispatched = beginDispatch(accepted.state, accepted.state.pending);
		for (const streaming of [false, true]) {
			const r = onUserInput(dispatched, "wait", [], streaming);
			assert.deepEqual(r.decision, { kind: "intercept", reason: "cancelled_handoff" });
			assert.equal(r.state.inFlight?.cancelled, true);
			const p = r.state.pending;
			assert.ok(p?.to === "review");
			assert.equal(p.trigger, "user");
			assert.equal(p.cancelledHandoff, true);
			assert.deepEqual(p.userText, ["wait"]);
			assert.equal(checkTransitionStart(r.state, 1), false, "the hand-off run may no longer start");
			// More input while the stale run is being aborted joins the same review.
			const stale = abortStaleRun(r.state);
			const more = onUserInput(stale, "and port 8080", [], true);
			assert.ok(more.state.pending?.to === "review");
			assert.deepEqual(more.state.pending.userText, ["wait", "and port 8080"]);
		}
	});
});

describe("scheduled review counting", () => {
	it("steers once every N executor tool calls, ignoring hand-off tools", () => {
		let s = executing();
		const steers: boolean[] = [];
		for (const name of ["bash", "read", "bash", "request_plan_review", "edit", "bash"]) {
			const r = countExecutorToolCall(s, name, 2);
			s = r.state;
			steers.push(r.steer);
		}
		assert.deepEqual(steers, [false, true, false, false, true, false]);
		assert.equal(s.executorToolCalls, 5);
	});
	it("does not count calls that were blocked or failed", () => {
		const r = countExecutorToolCall(executing(), "bash", 1, false);
		assert.equal(r.steer, false);
		assert.equal(r.state.executorToolCalls, 0);
	});
	it("is off at 0 and does not count while planning", () => {
		assert.equal(countExecutorToolCall(executing(), "bash", 0).steer, false);
		assert.equal(countExecutorToolCall(on(), "bash", 1).state.executorToolCalls, 0);
	});
	it("does not steer when a hand-back is already pending", () => {
		const s = onUserInput(executing(), "x", [], true).state;
		assert.equal(countExecutorToolCall(s, "bash", 1).steer, false);
	});
});

describe("checkpoint gate", () => {
	it("refuses every tool but the hand-back from the first assistant message after the steer", () => {
		const steered = countExecutorToolCall(executing(), "bash", 1).state;
		assert.equal(steered.checkpointDue, "sent");
		assert.equal(checkpointRefusal(steered, "bash"), null, "calls already in flight when the steer was sent still run");
		const gated = noteAssistantMessage(steered);
		assert.match(checkpointRefusal(gated, "edit") ?? "", /request_plan_review/);
		assert.equal(checkpointRefusal(gated, "request_plan_review"), null);
	});
	it("opens again when the next run starts, and never applies while planning", () => {
		const gated = noteAssistantMessage(countExecutorToolCall(executing(), "bash", 1).state);
		assert.equal(checkpointRefusal(enterRun(gated, { kind: "plan", planKind: "review" }), "bash"), null);
		assert.equal(checkpointRefusal(enterRun(gated, { kind: "execute" }), "bash"), null);
		assert.equal(noteAssistantMessage(on()).checkpointDue, false);
	});
});

describe("settle", () => {
	it("dispatches a pending transition, otherwise reports workflow done", () => {
		const accepted = acceptPlan(on(), "p");
		assert.ok(accepted.ok);
		assert.equal(onSettled(accepted.state, false).kind, "dispatch");
		assert.deepEqual(onSettled(on(), false), { kind: "done", reason: "completed" });
		assert.deepEqual(onSettled(on(), true), { kind: "done", reason: "aborted" });
		assert.deepEqual(onSettled(initialState(false), false), { kind: "idle" });
	});
	it("a user abort cancels a pending hand-off; only our own abort dispatches", () => {
		const accepted = acceptPlan(on(), "p");
		assert.ok(accepted.ok);
		assert.deepEqual(onSettled(accepted.state, true), { kind: "done", reason: "aborted" });
		const interrupted = onUserInput(executing(), "change", [], true).state;
		assert.deepEqual(onSettled(interrupted, true), { kind: "done", reason: "aborted" }, "user aborted after steering");
		assert.equal(onSettled({ ...interrupted, ownAbort: "interrupt" }, true).kind, "dispatch");
		assert.equal(afterSettle({ ...interrupted, ownAbort: "interrupt" }).ownAbort, false);
	});
	it("a hand-off run starts only for the transition in flight", () => {
		const accepted = acceptPlan(on(), "p");
		assert.ok(accepted.ok && accepted.state.pending);
		assert.equal(checkTransitionStart(accepted.state, 1), false, "not dispatched yet");
		const dispatched = beginDispatch(accepted.state, accepted.state.pending);
		assert.equal(dispatched.pending, null);
		assert.equal(checkTransitionStart(dispatched, 1), true);
		assert.equal(checkTransitionStart(dispatched, 2), false);
		assert.equal(dropPending(dispatched).inFlight, null);
	});
	it("an accepted hand-off leads to exactly one run in the intended phase", () => {
		const accepted = acceptPlan(on(), "p");
		assert.ok(accepted.ok);
		const action = onSettled(accepted.state, false);
		assert.ok(action.kind === "dispatch");
		const dispatched = beginDispatch(accepted.state, action.transition);
		const started = enterRun(dispatched, classifyRunStart({ messageType: "custom", customType: "plan-execute" }), 1);
		assert.equal(started.phase, "execute");
		assert.equal(started.transitionId, 1);
		assert.equal(started.pending, null, "nothing left to dispatch after the run starts");
		assert.equal(started.inFlight, null);
		assert.deepEqual(onSettled(started, false), { kind: "done", reason: "completed" });
	});
});

describe("tool loadout", () => {
	const base = ["read", "bash", "edit", "write", "grep", "mcp__gh__create_issue", "mcp__gh__search"];
	const none = { removed: [], added: [] };
	it("plan removes writers and configured extras, keeps others, adds exit_plan_mode", () => {
		const r = toolsForPhase("plan", base, none, ["write", "edit", "mcp__gh__create_issue"]);
		assert.deepEqual(r.active, ["read", "bash", "grep", "mcp__gh__search", "exit_plan_mode"]);
		assert.deepEqual(r.removed.sort(), ["edit", "mcp__gh__create_issue", "write"]);
		assert.deepEqual(r.added, []);
	});
	it("execute restores removed tools and adds request_plan_review only when the executor can hand back", () => {
		const plan = toolsForPhase("plan", base, none, ["write", "edit"]);
		const exec = toolsForPhase("execute", [...plan.active, "late_mcp_tool"], plan, ["write", "edit"]);
		assert.ok(exec.active.includes("write") && exec.active.includes("edit") && exec.active.includes("late_mcp_tool"));
		assert.ok(!exec.active.includes("request_plan_review") && !exec.active.includes("exit_plan_mode"));
		assert.deepEqual(exec.removed, []);
		const handBack = toolsForPhase("execute", plan.active, plan, ["write", "edit"], [], true);
		assert.deepEqual(handBack.active, [...exec.active.filter((name) => name !== "late_mcp_tool"), "request_plan_review"]);
	});
	it("plan twice is idempotent", () => {
		const a = toolsForPhase("plan", base, none, ["write", "edit"], ["find", "ls"]);
		const b = toolsForPhase("plan", a.active, a, ["write", "edit"], ["find", "ls"]);
		assert.deepEqual(b.active, a.active);
		assert.deepEqual(b.removed.sort(), a.removed.sort());
		assert.deepEqual(b.added.sort(), ["find", "ls"]);
	});
	it("plan adds the search tools that are not active and records only those; execute drops exactly them", () => {
		const before = ["read", "bash", "edit", "write", "ls"];
		const plan = toolsForPhase("plan", before, none, ["write", "edit"], ["grep", "find", "ls"]);
		assert.deepEqual(plan.active, ["read", "bash", "ls", "grep", "find", "exit_plan_mode"]);
		assert.deepEqual(plan.added, ["grep", "find"]);
		const exec = toolsForPhase("execute", plan.active, plan, ["write", "edit"]);
		assert.deepEqual([...exec.active].sort(), [...before].sort());
		assert.deepEqual(exec.added, []);
	});
	it("never adds a search tool the user disabled for planning", () => {
		const plan = toolsForPhase("plan", base, none, ["write", "edit", "find"], ["grep", "find", "ls"]);
		assert.ok(!plan.active.includes("find"));
		assert.deepEqual(plan.added, ["ls"]);
	});
	it("a resumed ledger is not replayed: planning follows the current settings", () => {
		const before = ["read", "bash", "edit", "write"];
		const plan = toolsForPhase("plan", before, none, ["write", "edit"], ["grep", "find", "ls"]);
		// planSearchTools turned off before resuming.
		const off = toolsForPhase("plan", plan.active, plan, ["write", "edit"], []);
		assert.deepEqual(off.active, ["read", "bash", "exit_plan_mode"]);
		assert.deepEqual(off.added, []);
		// grep disabled for planning before resuming: it was added, so the executor must not gain it.
		const noGrep = toolsForPhase("plan", plan.active, plan, ["write", "edit", "grep"], ["grep", "find", "ls"]);
		assert.ok(!noGrep.active.includes("grep"));
		assert.deepEqual([...noGrep.removed].sort(), ["edit", "write"]);
		const exec = toolsForPhase("execute", noGrep.active, noGrep, ["write", "edit", "grep"]);
		assert.deepEqual([...exec.active].sort(), [...before].sort());
		// A ledger written by an older version that lists grep as both added and removed.
		const old = toolsForPhase("execute", noGrep.active, { removed: ["write", "edit", "grep"], added: ["grep", "find", "ls"] }, []);
		assert.deepEqual([...old.active].sort(), [...before].sort());
	});
	it("a tool the user had is removed while planning and given back to the executor", () => {
		const before = ["read", "bash", "edit", "write", "grep"];
		const plan = toolsForPhase("plan", before, none, ["write", "edit", "grep"], ["grep", "find", "ls"]);
		assert.deepEqual([...plan.removed].sort(), ["edit", "grep", "write"]);
		assert.deepEqual(plan.added, ["find", "ls"]);
		const exec = toolsForPhase("execute", plan.active, plan, ["write", "edit", "grep"]);
		assert.deepEqual([...exec.active].sort(), [...before].sort());
	});
	it("off restores everything and drops hand-off tools and added tools", () => {
		assert.deepEqual(toolsWhenOff(["read", "exit_plan_mode", "find"], { removed: ["write"], added: ["find"] }), ["read", "write"]);
	});
});

describe("persistence", () => {
	it("restores the last state entry on the branch and never a pending transition", () => {
		const accepted = acceptPlan(on(), "p");
		assert.ok(accepted.ok);
		const s1 = toPersisted(on(), { removed: ["write"], added: ["grep"] });
		const s2 = toPersisted(enterRun(accepted.state, { kind: "execute" }), { removed: [], added: [] });
		const r = restoreFromBranch(
			[
				{ type: "custom", customType: STATE_ENTRY_TYPE, data: s1 },
				{ type: "message" },
				{ type: "custom", customType: STATE_ENTRY_TYPE, data: s2 },
				{ type: "custom", customType: STATE_ENTRY_TYPE, data: { garbage: true } },
			],
			false,
		);
		assert.ok(r.found);
		assert.equal(r.state.phase, "execute");
		assert.equal(r.state.transitionSeq, 1);
		assert.equal(r.state.pending, null);
		assert.deepEqual(r.tools, { removed: [], added: [] });
	});
	it("reads entries written before addedTools existed", () => {
		const { addedTools: _drop, ...old } = toPersisted(on(), { removed: ["write"], added: [] });
		const r = restoreFromBranch([{ type: "custom", customType: STATE_ENTRY_TYPE, data: old }], false);
		assert.ok(r.found);
		assert.deepEqual(r.tools, { removed: ["write"], added: [] });
	});
	it("falls back to defaults without entries", () => {
		const r = restoreFromBranch([], true);
		assert.equal(r.found, false);
		assert.equal(r.state.enabled, true);
		assert.equal(r.state.phase, "plan");
	});
});
