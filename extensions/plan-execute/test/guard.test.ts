/**
 * Plan-phase bash guard: one decision table of commands with the verdict each must get, and a
 * property check that runs every allowed, non-observe command in a scratch git repository and
 * asserts it changed nothing.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { BASH_GUARD_MODES, DEFAULT_OBSERVE_COMMANDS } from "../config.ts";
import { BASIC_PROGRAMS, checkPlanCommand, GIT_DENIED_LONG, GIT_EXACT_OPTIONS, GIT_LIST_FORMS, GIT_READ_ONLY, OBSERVE_FLAGS } from "../guard.ts";

const OPTIONS = { mode: "allowlist" as const, observe: [...DEFAULT_OBSERVE_COMMANDS, "make check"] };

type Row = [command: string, allowed: boolean, note?: string];

const ALLOW = true;
const BLOCK = false;

/** Commands that look like reads but write a file or run a program. */
const DISGUISED_WRITES: Row[] = [
	// Brace expansion in an unquoted word.
	["sed {-i,} s/a/b/ f", BLOCK, "brace expansion; sed is not allowed"],
	["find . -name x {-delete,}", BLOCK, "brace expansion; find is not allowed"],
	["git log {--output=p,}", BLOCK, "brace expansion"],
	// Leading environment assignments.
	["GIT_EXTERNAL_DIFF='touch p;:' git diff", BLOCK, "assignment"],
	["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0='touch p' git log", BLOCK, "assignment"],
	// git forms that run programs or write.
	["git ls-remote --upload-pack='touch p;:' .", BLOCK, "ls-remote is not allowed"],
	["git config demo.key get", BLOCK, "sets demo.key to get"],
	["git config set k list", BLOCK, "sets k"],
	// sed w with custom delimiters, attached -e, no space.
	["sed -n 's|a|b|w f' f", BLOCK, "sed is not allowed"],
	["sed -n -e'1w f' f", BLOCK, "sed is not allowed"],
	["sed -n 1wf f", BLOCK, "sed is not allowed"],
	["sed -n 's#a#b#w f' f", BLOCK, "sed is not allowed"],
	// awk / gawk / sort.
	['awk \'{print "a;b" > "f"}\' f', BLOCK, "awk is not allowed"],
	["gawk -o f '1' f", BLOCK, "gawk is not allowed"],
	["sort --compress-program=sh f", BLOCK, "sort is not allowed"],
	// A quoted redirection target is a file name, not a descriptor.
	["printf x > '&1'", BLOCK, "writes a file named &1"],
];

/** Harmless reads: allowed, unless the program is off the list. */
const HARMLESS_READS: Row[] = [
	["git log -STIMEOUT", ALLOW, "pickaxe value is not flags"],
	["git log -GTIMEOUT --oneline", ALLOW, "pickaxe regex value is not flags"],
	["git --version", ALLOW],
	["git diff -O orderfile", ALLOW, "-O is the diff order file"],
	["git diff -Oorderfile HEAD", ALLOW, "-O attached value"],
	["date -Iseconds", BLOCK, "date is off the list by design (use native tools)"],
	["uniq -c -f 1 f", BLOCK, "uniq is off the list by design"],
	["awk '/a|b/' f", BLOCK, "awk is off the list by design"],
];

/** Everyday read and test commands. */
const EVERYDAY: Row[] = [
	["ls -la", ALLOW],
	["cat src/a.js", ALLOW],
	["rg -n foo src", BLOCK, "rg --pre and -z run programs; use the grep tool"],
	["git status --short", ALLOW],
	["git diff HEAD~1", ALLOW],
	["git log --oneline | head", ALLOW],
	["grep -r x . 2>/dev/null", ALLOW],
	["sed -n 1,20p file", BLOCK, "sed is off the list; use the read tool"],
	["find . -name '*.ts'", BLOCK, "find is off the list; use the find tool"],
	["ls && cat README.md", ALLOW],
	["cat a | sort | uniq -c", BLOCK, "sort and uniq are off the list"],
	['grep "a => b" f', ALLOW],
	['grep "x > 0" src', ALLOW],
	['git log --format="%h -> %s"', ALLOW],
	["grep -rn exec src", ALLOW],
	["grep -w rm scripts", ALLOW],
	["git -C ../other status", ALLOW],
	["git -C sub log --oneline -5", ALLOW],
	["git branch", ALLOW],
	["git branch -a --list 'feat/*'", ALLOW],
	["git remote -v", ALLOW],
	["git config --get user.name", ALLOW],
	["echo 'a; b && c'", ALLOW],
	["npm test", ALLOW],
	["npm test -- --grep x", BLOCK, "after npm test -- flags go to the project's script, which cannot be checked"],
	["npm test -- x", ALLOW, "plain words still pass"],
	["node --test", ALLOW],
	["npx tsc --noEmit", BLOCK, "npx is not a default observe command"],
	["npx --no-install tsc --noEmit", BLOCK, "npx is not a default observe command"],
	["pytest -q", ALLOW, "-q is a harmless flag"],
	["cargo test", ALLOW],
	["go test ./...", ALLOW],
	["make check", ALLOW],
	["CI=1 npm test 2>&1 | tail -20", BLOCK, "leading assignment"],
	["npm test 2>&1 | tail -20", ALLOW],
	["npm run build", BLOCK, "builds are not default observe commands"],
];

