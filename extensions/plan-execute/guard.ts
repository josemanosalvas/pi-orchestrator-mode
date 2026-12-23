/**
 * Plan-phase bash guard: a small, conservative allowlist. Best effort for a cooperative model,
 * not a sandbox.
 *
 * Part of the basic program list descends from the `isSafeCommand` helper in Pi's plan-mode
 * example extension (MIT; notice in THIRD_PARTY_NOTICES.md at the repository root).
 *
 * The planner reads and searches files with Pi's read-only tools (`read`, plus `grep`, `find` and
 * `ls`, which the extension activates while planning when Pi has them registered), so plan-phase
 * bash only needs read-only git and the project's observe commands (tests, type checks, linters).
 * Everything else is refused, including many harmless one-liners: a program is on the list only
 * when no flag of it writes a file or runs another program, so the guard never has to reason
 * about per-flag behaviour of tools like sed, awk, find or sort.
 *
 * Accepted shell grammar: simple commands joined by `&&`, `||`, `;`, `|`, `|&` and newlines,
 * with single quotes, double quotes, backslash escapes and `#` comments. Refused outright:
 * command and process substitution, backticks, `$` expansion outside single quotes, subshells
 * and grouping, here-documents, unquoted `{` or `}` (brace expansion), leading `NAME=value`
 * assignments, background `&`, a program given as a path, and every redirection except `2>&1`
 * and redirections to `/dev/null`.
 *
 * What it cannot catch is listed in docs/pi-extension.md ("Limitations").
 */

export interface GuardOptions {
	mode: "allowlist" | "off";
	/** Command prefixes the project allows while planning, e.g. "npm test" or "make check". */
	observe: readonly string[];
	/**
	 * Read-only file tools the planner has right now (`read`, `grep`, `find`, `ls`), named in the
	 * refusal message. Absent or empty: the message names none.
	 */
	readTools?: readonly string[];
}

export type GuardVerdict = { allowed: true } | { allowed: false; reason: string };

