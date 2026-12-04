import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const steps = [
	"doctor",
	"typecheck",
	"lint",
	"format:check",
	"spec:check",
	"test",
	"build",
	"check:package",
] as const;

for (const step of steps) {
	console.log(`\n==> bun run ${step}`);
	const child = Bun.spawn([process.execPath, "run", step], {
		cwd: root,
		stdout: "inherit",
		stderr: "inherit",
	});
	const code = await child.exited;
	if (code !== 0) {
		throw new Error(`Check step "${step}" failed with exit code ${code}`);
	}
}
