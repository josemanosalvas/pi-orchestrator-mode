/**
 * Links and doc pointers in the repository resolve. Every relative link in a Markdown file points
 * at a file or directory that exists and, for a Markdown target with `#anchor`, at a heading that
 * exists. Every `.md` path that extension code names in a comment or message exists too.
 * docs.test.ts checks what the docs say about the code; this checks only that they point at things.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { repo } from "./markdown.ts";

const ROOT = repo("");
const SKIP = new Set([".git", "node_modules"]);

function walk(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
		if (SKIP.has(d.name)) return [];
		const path = join(dir, d.name);
		return d.isDirectory() ? walk(path) : [path];
	});
}
const FILES = walk(ROOT).map((file) => relative(ROOT, file));

/** The text with fenced code blocks blanked, so links and headings inside them are ignored. */
function withoutFences(text: string): string {
	let fenced = false;
	return text
		.split("\n")
		.map((line) => {
			if (/^\s*(```|~~~)/.test(line)) {
				fenced = !fenced;
				return "";
			}
			return fenced ? "" : line;
		})
		.join("\n");
}

/** GitHub's anchor for a heading: lower case, punctuation dropped, spaces to hyphens. */
function slug(heading: string): string {
	return heading
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/`/g, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s/g, "-");
}

/** The anchors a Markdown file defines; a repeated heading gets -1, -2, and so on. */
function anchors(text: string): Set<string> {
	const seen = new Map<string, number>();
	const out = new Set<string>();
	for (const line of withoutFences(text).split("\n")) {
		const heading = line.match(/^#{1,6}\s+(.*?)\s*#*\s*$/)?.[1];
		if (heading === undefined) continue;
		const base = slug(heading);
		const n = seen.get(base) ?? 0;
		seen.set(base, n + 1);
		out.add(n ? `${base}-${n}` : base);
	}
	return out;
}

describe("links", () => {
	it("anchors follow GitHub's rules", () => {
		assert.deepEqual([...anchors("# A\n## `code` and (punctuation)\n## A\n```\n# B\n```\n")], ["a", "code-and-punctuation", "a-1"]);
	});

	for (const file of FILES.filter((f) => f.endsWith(".md"))) {
		it(`${file}: relative links and anchors resolve`, () => {
			const text = readFileSync(join(ROOT, file), "utf8");
			const problems: string[] = [];
			for (const m of withoutFences(text)
				.replace(/(`+)[^`\n]*?\1/g, (s) => " ".repeat(s.length))
				.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
				const target = m[1] as string;
				if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
				const hash = target.indexOf("#");
				const path = hash < 0 ? target : target.slice(0, hash);
				const anchor = hash < 0 ? "" : decodeURIComponent(target.slice(hash + 1));
				const linked = path === "" ? join(ROOT, file) : resolve(dirname(join(ROOT, file)), decodeURIComponent(path));
				if (!existsSync(linked)) {
					problems.push(`${target}: ${relative(ROOT, linked)} does not exist`);
				} else if (anchor && linked.endsWith(".md") && statSync(linked).isFile() && !anchors(readFileSync(linked, "utf8")).has(anchor.toLowerCase())) {
					problems.push(`${target}: ${relative(ROOT, linked)} has no heading with anchor #${anchor}`);
				}
			}
			assert.deepEqual(problems, []);
		});
	}

	it("Markdown docs named in extension code exist", () => {
		const sources = FILES.filter((f) => /^extensions\/plan-execute\/[^/]+\.ts$/.test(f) || f === "extensions/plan-execute/test/require-node.mjs");
		const seen = new Set<string>();
		const missing: string[] = [];
		for (const file of sources) {
			const text = readFileSync(join(ROOT, file), "utf8");
			for (const m of text.matchAll(/(?<![\w./:-])((?:[\w-][\w.-]*\/)+[\w-][\w.-]*\.md)(?![\w/-])/g)) {
				const path = m[1] as string;
				seen.add(`${file} -> ${path}`);
				if (!existsSync(join(ROOT, path))) missing.push(`${file}: names ${path}, which does not exist`);
			}
		}
		assert.ok(
			seen.has("extensions/plan-execute/index.ts -> docs/pi-extension.md"),
			"the scan no longer sees the pointer to docs/pi-extension.md; it is broken",
		);
		assert.deepEqual(missing, []);
	});
});