function listWords(words: readonly string[]): string {
	return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function hint(readTools: readonly string[] | undefined): string {
	const tools = (readTools ?? []).filter((t) => ["read", "grep", "find", "ls"].includes(t));
	const searches = tools.some((t) => t !== "read");
	const use =
		tools.length > 0
			? `Use the ${listWords(tools)} tool${tools.length === 1 ? "" : "s"} to ${searches ? "read and search files" : "read files (git grep and git ls-files search tracked files)"}; `
			: "To search tracked files use git grep and git ls-files; ";
	return (
		"While planning, bash runs only read-only git, a few basic programs (" +
		"ls, cat, head, tail, wc, grep, cut, tr, …) and the project's observe commands. " +
		`${use}anything that changes the workspace belongs in the plan.`
	);
}

function blockedWith(reason: string, readTools?: readonly string[]): GuardVerdict {
	return { allowed: false, reason: `Planning is read-only: ${reason} ${hint(readTools)}` };
}

// ---------------------------------------------------------------------------
// Shell tokenizer
// ---------------------------------------------------------------------------

interface Word {
	text: string;
	/** The word contains a glob character (`*`, `?`, `[`) that is neither quoted nor escaped. */
	glob: boolean;
}

type Token = { kind: "word"; word: Word } | { kind: "sep" } | { kind: "redirect"; op: string; target?: string };

type Tokenized = { ok: true; tokens: Token[] } | { ok: false; reason: string };

const SUBSTITUTION = "command substitution ($(...) or backticks) is not allowed while planning.";
const EXPANSION = "`$` expansion is not allowed while planning (put literal text in single quotes).";

function tokenize(command: string): Tokenized {
	const tokens: Token[] = [];
	let text = "";
	let quoted = false;
	let glob = false;
	let inWord = false;
	/** A redirection waiting for its target word. */
	let pendingRedirect: { op: string } | undefined;
	const flush = (): Tokenized | undefined => {
		if (!inWord) return undefined;
		if (pendingRedirect) {
			tokens.push({ kind: "redirect", op: pendingRedirect.op, target: text });
			pendingRedirect = undefined;
		} else {
			tokens.push({ kind: "word", word: { text, glob } });
		}
		text = "";
		quoted = false;
		glob = false;
		inWord = false;
		return undefined;
	};
	const pushOperatorToken = (token: Token) => {
		if (pendingRedirect) {
			// A redirection with no target (`ls >`, `ls > ;`): bash refuses it; so do we.
			tokens.push({ kind: "redirect", op: pendingRedirect.op });
			pendingRedirect = undefined;
		}
		tokens.push(token);
	};
	let i = 0;
	while (i < command.length) {
		const c = command[i] as string;
		const next = command[i + 1];
		if (c === "'") {
			const end = command.indexOf("'", i + 1);
			if (end < 0) return { ok: false, reason: "the command has an unterminated quote." };
			text += command.slice(i + 1, end);
			quoted = true;
			inWord = true;
			i = end + 1;
			continue;
		}
		if (c === '"') {
			let j = i + 1;
			let part = "";
			for (; j < command.length && command[j] !== '"'; j++) {
				const d = command[j] as string;
				if (d === "`") return { ok: false, reason: SUBSTITUTION };
				if (d === "$") return { ok: false, reason: command[j + 1] === "(" ? SUBSTITUTION : EXPANSION };
				if (d === "\\" && j + 1 < command.length && '"\\$`\n'.includes(command[j + 1] as string)) {
					if (command[j + 1] !== "\n") part += command[j + 1];
					j++;
					continue;
				}
				part += d;
			}
			if (j >= command.length) return { ok: false, reason: "the command has an unterminated quote." };
			text += part;
			quoted = true;
			inWord = true;
			i = j + 1;
			continue;
		}
		if (c === "\\") {
			if (next === "\n") {
				i += 2;
				continue;
			}
			if (next !== undefined) text += next;
			quoted = true;
			inWord = true;
			i += 2;
			continue;
		}
		if (c === "#" && !inWord) {
			// A comment runs to the end of the line.
			const end = command.indexOf("\n", i);
			i = end < 0 ? command.length : end;
			continue;
		}
		if (c === "`") return { ok: false, reason: SUBSTITUTION };
		if (c === "$") return { ok: false, reason: next === "(" ? SUBSTITUTION : EXPANSION };
		if ((c === "<" || c === ">") && next === "(") {
			return { ok: false, reason: "process substitution is not allowed while planning." };
		}
		if (c === "(" || c === ")") return { ok: false, reason: "subshells and grouping are not allowed while planning." };
		if (c === "{" || c === "}") {
			return {
				ok: false,
				reason: "unquoted `{` or `}` (brace expansion or grouping) is not allowed while planning; quote the word, e.g. 'HEAD@{1}'.",
			};
		}
		if (c === " " || c === "\t" || c === "\r") {
			flush();
			i++;
			continue;
		}
		if (c === "\n" || c === ";") {
			flush();
			pushOperatorToken({ kind: "sep" });
			i++;
			continue;
		}
		if (c === "&" && next !== "&" && next !== ">") {
			return { ok: false, reason: "background jobs (`&`) are not allowed while planning." };
		}
		if (c === "&" && next === "&") {
			flush();
			pushOperatorToken({ kind: "sep" });
			i += 2;
			continue;
		}
		if (c === "|") {
			flush();
			pushOperatorToken({ kind: "sep" });
			i += next === "|" || next === "&" ? 2 : 1;
			continue;
		}
		if (c === ">" || c === "<" || c === "&") {
			// A leading file-descriptor number belongs to the redirection (`2>`), not to a word.
			let fd = "";
			if (inWord && !quoted && /^\d+$/.test(text)) {
				fd = text;
				text = "";
				inWord = false;
				glob = false;
			}
			flush();
			let j = i;
			let op = "";
			while (j < command.length && "<>&|".includes(command[j] as string)) {
				op += command[j];
				j++;
			}
			// `>&1`, `2>&1`: the descriptor is part of the operator, never a quoted word.
			if (op.endsWith("&") && op !== "&") {
				while (j < command.length && /[0-9-]/.test(command[j] as string)) {
					op += command[j];
					j++;
				}
			}
			if (op.startsWith("<<")) return { ok: false, reason: "here-documents and here-strings are not allowed while planning." };
			if (pendingRedirect) return { ok: false, reason: "the command has a redirection without a target." };
			const full = fd + op;
			if (/&[0-9-]*$/.test(op) && !op.startsWith("&")) {
				tokens.push({ kind: "redirect", op: full, target: "" });
			} else {
				pendingRedirect = { op: full };
			}
			i = j;
			continue;
		}
		// This branch sees only unquoted, unescaped characters, so a glob here is a glob even when
		// other parts of the word are quoted (`''--out*`).
		if (c === "*" || c === "?" || c === "[") glob = true;
		text += c;
		inWord = true;
		i++;
	}
	flush();
	if (pendingRedirect) tokens.push({ kind: "redirect", op: pendingRedirect.op });
	return { ok: true, tokens };
}

interface Segment {
	words: Word[];
	redirects: { op: string; target?: string }[];
}

function segmentsOf(tokens: Token[]): Segment[] {
	const segments: Segment[] = [];
	let current: Segment = { words: [], redirects: [] };
	for (const token of tokens) {
		if (token.kind === "sep") {
			if (current.words.length > 0 || current.redirects.length > 0) segments.push(current);
			current = { words: [], redirects: [] };
		} else if (token.kind === "redirect") {
			current.redirects.push({ op: token.op, target: token.target });
		} else {
			current.words.push(token.word);
		}
	}
	if (current.words.length > 0 || current.redirects.length > 0) segments.push(current);
	return segments;
}

/** `2>&1`, or a redirection to `/dev/null` (`>`, `>>`, `2>`, `&>`, `<`, …). */
function harmlessRedirect(r: { op: string; target?: string }): boolean {
	if (r.op === "2>&1") return true;
	return /^\d*(>|>>|<)$|^&>>?$/.test(r.op) && r.target === "/dev/null";
}

// ---------------------------------------------------------------------------
// Programs
// ---------------------------------------------------------------------------

/**
 * Programs that, by their documentation (GNU coreutils, GNU grep, GNU which, bash builtins), have
 * no option that writes a file or runs another program. Their arguments are not checked.
 * `echo` is here only because output redirection is refused separately.
 *
 * The bash builtins among them (`pwd`, `echo`, `true`, `false`; see `help <name>`) assign no
 * variable, evaluate no arithmetic and run nothing. Left out on purpose: `printf` (`-v` assigns
 * any variable, PATH included), `test` and `[` (`-v 'a[$(…)]'` evaluates the subscript
 * arithmetically and runs the substitution, even inside single quotes), and `cd` (assigns PWD
 * and OLDPWD, and would make observe commands run another directory's project code; use
 * `git -C <dir>`).
 */
export const BASIC_PROGRAMS: readonly string[] = Object.freeze([
	"pwd",
	"ls",
	"cat",
	"head",
	"tail",
	"wc",
	"grep",
	"cut",
	"tr",
	"stat",
	"realpath",
	"basename",
	"dirname",
	"uname",
	"which",
	"echo",
	"true",
	"false",
]);

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/**
 * Long options refused in every git subcommand, matched with git's abbreviation rule (a unique
 * prefix of a long option selects it): they write a file (`--output`), run a configured program
 * (`--ext-diff`, `--textconv`, `--filters`, `--open-files-in-pager`, `--show-signature` runs
 * gpg), or name a program to run (`--upload-pack`, `--receive-pack`, `--exec`).
 */
export const GIT_DENIED_LONG: readonly string[] = Object.freeze([
	"output",
	"ext-diff",
	"textconv",
	"filters",
	"open-files-in-pager",
	"show-signature",
	"upload-pack",
	"receive-pack",
	"exec",
	"edit",
]);

/** Subcommands whose forms are checked only against the denied options above. */
export const GIT_READ_ONLY: ReadonlySet<string> = new Set([
	"status",
	"log",
	"show",
	"diff",
	"blame",
	"grep",
	"rev-parse",
	"describe",
	"shortlog",
	"ls-files",
	"ls-tree",
	"cat-file",
	"merge-base",
	"name-rev",
	"for-each-ref",
	"show-ref",
	"rev-list",
	"count-objects",
	"cherry",
	"range-diff",
	"version",
]);

/** Subcommands allowed only in the listing forms checked below. */
export const GIT_LIST_FORMS: ReadonlySet<string> = new Set(["branch", "tag", "remote", "stash", "worktree", "config", "reflog"]);

/** Real git options that are also prefixes of a denied one; an exact match wins in git. */
export const GIT_EXACT_OPTIONS: ReadonlySet<string> = new Set(["text", "filter"]);

function deniedLong(arg: string): string | undefined {
	if (!arg.startsWith("--") || arg === "--") return undefined;
	const name = arg.slice(2).split("=")[0] as string;
	if (name === "" || GIT_EXACT_OPTIONS.has(name)) return undefined;
	return GIT_DENIED_LONG.find((denied) => denied.startsWith(name));
}

/** Options before `--` (git treats everything after it as paths). */
function optionArgs(args: string[]): string[] {
	const end = args.indexOf("--");
	return end < 0 ? args : args.slice(0, end);
}

/**
 * `-h`, `--help`, `--help-all` and their abbreviations (`--he`, `--h`). `--help` shows help through
 * man or a browser (runs a program). `-h` only prints usage; it is refused too, in every position,
 * so that one rule covers all of git's help.
 */
function isGitHelp(arg: string): boolean {
	return arg === "-h" || (arg.length > 2 && arg.startsWith("--") && ("help".startsWith(arg.slice(2)) || "help-all".startsWith(arg.slice(2))));
}

const GIT_GLOBAL_OPTIONS = "-C <dir>, --no-pager, -P, --no-optional-locks and --version";

function checkGit(words: Word[]): string | undefined {
	const args = words.map((w) => w.text);
	if (words.some((w) => w.glob)) {
		return "unquoted glob characters (* ? [) in a git command can expand to file names that git reads as options; quote the pattern";
	}
	const help = args.find(isGitHelp);
	if (help === "-h") return "git -h is not allowed while planning (it only prints usage; git help is not available while planning)";
	if (help) return `git ${help} shows help through man or a browser (runs a program); git help is not available while planning`;
	let i = 0;
	while (i < args.length) {
		const arg = args[i] as string;
		if (arg === "-C") {
			if (args[i + 1] === undefined) return "git -C needs a directory";
			i += 2;
			continue;
		}
		if (arg === "--no-pager" || arg === "-P" || arg === "--no-optional-locks") {
			i++;
			continue;
		}
		if (arg === "--version" && i === args.length - 1) return undefined;
		if (arg.startsWith("-")) return `git ${arg} is not allowed while planning (the only global options allowed are ${GIT_GLOBAL_OPTIONS})`;
		break;
	}
	const sub = args[i];
	if (sub === undefined) return undefined;
	const rest = args.slice(i + 1);
	for (const arg of rest) {
		// gpg signature checks run a program: `--format=%G?`, `%(signature)`.
		if (arg.includes("%G") || arg.includes("%(signature")) return "git signature placeholders run gpg";
	}
	for (const arg of optionArgs(rest)) {
		const denied = deniedLong(arg);
		if (denied) return `git ${sub} --${denied} writes a file or runs a program`;
	}
	if (GIT_READ_ONLY.has(sub)) return sub === "grep" ? checkGitGrep(rest) : undefined;
	if (!GIT_LIST_FORMS.has(sub)) return `git ${sub} is not on the planning list of read-only git commands`;
	switch (sub) {
		case "branch":
			return checkListing("branch", rest, BRANCH_LIST);
		case "tag":
			return checkListing("tag", rest, TAG_LIST);
		case "remote":
			return checkRemote(rest);
		case "stash":
			return rest[0] === "list" || rest[0] === "show" ? undefined : "only git stash list and git stash show are allowed while planning";
		case "worktree":
			return rest[0] === "list" && rest.slice(1).every((a) => ["--porcelain", "-v", "--verbose", "-z"].includes(a))
				? undefined
				: "only git worktree list is allowed while planning";
		case "config":
			return checkConfig(rest);
		case "reflog": {
			const action = rest.find((a) => !a.startsWith("-"));
			return action === undefined || action === "show" || action === "exists"
				? undefined
				: "only git reflog, git reflog show and git reflog exists are allowed while planning";
		}
	}
	return `git ${sub} is not on the planning list of read-only git commands`;
}

/**
 * git grep: `-O[<pager>]` / `--open-files-in-pager` opens files in a pager (runs a program).
 * Short options are read as a cluster; a letter that takes a value ends it, so letters inside
 * the value (`-eOops`) are not options.
 */
function checkGitGrep(args: string[]): string | undefined {
	const valued = new Set(["e", "f", "A", "B", "C", "m"]);
	const opts = optionArgs(args);
	for (let i = 0; i < opts.length; i++) {
		const arg = opts[i] as string;
		if (!/^-[^-]/.test(arg)) continue;
		for (let j = 1; j < arg.length; j++) {
			const letter = arg[j] as string;
			if (letter === "O") return "git grep -O opens files in a pager";
			if (valued.has(letter)) {
				if (j === arg.length - 1) i++;
				break;
			}
		}
	}
	return undefined;
}

interface ListingForm {
	/** Options that list or filter, with no value. */
	flags: string[];
	/** Short letters that may be combined (`-av`). */
	letters: string;
	/** Options that take a value (`--sort=k` or `--sort k`). */
	valued: string[];
	/** Filters with an optional commit (`--contains [<commit>]`); they imply list mode. */
	filters: string[];
	/** Short options with an attached optional value (`-n5`). */
	attached: string[];
	/** Options that put the command in list mode, so patterns are allowed. */
	list: string[];
}

const BRANCH_LIST: ListingForm = {
	flags: [
		"--list",
		"-l",
		"-a",
		"--all",
		"-r",
		"--remotes",
		"-v",
		"-vv",
		"--verbose",
		"-i",
		"--ignore-case",
		"--show-current",
		"--color",
		"--no-color",
		"--no-column",
		"--omit-empty",
		"--no-abbrev",
		"-q",
		"--quiet",
	],
	letters: "alrvi",
	valued: ["--points-at", "--sort", "--format", "--abbrev", "--column", "--color"],
	filters: ["--contains", "--no-contains", "--merged", "--no-merged", "--points-at"],
	attached: [],
	list: ["--list", "-l"],
};

const TAG_LIST: ListingForm = {
	flags: ["--list", "-l", "-i", "--ignore-case", "--color", "--no-color", "--no-column", "--omit-empty"],
	letters: "li",
	valued: ["--points-at", "--sort", "--format", "--column", "--color"],
	filters: ["--contains", "--no-contains", "--merged", "--no-merged", "--points-at"],
	attached: ["-n"],
	list: ["--list", "-l", "-n"],
};

/**
 * `git branch` / `git tag`: every option must be a listing option; a name (positional argument)
 * is allowed only in list mode, where it is a pattern instead of a branch or tag to create.
 */
function checkListing(sub: string, args: string[], form: ListingForm): string | undefined {
	let list = false;
	const names: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (arg === "--") {
			names.push(...args.slice(i + 1));
			break;
		}
		if (!arg.startsWith("-")) {
			names.push(arg);
			continue;
		}
		const name = arg.split("=")[0] as string;
		if (form.list.some((l) => arg === l || (form.attached.includes(l) && arg.startsWith(l)))) list = true;
		if (form.flags.includes(arg)) continue;
		if (form.filters.includes(name)) {
			list = true;
			const value = args[i + 1];
			if (!arg.includes("=") && value !== undefined && !value.startsWith("-")) i++;
			continue;
		}
		if (form.valued.includes(name)) {
			if (!arg.includes("=") && ["--sort", "--format"].includes(name)) i++;
			continue;
		}
		if (form.attached.some((a) => arg.startsWith(a) && /^\d*$/.test(arg.slice(a.length)))) continue;
		if (/^-[a-zA-Z]+$/.test(arg) && [...arg.slice(1)].every((ch) => form.letters.includes(ch))) {
			if (arg.includes("l")) list = true;
			continue;
		}
		return `git ${sub} ${arg} is not a listing option`;
	}
	if (names.length > 0 && !list) return `git ${sub} ${names[0]} would create a ${sub}; list with git ${sub} --list <pattern>`;
	return undefined;
}

