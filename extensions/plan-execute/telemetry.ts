/**
 * JSONL telemetry. One record per line; every record has `type`, `ts` (ms since epoch) and
 * `sessionId`. Writes are synchronous appends so a headless driver that sees a
 * `workflow_done` record can rely on every earlier record already being on disk.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface UsageRecord {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	/** Reasoning tokens (a subset of output) when the provider reports them; absent otherwise. */
	reasoning?: number;
}

export interface PromptUse {
	custom: boolean;
	hash: string;
}

export type TelemetryRecord =
	| {
			type: "assistant_message";
			/** Whether the loop was on; with it off, `phase` is just the idle default. */
			enabled: boolean;
			phase: "plan" | "execute";
			planKind?: "user" | "review";
			transitionId: number;
			provider: string;
			model: string;
			thinking?: string;
			stopReason?: string;
			usage: UsageRecord;
			cost?: number;
			messageTimestamp?: number;
	  }
	| {
			type: "transition";
			transitionId: number;
			from: "plan" | "execute";
			to: "execute" | "review";
			trigger: "plan" | "executor" | "scheduled" | "user" | "final";
			provider: string;
			model: string;
	  }
	| { type: "transition_failed"; transitionId: number; to: "execute" | "review" | "plan"; error: string }
	| { type: "checkpoint_steer"; transitionId: number; executorToolCalls: number }
	| {
			type: "plan_fingerprint";
			transitionId: number;
			planKind: "user" | "review";
			at: "start" | "end";
			hash?: string;
			statusLines?: number;
			/** Only on "end": whether the workspace changed since the matching "start". */
			changed?: boolean;
	  }
	| { type: "bash_blocked"; phase: "plan"; command: string }
	| {
			/** Written when the config is loaded (session start, reload). */
			type: "session_config";
			enabled: boolean;
			bashGuard: "allowlist" | "off";
			review: "never" | "stuck" | "final";
			/** `custom`: the section came from a configured prompt file. `hash`: SHA-256 of the section text. */
			plannerPrompt: PromptUse;
			executorPrompt: PromptUse;
	  }
	| {
			type: "workflow_done";
			enabled: boolean;
			reason: "completed" | "aborted" | "switch_failed";
			phase: "plan" | "execute";
			transitionId: number;
	  };

export type TelemetryWrite = TelemetryRecord & { ts: number; sessionId: string };

export class Telemetry {
	private path: string | undefined;
	private sessionId = "";
	private failed = false;

	configure(path: string | undefined, sessionId: string): void {
		this.path = path;
		this.sessionId = sessionId;
		this.failed = false;
	}

	get enabled(): boolean {
		return this.path !== undefined;
	}

	write(record: TelemetryRecord): void {
		if (!this.path || this.failed) return;
		const line: TelemetryWrite = { ...record, ts: Date.now(), sessionId: this.sessionId };
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			appendFileSync(this.path, `${JSON.stringify(line)}\n`, "utf8");
		} catch (error) {
			this.failed = true;
			throw error;
		}
	}
}

export function usageFrom(value: unknown): UsageRecord {
	const u = (value ?? {}) as Partial<Record<keyof UsageRecord, unknown>>;
	const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
	const out: UsageRecord = {
		input: num(u.input),
		output: num(u.output),
		cacheRead: num(u.cacheRead),
		cacheWrite: num(u.cacheWrite),
		totalTokens: num(u.totalTokens),
	};
	if (typeof u.reasoning === "number" && Number.isFinite(u.reasoning)) out.reasoning = u.reasoning;
	return out;
}