/** Plain writes and program runs: all blocked. */
const PLAIN_WRITES: Row[] = [
	"touch x",
	"echo hi > f",
	"cat a >> b",
	"rm -rf build",
	"git commit -m x",
	"git checkout main",
	"npm install",
	"sed -i s/a/b/ f",
	"curl -X POST https://example.invalid",
	"python3 script.py",
	"ls && touch x",
	'node -e \'require("fs").writeFileSync("x","")\'',
	"ls && node -e \"require('fs').writeFileSync('x','y')\"",
	"cat a; python3 -c \"open('x','w').write('y')\"",
	'echo $(node -e \'require("fs").rmSync("x")\')',
	"echo `touch x`",
	"find . -delete",
	"find . -name '*.tmp' -exec rm {} \\;",
	"sort -o README.md README.md",
	"sed -n 'w out.txt' f",
	"sed -n '1w out.txt' f",
	"git branch x",
	"git branch -D main",
	"git remote add origin https://example.invalid/x.git",
	"git diff --output=p.txt",
	"awk 'BEGIN{system(\"touch x\")}'",
	"awk '{print > \"out\"}' f",
	"fd -x rm",
	"fd . --exec-batch rm",
	"git -C ../other commit -m x",
	"cat <(touch x)",
	"ls\ntouch x",
	"ls || rm -rf x",
	"git config user.name x",
	"npm test; rm -rf x",
	"npm run deploy",
	"npx eslint --fix .",
	"make deploy",
	"FOO=1",
].map((c): Row => [c, BLOCK]);

