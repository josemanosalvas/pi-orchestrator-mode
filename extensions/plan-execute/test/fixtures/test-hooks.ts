/**
 * Test-only Pi extension, loaded before plan-execute so its handlers run first. Lifecycle tests
 * install callbacks on `globalThis.__planExecuteTestHooks` to act at moments a session
 * subscriber cannot reach (while a run is starting, while a model switch is in progress).
 */
import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionContext, ModelSelectEvent } from "@earendil-works/pi-coding-agent";

export interface TestHooks {
	/** Runs on session_start before plan-execute's handler, with this extension's API. */
	sessionStart?: (pi: ExtensionAPI, ctx: ExtensionContext) => Promise<void> | void;
	beforeAgentStart?: (event: BeforeAgentStartEvent, ctx: ExtensionContext) => Promise<void> | void;
	modelSelect?: (event: ModelSelectEvent, ctx: ExtensionContext) => Promise<void> | void;
}

const g = globalThis as { __planExecuteTestHooks?: TestHooks };

export default function testHooks(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		await g.__planExecuteTestHooks?.sessionStart?.(pi, ctx);
	});
	pi.on("before_agent_start", async (event, ctx) => {
		await g.__planExecuteTestHooks?.beforeAgentStart?.(event, ctx);
	});
	pi.on("model_select", async (event, ctx) => {
		await g.__planExecuteTestHooks?.modelSelect?.(event, ctx);
	});
}