function checkRemote(args: string[]): string | undefined {
	if (args.every((a) => a === "-v" || a === "--verbose")) return undefined;
	if (args[0] === "get-url" && args.slice(1).every((a) => !a.startsWith("-") || a === "--push" || a === "--all")) {
		return undefined;
	}
	return "only git remote, git remote -v and git remote get-url are allowed while planning";
}

/** Options of `git config` that read (scope, type, output format), and those taking a value. */
const CONFIG_READ_FLAGS = [
	"--global",
	"--system",
	"--local",
	"--worktree",
	"--show-origin",
	"--show-scope",
	"--show-names",
	"--name-only",
	"-z",
	"--null",
	"--bool",
	"--int",
	"--bool-or-int",
	"--path",
	"--expiry-date",
	"--includes",
	"--no-includes",
	"--all",
	"--regexp",
	"--fixed-value",
];
const CONFIG_VALUED = ["--file", "-f", "--blob", "--type", "--default", "--value", "--url"];
const CONFIG_LEGACY_ACTIONS = ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "--list", "-l"];

/**
 * `git config`: the new syntax with `get` or `list` as the first argument, or the legacy syntax
 * with exactly one reading action (`--get…`, `--list`). Any other option or form can write.
 */
function checkConfig(args: string[]): string | undefined {
	const reject = "git config is allowed only as git config get/list or with --get…/--list";
	const isNew = args[0] === "get" || args[0] === "list";
	const rest = isNew ? args.slice(1) : args;
	let actions = 0;
	const names: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i] as string;
		if (!arg.startsWith("-")) {
			names.push(arg);
			continue;
		}
		const name = arg.split("=")[0] as string;
		if (!isNew && CONFIG_LEGACY_ACTIONS.includes(arg)) {
			actions++;
			continue;
		}
		if (CONFIG_READ_FLAGS.includes(arg)) continue;
		if (CONFIG_VALUED.includes(name)) {
			if (!arg.includes("=")) i++;
			continue;
		}
		return `${reject} (${arg} is not a reading option)`;
	}
	if (isNew) return args[0] === "list" && names.length > 0 ? reject : undefined;
	if (actions !== 1) return reject;
	return names.length <= 2 ? undefined : reject;
}