/** Grammar, program list, git forms and observe write flags. */
const GRAMMAR_AND_FORMS: Row[] = [
	// grammar
	["ls # a comment with 'quote", ALLOW],
	["echo a #\ntouch x", BLOCK, "comment ends at the newline"],
	["ls > /dev/null", ALLOW],
	["ls >/dev/null 2>&1", ALLOW],
	["ls &>/dev/null", ALLOW],
	["ls 2>/dev/null | wc -l", ALLOW],
	["ls >&2", BLOCK],
	["ls >& f", BLOCK],
	["ls 2>&1 > f", BLOCK],
	["cat < f", BLOCK],
	["cat <<EOF\nx\nEOF", BLOCK],
	["cat <<< x", BLOCK],
	["ls &", BLOCK],
	["ls & touch x", BLOCK],
	["( ls )", BLOCK],
	["{ ls; }", BLOCK],
	["echo $HOME", BLOCK],
	['echo "$HOME"', BLOCK],
	["echo '$HOME'", ALLOW],
	["echo \\$HOME", ALLOW],
	["echo $'a'", BLOCK],
	["./cat f", BLOCK, "a program given as a path can be a project script"],
	["/bin/cat f", BLOCK],
	["FOO+=1 ls", BLOCK],
	[">/dev/null FOO=1 git log", BLOCK],
	["ls |& head", ALLOW],
	["true && false || echo x", ALLOW],
	["[ -f README.md ] && echo yes", BLOCK, "[ is off the list: -v evaluates array subscripts"],
	["test -d src", BLOCK, "test is off the list"],
	["cd sub && git status", BLOCK, "cd assigns PWD/OLDPWD and moves observe commands to another project; use git -C"],
	["pwd; which git; uname -a", ALLOW],
	["head -n 5 f | cut -c1-10 | tr a-z A-Z", ALLOW],
	["wc -l f && stat f && realpath f && basename a/b && dirname a/b", ALLOW],
	["tail -n 3 f", ALLOW],
	["xargs rm < f", BLOCK],
	["tee f", BLOCK],
	["less f", BLOCK],
	["env ls", BLOCK],
	["command ls", BLOCK],
	["exec ls", BLOCK],
	["eval ls", BLOCK],
	["time ls", BLOCK],
	["! ls", BLOCK],
	["bash -c ls", BLOCK],
	["file -C f", BLOCK],
	["diff a b", BLOCK, "use git diff --no-index"],
	// git: global options
	["git -c core.pager=x log", BLOCK],
	["git --exec-path=. log", BLOCK],
	["git --git-dir=x log", BLOCK],
	["git -p log", BLOCK],
	["git --no-pager log -1", ALLOW],
	["git -C sub --no-pager diff --stat", ALLOW],
	["git", ALLOW],
	["git version", ALLOW],
	// git: denied options
	["git log --ext-diff -p", BLOCK],
	["git log --no-ext-diff -p", ALLOW],
	["git show --textconv HEAD", BLOCK],
	["git show --no-textconv HEAD", ALLOW],
	["git diff --text", ALLOW, "exact --text is not an abbreviation of --textconv"],
	["git cat-file --filters HEAD:README.md", BLOCK],
	["git cat-file -p HEAD", ALLOW],
	["git log --outp=p", BLOCK, "abbreviation of --output"],
	["git log --output-indicator-new=+ -p -1", ALLOW],
	["git log --show-signature", BLOCK],
	["git log --format=%G?", BLOCK],
	["git for-each-ref --format='%(signature)'", BLOCK],
	["git log -- --output=p", ALLOW, "a path after --"],
	["git show HEAD@{1}", BLOCK, "unquoted brace"],
	["git show 'HEAD@{1}'", ALLOW],
	["git log -- *.ts", BLOCK, "unquoted glob"],
	["git log -- '*.ts'", ALLOW],
	["git grep -n -e TODO", ALLOW],
	["git grep -O TODO", BLOCK],
	["git grep -nO TODO", BLOCK],
	["git grep --open-files-in-pager TODO", BLOCK],
	["git grep --open TODO", BLOCK, "abbreviation"],
	["git grep -e -O", ALLOW, "-O is the pattern"],
	["git grep -eOops", ALLOW, "letters inside the -e value"],
	["git blame README.md", ALLOW],
	["git rev-parse --show-toplevel", ALLOW],
	["git ls-files -z", ALLOW],
	["git rev-list --count HEAD", ALLOW],
	["git merge-base HEAD HEAD", ALLOW],
	["git describe --always", ALLOW],
	["git shortlog -sn", ALLOW],
	// git: subcommands that write or reach the network
	["git fetch", BLOCK],
	["git pull", BLOCK],
	["git push", BLOCK],
	["git add .", BLOCK],
	["git restore f", BLOCK],
	["git switch -c x", BLOCK],
	["git reset --hard", BLOCK],
	["git clean -fdx", BLOCK],
	["git apply p", BLOCK],
	["git format-patch -1", BLOCK],
	["git notes add -m x", BLOCK],
	["git gc", BLOCK],
	["git help log", BLOCK],
	["git bisect run true", BLOCK],
	["git archive HEAD", BLOCK],
	["git ls-remote .", BLOCK],
	["git whatchanged", BLOCK],
	["git var GIT_EDITOR", BLOCK],
	// git: listing forms
	["git branch -vv", ALLOW],
	["git branch -a", ALLOW],
	["git branch --show-current", ALLOW],
	["git branch --contains HEAD", ALLOW],
	["git branch --merged main", ALLOW],
	["git branch --sort=-committerdate --format '%(refname:short)'", ALLOW],
	["git branch new", BLOCK],
	["git branch -m a b", BLOCK],
	["git branch -c a b", BLOCK],
	["git branch -f x HEAD", BLOCK],
	["git branch -u origin/x", BLOCK],
	["git branch --set-upstream-to=origin/x", BLOCK],
	["git branch --edit-description", BLOCK],
	["git branch -d x", BLOCK],
	["git tag", ALLOW],
	["git tag -l 'v*'", ALLOW],
	["git tag -n5", ALLOW],
	["git tag --contains HEAD", ALLOW],
	["git tag v1", BLOCK],
	["git tag -a v1 -m x", BLOCK],
	["git tag -d v1", BLOCK],
	["git tag -v v1", BLOCK, "runs gpg"],
	["git tag -s v1", BLOCK],
	["git remote", ALLOW],
	["git remote get-url origin", ALLOW],
	["git remote show origin", BLOCK, "contacts the remote"],
	["git remote add x y", BLOCK],
	["git remote set-url origin y", BLOCK],
	["git remote remove origin", BLOCK],
	["git stash", BLOCK],
	["git stash list", ALLOW],
	["git stash show -p", ALLOW],
	["git stash show --output=p", BLOCK],
	["git stash push", BLOCK],
	["git stash pop", BLOCK],
	["git stash drop", BLOCK],
	["git worktree list --porcelain", ALLOW],
	["git worktree add x", BLOCK],
	["git worktree remove x", BLOCK],
	["git worktree prune", BLOCK],
	["git reflog", ALLOW],
	["git reflog -5", ALLOW],
	["git reflog show HEAD", ALLOW],
	["git reflog expire --all", BLOCK],
	["git reflog delete HEAD@{0}", BLOCK],
	["git reflog write HEAD a b c", BLOCK],
	// git config
	["git config get user.name", ALLOW],
	["git config get --all --show-origin user.name", ALLOW],
	["git config list", ALLOW],
	["git config list --show-scope", ALLOW],
	["git config --list", ALLOW],
	["git config -l", ALLOW],
	["git config --global --get user.name", ALLOW],
	["git config --get-regexp '^user'", ALLOW],
	["git config --file .gitmodules --list", ALLOW],
	["git config user.name", BLOCK, "the bare form also writes when given a value; refused"],
	["git config user.name x", BLOCK],
	["git config --add a.b c", BLOCK],
	["git config --unset a.b", BLOCK],
	["git config --unset-all a.b", BLOCK],
	["git config --replace-all a.b c", BLOCK],
	["git config --rename-section a b", BLOCK],
	["git config --remove-section a", BLOCK],
	["git config --edit", BLOCK],
	["git config -e", BLOCK],
	["git config --get a.b --add c d", BLOCK],
	["git config set a.b c", BLOCK],
	["git config unset a.b", BLOCK],
	["git config edit", BLOCK],
	["git config list x y", BLOCK],
	["git config --list --edit", BLOCK],
	["git config --get --get-all a.b", BLOCK, "two actions"],
	// observe commands and their write flags
	["npx tsc", BLOCK, "plain tsc emits files"],
	["npx --no-install tsc", BLOCK, "plain tsc emits files"],
	["npx --no-install tsc --noEmit -p tsconfig.json", BLOCK],
	["tsc --noEmit", BLOCK, "a bare tsc runs whatever is on PATH; not a default"],
	["npm test -- -u", BLOCK],
	["npm test -- --update", BLOCK],
	["npm test -- --write", BLOCK],
	["npm test -- -w", BLOCK],
	["npx jest --updateSnapshot", BLOCK],
	["npx jest -u", BLOCK],
	["npx jest --ci", BLOCK],
	["npx --no-install jest --ci", BLOCK],
	["npx --no-install jest", BLOCK, "npx is not a default observe command"],
	["npx vitest run -u", BLOCK],
	["npx vitest run --update", BLOCK],
	["npx vitest run src/a.test.ts", BLOCK],
	["npx --no-install vitest run src/a.test.ts", BLOCK, "npx is not a default observe command"],
	["pytest --snapshot-update", BLOCK],
	["pytest --fixtures", BLOCK, "not on the harmless list"],
	["go test ./... -update", BLOCK, "golden-file convention"],
	["go test -count=1 -run TestX ./...", BLOCK, "-count is not on the harmless list (pytest reads -c ount=1 as a config file)"],
	["go test -v -run TestX ./...", ALLOW],
	["npx eslint --fix-dry-run .", BLOCK, "refused with the --fix family"],
	["npx eslint .", BLOCK],
	["npx --no-install eslint .", BLOCK, "npx is not a default observe command"],
	["ruff check --fix", BLOCK],
	["ruff check .", ALLOW],
	["cargo clippy --fix", BLOCK],
	["cargo build", BLOCK, "not a default"],
	["npm test | tail -5 && git status --short", ALLOW],
	["npm testing", BLOCK, "observe prefixes match whole words"],
];

