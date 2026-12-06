/**
 * Prompt text. The two role sections live as Markdown files next to this module so they can
 * be read and reviewed on their own; the short hand-off messages are built here.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { BashGuardMode, PromptOverrides } from "./config.ts";
import { REVIEW_TOOL, type ImageAttachment, type ReviewTrigger } from "./state.ts";

/** Tag of the system-prompt section this extension owns. */
export const PROMPT_SECTION = "plan_execute_protocol";

/** Where the planner prompt takes the paragraph describing its `bash` under the configured guard. */
export const BASH_GUARD_PLACEHOLDER = "{{bash_guard}}";

const files = new Map<string, string>();

function load(name: string): string {
	let text = files.get(name);
	if (text === undefined) {
		text = readFileSync(fileURLToPath(new URL(`./prompts/${name}`, import.meta.url)), "utf8").trim();
		files.set(name, text);
	}
	return text;
}

/**
 * The built-in planner prompt for a guard mode: `planner.md` with the matching paragraph from
 * `prompts/bash-guard/` in place of the placeholder (continuation lines indented to sit inside
 * its list item).
 */
export function builtinPlannerPrompt(bashGuard: BashGuardMode): string {
	const paragraph = load(`bash-guard/${bashGuard}.md`).replace(/\n/g, "\n  ");
	return load("planner.md").replace(BASH_GUARD_PLACEHOLDER, paragraph);
}

export interface RolePrompt {
	text: string;
	/** Whether the text came from a configured prompt file. */
	custom: boolean;
	/** SHA-256 of `text`, hex. */
	hash: string;
}

export interface RolePromptSettings {
	bashGuard: BashGuardMode;
	overrides?: PromptOverrides;
}

export function promptHash(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function rolePrompt(text: string, custom: boolean): RolePrompt {
	return { text, custom, hash: promptHash(text) };
}

/** The two prompt sections: a configured file's text verbatim, otherwise the built-in text. */
export function rolePrompts(settings: RolePromptSettings): { planner: RolePrompt; executor: RolePrompt } {
	const planner = settings.overrides?.planner;
	const executor = settings.overrides?.executor;
	return {
		planner: planner ? rolePrompt(planner.text, true) : rolePrompt(builtinPlannerPrompt(settings.bashGuard), false),
		executor: executor ? rolePrompt(executor.text, true) : rolePrompt(load("executor.md"), false),
	};
}

/** First line of the hidden messages that start an executor run, a review turn, and a scheduled-review steer. */
export const HANDOFF_HEADER = "[plan handoff]";
export const REVIEW_HEADER = "[plan review]";
export const CHECKPOINT_HEADER = "[checkpoint]";

export function handoffMessage(plan: string): string {
	return [
		HANDOFF_HEADER,
		"The planner accepted this plan and handed control to you, the executor. Carry it out as described in your instructions.",
		"",
		"<plan>",
		plan.trim(),
		"</plan>",
	].join("\n");
}

export interface ReviewMessageInput {
	trigger: ReviewTrigger;
	report?: string;
	userText: readonly string[];
	userImages: readonly ImageAttachment[];
	cancelledHandoff?: boolean;
}

export function reviewMessage(input: ReviewMessageInput): string {
	const lines = [REVIEW_HEADER];
	if (input.cancelledHandoff) {
		lines.push(
			"The user wrote after you handed off the plan but before the executor started, so the hand-off was cancelled and nothing from the plan has been carried out. Respond to the user's message; hand off again only if the plan still holds.",
		);
	} else if (input.trigger === "user") {
		lines.push(
			"The user wrote while the executor was working. Execution was stopped after the tool calls in progress finished, so the work may be only partly done. Review the conversation and the workspace, then respond to the user's message.",
		);
	} else if (input.trigger === "scheduled") {
		lines.push("Scheduled review: the executor reached its tool-call budget and handed back with a progress report.");
	} else {
		lines.push("The executor handed back with this report.");
	}
	if (input.report?.trim()) {
		lines.push("", "<executor_report>", input.report.trim(), "</executor_report>");
	}
	if (input.userText.length > 0) {
		lines.push("", "<user_message>", input.userText.join("\n\n").trim(), "</user_message>");
	}
	if (input.userImages.length > 0) {
		lines.push(`(${input.userImages.length} image(s) from the user are attached.)`);
	}
	return lines.join("\n");
}

export const CHECKPOINT_TEXT = `${CHECKPOINT_HEADER} Scheduled review: call ${REVIEW_TOOL} now, before any other tool call, with a progress report (done, observed, left, decision needed).`;