// ---------------------------------------------------------------------------
// Observe commands
// ---------------------------------------------------------------------------

/** A leading `NAME=value` (or `NAME+=value`) assignment word. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/** The flag table frozen, its program lists included (exported constants are read-only at run time too). */
function frozenFlags(table: Record<string, readonly string[] | "any">): Readonly<Record<string, readonly string[] | "any">> {
	for (const programs of Object.values(table)) if (programs !== "any") Object.freeze(programs);
	return Object.freeze(table);
}

/**
 * Flags allowed after an observe command, in any position (also after `--`), and the programs
 * each one is allowed for. The program is the first word of the configured entry (`pytest` for
 * `python -m pytest`). An entry starting with `npx`, `pnpm dlx`, `yarn dlx` or `bunx` has that
 * runner as its program, not a guess at the package it runs, so it gets only `--`. A flag is
 * listed for a program only when its meaning there was checked: run against node (`-v`,
 * `--test-name-pattern`) and npm (`--`), taken from each tool's documentation for the rest
 * (pytest, go `help testflag` / `help build`, cargo, ruff, mypy, mocha, jest, vitest). Each one
 * only selects tests, changes what is reported or prints a version.
 * - `--`: separator. After `npm test --` (pnpm, yarn) every word goes to the project's script,
 *   whose flags cannot be checked, so npm, pnpm and yarn (and npx, bunx) get no other flag:
 *   `-run`, for example, is Go's test filter but jest reads it as `-r -u -n` (`-u` updates
 *   snapshots).
 * - `-v`, `-vv`, `--verbose`, `-q`, `--quiet`: verbosity (`node -v` prints the version).
 * - `-k` (pytest), `-run` (go), `--grep` (mocha), `--test-name-pattern` (node),
 *   `--testNamePattern` (jest, vitest): test filters. Their value is a separate plain word, or
 *   attached with `=` for the long ones and `-run`.
 * Every other `-`/`--` argument is refused: flags write reports (`--junitxml`, `-coverprofile`),
 * rewrite sources (`--fix`, `--add-noqa`), delete (`--basetemp`) or run programs (`-exec`,
 * `--import`, `--config`), and the same spelling means different things in different tools.
 */
