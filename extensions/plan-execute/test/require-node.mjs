// Fails fast with a clear message when the active Node is older than Pi requires.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) {
	console.error(
		`Node ${process.versions.node} is too old: Pi and these tests need Node >= 22.19. ` +
			"Put a newer Node first on PATH.",
	);
	process.exit(1);
}
