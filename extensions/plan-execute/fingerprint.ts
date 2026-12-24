/**
 * Workspace fingerprint: `HEAD`, every ref, `git status --porcelain`, the working-tree diff
 * against HEAD and the contents of untracked (not ignored) files. Taken when a planning turn
 * starts and when it ends, so telemetry can show whether planning changed the workspace.
 *
 * It is a signal, not proof: ignored files, files outside the repository and changes undone
 * before the end of the turn do not show up.
 */
import { createHash } from "node:crypto";

export interface ExecLike {
	(
		command: string,
		args: string[],
		options: { cwd: string; timeout?: number },
	): Promise<{
		stdout: string;
		stderr: string;
		code: number;
	}>;
}

export interface Fingerprint {
	/** sha256 over HEAD + refs + status + diff + untracked contents. */
	hash: string;
	/** Number of lines in `git status --porcelain`. */
	statusLines: number;
}

/** Returns undefined when `cwd` is not inside a git work tree or git is unavailable. */
export async function workspaceFingerprint(exec: ExecLike, cwd: string): Promise<Fingerprint | undefined> {
	try {
		// Fails outside a work tree. The `##` line names the branch HEAD is on.
		const status = await exec("git", ["status", "--porcelain=v1", "--branch", "--no-ahead-behind", "--untracked-files=all"], {
			cwd,
			timeout: 30_000,
		});
		if (status.code !== 0) return undefined;
		const entries = status.stdout.split("\n").filter((line) => line && !line.startsWith("## "));
		// Commits, new branches and tags change HEAD or refs without touching the working tree.
		const refs = await exec("git", ["show-ref", "--head"], { cwd, timeout: 30_000 });
		const hasHead = /^\S+ HEAD$/m.test(refs.stdout);
		// Status covers the whole repository, so without tracked or untracked entries these are empty.
		let diff = "";
		if (entries.some((line) => !line.startsWith("??"))) {
			const base = hasHead ? "HEAD" : "--cached";
			diff = (await exec("git", ["diff", base, "--binary", "--no-color", "--no-ext-diff"], { cwd, timeout: 60_000 })).stdout;
		}
		let files: string[] = [];
		if (entries.some((line) => line.startsWith("??"))) {
			const untracked = await exec("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd, timeout: 30_000 });
			files = untracked.stdout.split("\0").filter(Boolean).sort();
		}
		let untrackedHash = "";
		if (files.length > 0) {
			const hashed = await exec("git", ["hash-object", "--", ...files], { cwd, timeout: 60_000 });
			untrackedHash = hashed.stdout;
		}
		const hash = createHash("sha256")
			.update(refs.stdout)
			.update("\0")
			.update(status.stdout)
			.update("\0")
			.update(diff)
			.update("\0")
			.update(files.join("\0"))
			.update("\0")
			.update(untrackedHash)
			.digest("hex");
		return { hash, statusLines: entries.length };
	} catch {
		return undefined;
	}
}