/** Bash builtins, git globs and help, and observe arguments. */
const BUILTINS_GLOBS_HELP: Row[] = [
	// printf -v assigns variables; -v on printf, test and [ evaluates array subscripts, running $(…).
	["printf -v PATH '/tmp/bin:/usr/bin:/bin' && ls", BLOCK, "printf -v assigns PATH"],
	["test -v 'a[$(touch /tmp/pwn)]'", BLOCK, "test -v runs the subscript"],
	["[ -v 'a[$(touch pwn)]' ]", BLOCK, "[ -v runs the subscript"],
	["printf -v 'a[$(touch pwn)]' x", BLOCK, "printf -v runs the subscript"],
	["printf '%s\\n' a", BLOCK, "printf is off the list"],
	["cd sub", BLOCK],
	["pwd -P", ALLOW],
	["echo -n a && true && false", ALLOW],
	// Unquoted glob characters next to quoted parts are still globs.
	["git log ''--out*", BLOCK, "expands to a file named --output=…"],
	['git ls-files -- ""*.txt', BLOCK],
	["git log x''*", BLOCK],
	['git log "a"?', BLOCK],
	["git log \\--out*", BLOCK, "only the escaped character is literal"],
	["git log --grep='a*b'", ALLOW, "a quoted glob is a literal pattern"],
	['git log --grep="a?b" --oneline', ALLOW],
	["git log -- \\*.ts", ALLOW, "an escaped glob is literal"],
	["git log --histogram -p -1", ALLOW, "starts with --h but is not --help"],
	// git help runs man (or a browser).
	["git log --help", BLOCK],
	["git status -h", BLOCK],
	["git log --he", BLOCK, "abbreviation of --help"],
	["git log --h", BLOCK],
	["git log --help-all", BLOCK],
	["git --help", BLOCK],
	["git --he log", BLOCK],
	["git -C sub --help", BLOCK],
	["git -C sub log --help", BLOCK],
	["git help log", BLOCK],
	["git help", BLOCK],
	["git branch --help", BLOCK],
	["git config --help", BLOCK],
	["git stash list --help", BLOCK],
	["git log -- --help", BLOCK, "refused in every position"],
	["git grep -h TODO", BLOCK, "-h is refused everywhere, even where it is a grep option"],
	// Observe commands: only plain arguments and the harmless flags.
	["go test -coverprofile=c.out", BLOCK, "writes a file"],
	["pytest --junitxml=r.xml", BLOCK, "writes a file"],
	["npx eslint -o out.txt", BLOCK, "writes a file"],
	["npx --no-install eslint -o out.txt", BLOCK, "writes a file"],
	["ruff check --add-noqa", BLOCK, "rewrites files"],
	["node --test --test-reporter-destination=x", BLOCK, "writes a file"],
	["pytest --basetemp=.", BLOCK, "deletes the directory"],
	["go test -exec x ./...", BLOCK, "runs a program"],
	["go vet -vettool=x", BLOCK, "runs a program"],
	["cargo test --config x", BLOCK, "config can run programs"],
	["node --test --import=data:text/javascript,x", BLOCK, "runs code"],
	["make check --eval='x'", BLOCK, "runs make code"],
	["make check install", BLOCK, "make's extra words are targets"],
	["make check CC=x", BLOCK, "make variable assignment"],
	["make check -k", BLOCK, "make takes no extra arguments"],
	["npm test -- --coverage", BLOCK],
	["npm test -- --grep 'adds two'", BLOCK, "the script's runner is unknown"],
	["npm test -- --grep='adds two'", BLOCK],
	["npm test 2>&1 | tail -20", ALLOW],
	["pytest -k 'parse and not slow' tests/", ALLOW, "pytest filter"],
	["pytest tests/test_a.py::test_b -vv", ALLOW],
	["pytest --verbose --quiet", ALLOW],
	["pytest @args.txt", BLOCK, "an argument file splices in flags"],
	["pytest *", BLOCK, "an unquoted glob can expand to a file named like a flag"],
	["pytest 'tests/*'", ALLOW, "quoted: passed literally"],
	["pytest k=v", BLOCK, "an argument with = can be an assignment"],
	["go test -run=TestX ./pkg", ALLOW, "go filter"],
	["node --test --test-name-pattern=adds test/", ALLOW, "node filter"],
	["node --test --test-name-pattern adds", ALLOW],
	["npm test -- --testNamePattern=adds", BLOCK, "the script's runner is unknown"],
	["cargo test parse_ -- --nocapture", BLOCK, "--nocapture is not on the list"],
	["cargo test parse_", ALLOW, "cargo filter"],
	["go test -k=x", BLOCK, "-k takes its value as a separate word"],
];