export const OBSERVE_FLAGS: Readonly<Record<string, readonly string[] | "any">> = frozenFlags({
	"--": "any",
	"-v": ["node", "pytest", "go", "cargo", "ruff", "mypy"],
	"-vv": ["pytest", "cargo"],
	"--verbose": ["pytest", "cargo", "ruff", "mypy"],
	"-q": ["pytest", "cargo", "ruff"],
	"--quiet": ["pytest", "cargo", "ruff"],
	"-k": ["pytest"],
	"-run": ["go"],
	"--grep": ["mocha"],
	"--test-name-pattern": ["node"],
	"--testNamePattern": ["jest", "vitest"],
});
const OBSERVE_VALUED = ["-run", "--grep", "--test-name-pattern", "--testNamePattern"];

function flagAllowed(flag: string, program: string): boolean {
	const programs = OBSERVE_FLAGS[flag];
	return programs === "any" || (programs !== undefined && programs.includes(program));
}

/** The program whose flags follow a configured entry (its words). */
function observeProgram(words: readonly string[]): string {
	const [first = "", second, third] = words;
	if ((first === "python" || first === "python3") && second === "-m" && third) return third;
	return first;
}

/** Programs whose extra words are not paths or test names (make: targets and VAR=value). */
const OBSERVE_NO_EXTRA_ARGS = new Set(["make"]);

