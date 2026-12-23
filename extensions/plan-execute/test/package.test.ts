import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repo = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

describe("third-party notices", () => {
	it("carries Pi's MIT notice, is referenced from guard.ts and ships in the package", () => {
		const notices = readFileSync(repo("THIRD_PARTY_NOTICES.md"), "utf8");
		assert.match(notices, /Copyright \(c\) 2026 Earendil Inc\./);
		assert.match(notices, /Permission is hereby granted, free of charge, to any person obtaining a copy/);
		assert.match(notices, /THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND/);
		const guard = readFileSync(repo("extensions/plan-execute/guard.ts"), "utf8");
		assert.match(guard.slice(0, 1200), /THIRD_PARTY_NOTICES\.md/);
		const pkg = JSON.parse(readFileSync(repo("package.json"), "utf8")) as { files: string[] };
		assert.ok(pkg.files.includes("THIRD_PARTY_NOTICES.md"), JSON.stringify(pkg.files));
	});
});

describe("package manifest", () => {
	const pkg = JSON.parse(readFileSync(repo("package.json"), "utf8")) as { files: string[]; pi: { extensions: string[] } };

	it("every `files` entry exists", () => {
		for (const entry of pkg.files) {
			if (entry.includes("*")) {
				const dir = entry.slice(0, entry.lastIndexOf("/"));
				const pattern = new RegExp(
					`^${entry
						.slice(dir.length + 1)
						.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
						.replace(/\*/g, "[^/]*")}$`,
				);
				assert.ok(existsSync(repo(dir)) && readdirSync(repo(dir)).some((f) => pattern.test(f)), `${entry} matches nothing`);
			} else assert.ok(existsSync(repo(entry)), `${entry} is in package.json files but does not exist`);
		}
	});

	it("the test script's Node check uses the minimum in engines.node", () => {
		const engines = (JSON.parse(readFileSync(repo("package.json"), "utf8")) as { engines: { node: string } }).engines.node;
		const [, major, minor] = engines.match(/^>=(\d+)\.(\d+)\.\d+$/) ?? [];
		assert.ok(major && minor, engines);
		const check = readFileSync(repo("extensions/plan-execute/test/require-node.mjs"), "utf8");
		assert.match(check, new RegExp(`major < ${major} \\|\\| \\(major === ${major} && minor < ${minor}\\)`), `engines ${engines}`);
	});

	it("every pi.extensions entry exists and is shipped", () => {
		for (const entry of pkg.pi.extensions) {
			assert.ok(existsSync(repo(entry)), entry);
			const path = entry.replace(/^\.\//, "");
			assert.ok(
				pkg.files.some((f) => f === path || (f.includes("*") && path.startsWith(f.slice(0, f.indexOf("*"))) && !path.slice(f.indexOf("*")).includes("/"))),
				`${entry} is not covered by files`,
			);
		}
	});
});