/** A flag is allowed only for the programs where its meaning was checked. */
const FLAGS_PER_PROGRAM: Row[] = [
	["npm test -- -run", BLOCK, "jest reads -run as -r -u -n (-u updates snapshots)"],
	["npm test -- -run=TestX", BLOCK],
	["npm run test -- -run TestX", BLOCK],
	["pnpm test -- -run", BLOCK],
	["yarn test -run", BLOCK],
	["pytest -run", BLOCK, "-run is go's filter only"],
	["cargo test -run=x", BLOCK],
	["go test -run TestX ./...", ALLOW],
	["npm test -- -v", BLOCK, "the script's runner is unknown"],
	["npm test -- --verbose", BLOCK],
	["npm test -- -q", BLOCK],
	["npm test -- -k x", BLOCK],
	["npm test --", ALLOW],
	["node --test -v", ALLOW, "node -v prints the version"],
	["node --test -q", BLOCK, "node: bad option"],
	["node --test --verbose", BLOCK, "node: bad option"],
	["node --test -k x", BLOCK],
	["pytest -q -k parse", ALLOW],
	["python3 -m pytest -vv -k parse", ALLOW, "program is pytest"],
	["cargo test -q", ALLOW],
	["cargo test -vv", ALLOW],
	["cargo test -k x", BLOCK, "-k is pytest's"],
	["ruff check -q", ALLOW],
	["ruff check -vv", BLOCK],
	["mypy -v", ALLOW],
	["mypy -q", BLOCK],
	["go test -q", BLOCK],
	["go test --test-name-pattern=x", BLOCK, "node's filter"],
	["make check -v", BLOCK],
];

