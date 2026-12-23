import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type ExecLike, workspaceFingerprint } from "../fingerprint.ts";

const exec: ExecLike = (command, args, options) =>
	new Promise((resolve) => {
		execFile(command, args, { cwd: options.cwd, timeout: options.timeout }, (error, stdout, stderr) => {
			resolve({ stdout, stderr, code: error ? (typeof error.code === "number" ? error.code : 1) : 0 });
		});
	});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd });

describe("workspace fingerprint", () => {
	it("changes when a commit moves HEAD on a clean tree, and when a ref changes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-plan-execute-fp-"));
		try {
			git(dir, "init", "-q");
			writeFileSync(join(dir, "a.txt"), "a\n");
			git(dir, "add", ".");
			git(dir, "commit", "-qm", "one");
			const before = await workspaceFingerprint(exec, dir);
			assert.ok(before);
			writeFileSync(join(dir, "a.txt"), "b\n");
			git(dir, "commit", "-qam", "two");
			const afterCommit = await workspaceFingerprint(exec, dir);
			assert.ok(afterCommit);
			assert.equal(afterCommit.statusLines, 0, "the tree is clean again");
			assert.notEqual(afterCommit.hash, before.hash, "a commit on a clean tree reads as a change");
			git(dir, "branch", "side");
			const afterBranch = await workspaceFingerprint(exec, dir);
			assert.notEqual(afterBranch?.hash, afterCommit.hash, "a new ref reads as a change");
			const again = await workspaceFingerprint(exec, dir);
			assert.equal(again?.hash, afterBranch?.hash, "stable when nothing changed");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("returns undefined outside a git work tree", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-plan-execute-fp-"));
		try {
			assert.equal(await workspaceFingerprint(exec, dir), undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
