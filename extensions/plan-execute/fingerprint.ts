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
		const inside = await exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd, timeout: 10_000 });
		if (inside.code !== 0 || inside.stdout.trim() !== "true") return undefined;
		const status = await exec("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd, timeout: 30_000 });
		if (status.code !== 0) return undefined;
		const head = await exec("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd, timeout: 10_000 });
		const hasHead = head.code === 0;
		// Commits, new branches and tags change refs without touching the working tree.
		const refs = await exec("git", ["for-each-ref", "--format=%(refname) %(objectname)"], { cwd, timeout: 30_000 });
		const symbolicHead = await exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, timeout: 10_000 });
		const diff = hasHead
			? await exec("git", ["diff", "HEAD", "--binary", "--no-color", "--no-ext-diff"], { cwd, timeout: 60_000 })
			: await exec("git", ["diff", "--cached", "--binary", "--no-color", "--no-ext-diff"], { cwd, timeout: 60_000 });
		const untracked = await exec("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd, timeout: 30_000 });
		const files = untracked.stdout.split("\0").filter(Boolean).sort();
		let untrackedHash = "";
		if (files.length > 0) {
			const hashed = await exec("git", ["hash-object", "--", ...files], { cwd, timeout: 60_000 });
			untrackedHash = hashed.stdout;
		}
		const hash = createHash("sha256")
			.update(hasHead ? head.stdout : "")
			.update("\0")
			.update(symbolicHead.stdout)
			.update("\0")
			.update(refs.stdout)
			.update("\0")
			.update(status.stdout)
			.update("\0")
			.update(diff.stdout)
			.update("\0")
			.update(files.join("\0"))
			.update("\0")
			.update(untrackedHash)
			.digest("hex");
		return { hash, statusLines: status.stdout.split("\n").filter(Boolean).length };
	} catch {
		return undefined;
	}
}