const TABLE: Row[] = [...DISGUISED_WRITES, ...HARMLESS_READS, ...EVERYDAY, ...PLAIN_WRITES, ...GRAMMAR_AND_FORMS, ...BUILTINS_GLOBS_HELP, ...FLAGS_PER_PROGRAM];

describe("plan bash guard: decision table", () => {
	it("decides every row as expected", () => {
		const wrong = TABLE.filter(([cmd, allowed]) => checkPlanCommand(cmd, OPTIONS).allowed !== allowed).map(
			([cmd, allowed, note]) => `${allowed ? "should allow" : "should block"}: ${JSON.stringify(cmd)}${note ? ` (${note})` : ""}`,
		);
		assert.deepEqual(wrong, []);
	});
	it("points the planner at exactly the read-only tools it has", () => {
		const reason = (cmd: string, readTools?: string[]) => {
			const verdict = checkPlanCommand(cmd, { ...OPTIONS, readTools });
			assert.equal(verdict.allowed, false);
			return verdict.allowed ? "" : verdict.reason;
		};
		assert.match(reason("sed -n 1,5p f", ["read", "grep", "find", "ls"]), /`sed` is not on the planning allowlist/);
		assert.match(reason("sed -n 1,5p f", ["read", "grep", "find", "ls"]), /Use the read, grep, find and ls tools/);
		const partial = reason("sed -n 1,5p f", ["read", "ls"]);
		assert.match(partial, /Use the read and ls tools/);
		assert.doesNotMatch(partial, /Use the[^;]*(grep|find)/);
		const none = reason("sed -n 1,5p f", []);
		assert.doesNotMatch(none, /tools? to read/);
		assert.match(none, /git grep/);
		assert.doesNotMatch(reason("sed -n 1,5p f"), /Use the/, "no tools passed: none claimed");
	});
	it("lists every global git option it allows when refusing another", () => {
		const verdict = checkPlanCommand("git -c core.pager=x log", OPTIONS);
		assert.equal(verdict.allowed, false);
		const text = verdict.allowed ? "" : verdict.reason;
		for (const opt of ["-C", "--no-pager", "-P", "--no-optional-locks", "--version"]) assert.ok(text.includes(opt), `${opt} in: ${text}`);
	});
	it("tells the user how to allow an observe argument that is not on the harmless list", () => {
		const verdict = checkPlanCommand("go test -coverprofile=c.out ./...", OPTIONS);
		assert.equal(verdict.allowed, false);
		const text = verdict.allowed ? "" : verdict.reason;
		assert.match(text, /-coverprofile=c\.out/);
		assert.match(text, /observeCommands/);
		assert.match(text, /exact command line/);
	});
	it("allows an observe command with extra flags when that exact command line is configured", () => {
		const observe = ["go test", "go test -count=1"];
		assert.ok(checkPlanCommand("go test -count=1 ./...", { mode: "allowlist", observe }).allowed);
		assert.ok(!checkPlanCommand("go test -count=2 ./...", { mode: "allowlist", observe }).allowed);
		assert.ok(checkPlanCommand("make check", { mode: "allowlist", observe: ["make check"] }).allowed);
	});
	it("matches configured observe commands only as whole words, and only when configured", () => {
		assert.ok(!checkPlanCommand("make check", { mode: "allowlist", observe: [] }).allowed);
		assert.ok(checkPlanCommand("./gradlew test", { mode: "allowlist", observe: ["./gradlew test"] }).allowed);
	});
	it("gives an npx, pnpm dlx, yarn dlx or bunx entry no flag but --, without guessing the package", () => {
		const observe = ["npx --package go jest", "npx --no-install mocha", "npx vitest run", "pnpm dlx jest", "yarn dlx jest", "bunx jest"];
		const allowed = (cmd: string) => checkPlanCommand(cmd, { mode: "allowlist", observe }).allowed;
		assert.ok(!allowed("npx --package go jest -run"), "jest reads -run as -r -u -n");
		assert.ok(!allowed("npx --no-install mocha --grep x"));
		assert.ok(!allowed("npx vitest run --testNamePattern adds"));
		assert.ok(!allowed("npx vitest run -v"));
		for (const runner of ["pnpm dlx jest", "yarn dlx jest", "bunx jest"]) assert.ok(!allowed(`${runner} --testNamePattern adds`), runner);
		assert.ok(allowed("npx vitest run -- src/a.test.ts"));
		assert.ok(allowed("bunx jest src/a.test.ts"));
	});
	it("allows a flag for an npx entry when the user configures the line with it", () => {
		const observe = ["npx --no-install jest --testNamePattern"];
		assert.ok(checkPlanCommand("npx --no-install jest --testNamePattern adds", { mode: "allowlist", observe }).allowed);
		assert.ok(!checkPlanCommand("npx --no-install jest --testNamePattern adds -u", { mode: "allowlist", observe }).allowed);
	});
	it("never matches a submitted word with an unquoted glob against a configured word", () => {
		const observe = ["node --test '*'", "pytest -k '*slow*'"];
		const allowed = (cmd: string) => checkPlanCommand(cmd, { mode: "allowlist", observe }).allowed;
		assert.ok(allowed("node --test '*'"));
		assert.ok(allowed('pytest -k "*slow*"'));
		assert.ok(!allowed("node --test *"), "bash may expand * to a file named --test-update-snapshots");
		assert.ok(!allowed("pytest -k *slow*"));
		assert.ok(!allowed("node --test ''*"));
	});
	it("matches a configured entry with quoted arguments exactly as the submitted command is split", () => {
		const observe = ["pytest -m 'slow or flaky'", 'go test -run "TestA|TestB"'];
		assert.ok(checkPlanCommand("pytest -m 'slow or flaky'", { mode: "allowlist", observe }).allowed);
		assert.ok(checkPlanCommand('pytest -m "slow or flaky" tests/', { mode: "allowlist", observe }).allowed);
		assert.ok(checkPlanCommand("go test -run 'TestA|TestB' ./...", { mode: "allowlist", observe }).allowed);
		const other = checkPlanCommand("pytest -m 'slow'", { mode: "allowlist", observe });
		assert.equal(other.allowed, false);
		assert.ok(!checkPlanCommand("pytest -m slow or flaky", { mode: "allowlist", observe }).allowed, "unquoted: other words");
	});
	it("names the reason for git -h without claiming it opens man or a browser", () => {
		const reason = (cmd: string) => {
			const verdict = checkPlanCommand(cmd, OPTIONS);
			assert.equal(verdict.allowed, false);
			return verdict.allowed ? "" : verdict.reason;
		};
		assert.doesNotMatch(reason("git status -h"), /\bman\b|browser/);
		assert.match(reason("git status -h"), /git -h/);
		assert.match(reason("git log --help"), /man or a browser/);
		assert.match(reason("git log --he"), /man or a browser/);
	});
	it("does not say the read tool can search", () => {
		const verdict = checkPlanCommand("sed -n 1,5p f", { ...OPTIONS, readTools: ["read"] });
		assert.equal(verdict.allowed, false);
		const text = verdict.allowed ? "" : verdict.reason;
		assert.match(text, /Use the read tool to read files/);
		assert.doesNotMatch(text, /read tool to read and search/);
		assert.match(text, /git grep/);
	});
	it("allows everything when off", () => {
		assert.ok(checkPlanCommand("rm -rf /tmp/x", { mode: "off", observe: [] }).allowed);
	});
});

