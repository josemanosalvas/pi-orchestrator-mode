import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const SOURCES = readdirSync(here("")).filter((f) => f.endsWith(".ts"));
const source = (file: string) => readFileSync(here(file), "utf8");
/** Module specifiers of static imports/exports (side-effect ones too) and literal dynamic imports. */
const specifiers = (src: string) =>
	[...src.matchAll(/^\s*(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]/gm), ...src.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)].map(
		(m) => m[1] as string,
	);
const imports = (file: string) => specifiers(source(file));

describe("architecture", () => {
	it("reads every import form: either quote, multi-line, side-effect, re-export, dynamic", () => {
		const src = [
			'import a from "./a.ts";',
			"import { b,\n\tc } from './b.ts';",
			"import 'node:fs';",
			'export { d } from "typebox";',
			"const e = await import('@earendil-works/x');",
			'export const f = "not-a-module";',
		].join("\n");
		assert.deepEqual(specifiers(src).sort(), ["./a.ts", "./b.ts", "@earendil-works/x", "node:fs", "typebox"]);
	});

	it("found the extension's modules", () => {
		assert.ok(SOURCES.includes("index.ts") && SOURCES.includes("state.ts"), SOURCES.join(", "));
	});

	it("state.ts is a pure state machine: it imports only sibling modules, nothing from Pi or Node", () => {
		const outside = imports("state.ts").filter((spec) => !spec.startsWith("./"));
		assert.deepEqual(outside, []);
	});

	it("index.ts is the only module that imports Pi or typebox", () => {
		for (const file of SOURCES.filter((f) => f !== "index.ts")) {
			const pi = imports(file).filter((spec) => spec.startsWith("@earendil-works/") || spec === "typebox");
			assert.deepEqual(pi, [], file);
		}
	});

	it("no model id lives in shipped source, prompts or examples; models come from the user's config", () => {
		const shipped = [
			...SOURCES,
			...readdirSync(here("prompts"), { recursive: true, encoding: "utf8" })
				.filter((f) => f.endsWith(".md"))
				.map((f) => `prompts/${f}`),
			...readdirSync(here("examples")).map((f) => `examples/${f}`),
		];
		const modelId = /\b(?:claude|gpt|gemini|llama|mistral|grok|deepseek|qwen)-[\w.-]+|\b(?:opus|sonnet|haiku)-\d/gi;
		for (const file of shipped) assert.deepEqual(source(file).match(modelId) ?? [], [], file);
	});
});
