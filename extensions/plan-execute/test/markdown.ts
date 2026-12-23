/**
 * Small Markdown readers for the doc tests. Every reader returns undefined when the section,
 * table or paragraph is absent; the tests turn that into a failure naming what they expected.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const repo = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

export function readRepoFile(path: string): string | undefined {
	const file = repo(path);
	return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

/** The text of a repository file; throws naming it when it does not exist. */
export function requireRepoFile(path: string): string {
	const text = readRepoFile(path);
	if (text === undefined) throw new Error(`${path} does not exist; the doc checks read it`);
	return text;
}

/** Lines of `text` with fenced code blocks blanked, so `#` lines in code are not headings. */
function proseLines(text: string): string[] {
	let fenced = false;
	return text.split("\n").map((line) => {
		if (/^\s*```/.test(line)) {
			fenced = !fenced;
			return "";
		}
		return fenced ? "" : line;
	});
}

/** The body of the section headed `heading` (any level), up to the next heading of the same or a higher level. */
export function section(text: string | undefined, heading: string): string | undefined {
	if (text === undefined) return undefined;
	const raw = text.split("\n");
	const prose = proseLines(text);
	const start = prose.findIndex((line) => /^#{1,6} /.test(line) && line.replace(/^#+ /, "").trim() === heading);
	if (start < 0) return undefined;
	const level = (prose[start] as string).match(/^#+/)?.[0].length ?? 1;
	let end = prose.length;
	for (let i = start + 1; i < prose.length; i++) {
		const m = (prose[i] as string).match(/^(#{1,6}) /);
		if (m && (m[1] as string).length <= level) {
			end = i;
			break;
		}
	}
	return raw.slice(start + 1, end).join("\n");
}

/** Split a table row on `|`, except inside backticks or after a backslash. */
function cells(row: string): string[] {
	const out: string[] = [];
	let cell = "";
	let code = false;
	const body = row.trim().replace(/^\|/, "").replace(/\|$/, "");
	for (let i = 0; i < body.length; i++) {
		const ch = body[i] as string;
		if (ch === "\\" && body[i + 1] === "|") {
			cell += "|";
			i++;
		} else if (ch === "`") {
			code = !code;
			cell += ch;
		} else if (ch === "|" && !code) {
			out.push(cell.trim());
			cell = "";
		} else cell += ch;
	}
	out.push(cell.trim());
	return out;
}

export interface Table {
	header: string[];
	rows: string[][];
}

/** Every pipe table in `text` (rows may be indented, as inside a list item). */
export function tables(text: string): Table[] {
	const out: Table[] = [];
	const lines = proseLines(text);
	for (let i = 0; i < lines.length; i++) {
		const line = (lines[i] as string).trim();
		const next = (lines[i + 1] ?? "").trim();
		if (!line.startsWith("|") || !/^\|[\s:|-]+\|$/.test(next)) continue;
		const table: Table = { header: cells(line), rows: [] };
		let j = i + 2;
		for (; j < lines.length && (lines[j] as string).trim().startsWith("|"); j++) table.rows.push(cells(lines[j] as string));
		out.push(table);
		i = j - 1;
	}
	return out;
}

/** The first table whose header starts with these cells. */
export function tableWithHeader(text: string | undefined, ...header: string[]): Table | undefined {
	if (text === undefined) return undefined;
	return tables(text).find((t) => header.every((h, i) => t.header[i] === h));
}

/** The contents of every inline code span in `text` (outside fenced code blocks). */
export function codeSpans(text: string): string[] {
	return [
		...proseLines(text)
			.join("\n")
			.matchAll(/`([^`]+)`/g),
	].map((m) => (m[1] as string).replace(/\s*\n\s*/g, " "));
}

/** The text between the first `start` and the next `end` after it (exclusive), if both are present. */
export function between(text: string | undefined, start: string | RegExp, end: string | RegExp): string | undefined {
	if (text === undefined) return undefined;
	const s = typeof start === "string" ? text.indexOf(start) : text.search(start);
	if (s < 0) return undefined;
	const from = s + (typeof start === "string" ? start.length : (text.slice(s).match(start)?.[0].length ?? 0));
	const rest = text.slice(from);
	const e = typeof end === "string" ? rest.indexOf(end) : rest.search(end);
	return e < 0 ? undefined : rest.slice(0, e);
}

/** The body of each fenced code block with this info string. */
export function fencedBlocks(text: string | undefined, info: string): string[] {
	if (text === undefined) return [];
	return [...text.matchAll(/^\s*```(\S*)\n([\s\S]*?)^\s*```/gm)].filter((m) => m[1] === info).map((m) => m[2] as string);
}