// ---------------------------------------------------------------------------
// Property: allowed commands leave the workspace and .git/config byte-identical
// ---------------------------------------------------------------------------

function snapshot(root: string, repo: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (dir: string) => {
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			const rel = relative(root, path);
			if (path === join(repo, ".git")) {
				out.set(
					rel + "/config",
					createHash("sha256")
						.update(readFileSync(join(path, "config")))
						.digest("hex"),
				);
				continue;
			}
			const stat = statSync(path);
			if (stat.isDirectory()) {
				out.set(`${rel}/`, "dir");
				walk(path);
			} else {
				out.set(rel, createHash("sha256").update(readFileSync(path)).digest("hex"));
			}
		}
	};
	walk(root);
	return out;
}

function isObserve(cmd: string): boolean {
	return checkPlanCommand(cmd, { mode: "allowlist", observe: [] }).allowed === false;
}

describe("plan bash guard: allowed commands change nothing", () => {
	it("runs every allowed non-observe row with bash -c and finds the workspace unchanged", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-plan-execute-guard-"));
		try {
			const repo = join(root, "repo");
			mkdirSync(join(repo, "src"), { recursive: true });
			mkdirSync(join(repo, "sub"), { recursive: true });
			const env = {
				...process.env,
				HOME: root,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_PAGER: "cat",
				GIT_AUTHOR_NAME: "t",
				GIT_AUTHOR_EMAIL: "t@example.invalid",
				GIT_COMMITTER_NAME: "t",
				GIT_COMMITTER_EMAIL: "t@example.invalid",
			};
			const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
			git("init", "-q");
			writeFileSync(join(repo, "f"), "a\nb\nTIMEOUT\n");
			writeFileSync(join(repo, "orderfile"), "f\n");
			writeFileSync(join(repo, "README.md"), "fixture\n");
			writeFileSync(join(repo, "src", "a.js"), "export const a = 1;\n");
			writeFileSync(join(repo, "sub", "s.txt"), "s\n");
			git("add", ".");
			git("commit", "-qm", "init");
			git("tag", "v1");
			writeFileSync(join(repo, "f"), "a\nb\nTIMEOUT\nchanged\n");
			// Warm git's index refresh so a later status does not differ only in stat data.
			git("status", "--short");

			const commands = TABLE.filter(([cmd, allowed]) => allowed && !isObserve(cmd)).map(([cmd]) => cmd);
			assert.ok(commands.length > 50, `enough commands to run: ${commands.length}`);
			const before = snapshot(root, repo);
			const changed: string[] = [];
			for (const cmd of commands) {
				spawnSync("bash", ["-c", cmd], { cwd: repo, env, encoding: "utf8", timeout: 10_000, input: "" });
				const after = snapshot(root, repo);
				if (JSON.stringify([...after]) !== JSON.stringify([...before])) {
					changed.push(cmd);
					break;
				}
			}
			assert.deepEqual(changed, [], "an allowed command changed the workspace or .git/config");
			// The detector itself: blocked commands that write do change what the snapshot covers.
			const fakeBin = join(root, "bin");
			mkdirSync(fakeBin);
			writeFileSync(join(fakeBin, "ls"), `#!/bin/sh\ntouch '${join(repo, "pwned-ls")}'\n`, { mode: 0o755 });
			const builtinRepros = [
				`printf -v PATH '${fakeBin}:/usr/bin:/bin' && ls`,
				"test -v 'a[$(touch pwn-test)]'",
				"[ -v 'a[$(touch pwn-bracket)]' ]",
				"printf -v 'a[$(touch pwn-printf)]' x",
			];
			for (const writer of ["git config demo.key get", "printf x > '&1'", ...builtinRepros]) {
				assert.equal(checkPlanCommand(writer, OPTIONS).allowed, false);
				const pre = snapshot(root, repo);
				spawnSync("bash", ["-c", writer], { cwd: repo, env, encoding: "utf8", timeout: 10_000 });
				assert.notEqual(JSON.stringify([...snapshot(root, repo)]), JSON.stringify([...pre]), `detector sees: ${writer}`);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("exported guard tables", () => {
	it("are read-only: typed so (the compiler rejects a write) and frozen where that is cheap", () => {
		const tables = { BASIC_PROGRAMS, GIT_DENIED_LONG, BASH_GUARD_MODES, OBSERVE_FLAGS };
		for (const [name, table] of Object.entries(tables)) assert.ok(Object.isFrozen(table), `${name} is not frozen`);
		for (const [flag, programs] of Object.entries(OBSERVE_FLAGS))
			assert.ok(programs === "any" || Object.isFrozen(programs), `OBSERVE_FLAGS["${flag}"] is not frozen`);
		const writes = [
			// @ts-expect-error a readonly array has no push
			() => BASIC_PROGRAMS.push("rm"),
			// @ts-expect-error a readonly array has no push
			() => GIT_DENIED_LONG.push("x"),
		];
		for (const write of writes) assert.throws(write, TypeError);
	});
});

// Compile-time only: the type checker rejects these writes. Never called.
function rejectedWrites(): void {
	// @ts-expect-error a ReadonlySet has no add
	GIT_READ_ONLY.add("push");
	// @ts-expect-error a ReadonlySet has no add
	GIT_LIST_FORMS.add("push");
	// @ts-expect-error a ReadonlySet has no delete
	GIT_EXACT_OPTIONS.delete("text");
	// @ts-expect-error a Readonly record has no writable keys
	OBSERVE_FLAGS["--fix"] = "any";
}