/**
 * Why the arguments after a matched observe prefix are not allowed, or undefined. Allowed: plain
 * words (paths, package patterns, test names, a flag's value) that do not start with `-` or `@`
 * (an argument file splices in options) and contain no `=` (an assignment) and no unquoted glob
 * (which can expand to a file named like a flag), and the flags `OBSERVE_FLAGS` allows for the
 * program.
 */
function observeExtrasProblem(program: string, extras: readonly Word[]): string | undefined {
	if (extras.length > 0 && OBSERVE_NO_EXTRA_ARGS.has(program)) {
		return `\`${extras[0]?.text}\`: ${program} takes no arguments beyond the configured command (they are targets or variable assignments)`;
	}
	for (const word of extras) {
		const arg = word.text;
		if (word.glob) return `\`${arg}\`: unquoted glob characters can expand to file names read as flags; quote the pattern`;
		if (arg.startsWith("-")) {
			if (flagAllowed(arg, program)) continue;
			if (OBSERVE_VALUED.some((flag) => arg.startsWith(`${flag}=`) && flagAllowed(flag, program))) continue;
			const allowed = Object.keys(OBSERVE_FLAGS).filter((flag) => flagAllowed(flag, program));
			return `\`${arg}\` is not one of the flags allowed after ${program} (${allowed.join(" ")})`;
		}
		if (arg.startsWith("@")) return `\`${arg}\`: an argument file can add any flag`;
		if (arg.includes("=")) return `\`${arg}\`: an argument with \`=\` can be a variable assignment`;
	}
	return undefined;
}

