// Runs lint, typecheck and test at once, prints each one's output when it ends, and fails if any failed.
import { exec } from "node:child_process";

for (const step of ["lint", "typecheck", "test"]) {
	exec(`npm run ${step}`, { maxBuffer: Number.POSITIVE_INFINITY }, (error, stdout, stderr) => {
		process.stdout.write(stdout + stderr);
		if (!error) return;
		console.error(`${step} failed`);
		process.exitCode = 1;
	});
}