/**
 * The words of a configured observe entry, split with the same tokenizer as the submitted command
 * (so quoting means the same in both). An entry that is not one simple command is refused.
 */
export function observeEntryWords(entry: string): { ok: true; words: string[] } | { ok: false; reason: string } {
	const tokenized = tokenize(entry);
	if (!tokenized.ok) return { ok: false, reason: tokenized.reason };
	const words: string[] = [];
	for (const token of tokenized.tokens) {
		if (token.kind !== "word") {
			return { ok: false, reason: "it is not one simple command (no `;`, `&&`, `||`, `|`, newlines or redirections)." };
		}
		if (token.word.glob) {
			return { ok: false, reason: "it has an unquoted glob character (`*`, `?`, `[`), and a command word with one never matches; quote it." };
		}
		words.push(token.word.text);
	}
	if (words.length === 0) return { ok: false, reason: "it is empty." };
	if (ASSIGNMENT.test(words[0] as string)) {
		return { ok: false, reason: "it starts with a `NAME=value` assignment, which the guard refuses before it looks at observe entries." };
	}
	return { ok: true, words };
}

/**
 * An observe command is allowed when its words start with a configured entry (a word with an
 * unquoted glob never matches: bash may expand it to other words) and the remaining
 * words pass `observeExtrasProblem`; with several matching entries, one passing is enough.
 * Returns undefined when no entry matches, otherwise the verdict. Entries that do not parse are
 * skipped (the config loader reports them).
 */
function checkObserve(words: readonly Word[], observe: readonly string[]): { ok: true } | { ok: false; problem: string } | undefined {
	let problem: string | undefined;
	let matched = false;
	for (const entry of observe) {
		const parsed = observeEntryWords(entry);
		if (!parsed.ok) continue;
		const prefix = parsed.words;
		if (prefix.length > words.length || !prefix.every((w, i) => words[i]?.text === w && !words[i]?.glob)) continue;
		matched = true;
		const found = observeExtrasProblem(observeProgram(prefix), words.slice(prefix.length));
		if (!found) return { ok: true };
		problem ??= found;
	}
	return matched ? { ok: false, problem: problem as string } : undefined;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function checkPlanCommand(rawCommand: string, options: GuardOptions): GuardVerdict {
	if (options.mode === "off") return { allowed: true };
	const blocked = (reason: string) => blockedWith(reason, options.readTools);
	const tokenized = tokenize(rawCommand);
	if (!tokenized.ok) return blocked(tokenized.reason);
	const segments = segmentsOf(tokenized.tokens);
	if (segments.length === 0) return blocked("empty command.");
	for (const segment of segments) {
		const redirect = segment.redirects.find((r) => !harmlessRedirect(r));
		if (redirect) {
			return blocked(`redirection \`${redirect.op}${redirect.target ? ` ${redirect.target}` : ""}\` is not allowed (only 2>&1 and /dev/null).`);
		}
		const words = segment.words;
		const first = words[0];
		if (!first) return blocked("a redirection without a command is not allowed.");
		if (ASSIGNMENT.test(first.text)) {
			return blocked("leading `NAME=value` assignments are not allowed while planning (they can make programs run other programs).");
		}
		const observe = checkObserve(words, options.observe);
		if (observe?.ok) continue;
		if (observe) {
			return blocked(`${observe.problem}. If the planner should run this, add the exact command line to observeCommands in the plan-execute config.`);
		}
		const program = first.text;
		if (program.includes("/")) return blocked(`\`${program}\`: programs given as a path are not allowed while planning.`);
		if (program === "git") {
			const reason = checkGit(words.slice(1));
			if (reason) return blocked(`${reason}.`);
			continue;
		}
		if (!BASIC_PROGRAMS.includes(program)) return blocked(`\`${program}\` is not on the planning allowlist.`);
	}
	return { allowed: true };
}
