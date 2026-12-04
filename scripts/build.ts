import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SDK_VERSION } from "../src/version";

const scriptDir = resolve(import.meta.dir);
const repoRoot = resolve(scriptDir, "..");
const srcDir = resolve(repoRoot, "src");
const typesDir = resolve(srcDir, "types");
const distDir = resolve(repoRoot, "dist");
const tscBin = resolve(
	repoRoot,
	"node_modules/.bin",
	process.platform === "win32" ? "tsc.exe" : "tsc",
);

function rewriteRelativeImports(source: string): string {
	return source
		.replace(/(\bfrom\s+["'])\.\/types(["'])/g, "$1./types/index.js$2")
		.replace(
			/(\bfrom\s+["'])(\.[^"']+)(["'])/g,
			(_match, prefix: string, specifier: string, suffix: string) =>
				specifier.endsWith(".js")
					? `${prefix}${specifier}${suffix}`
					: `${prefix}${specifier}.js${suffix}`,
		);
}

async function run(command: string[], cwd: string): Promise<void> {
	const child = Bun.spawn(command, {
		cwd,
		stdout: "inherit",
		stderr: "inherit",
	});
	const code = await child.exited;
	if (code !== 0) {
		throw new Error(`Command failed (${code}): ${command.join(" ")}`);
	}
}

async function build(): Promise<void> {
	const manifest = (await Bun.file(join(repoRoot, "package.json")).json()) as {
		name: string;
		version: string;
		description?: string;
		license: string;
		type: string;
		repository: unknown;
	};

	assert.equal(manifest.name, "keyzori", "Package name must be keyzori");
	assert.equal(
		SDK_VERSION,
		manifest.version,
		`src/version.ts SDK_VERSION (${SDK_VERSION}) must match package.json version (${manifest.version})`,
	);

	await rm(distDir, { recursive: true, force: true });
	await mkdir(distDir, { recursive: true });

	const bundle = await Bun.build({
		entrypoints: [join(srcDir, "index.ts")],
		outdir: distDir,
		target: "node",
		format: "esm",
		naming: "index.js",
		minify: false,
		splitting: false,
	});
	if (!bundle.success) {
		throw new Error(bundle.logs.map((entry) => entry.message).join("\n"));
	}

	const tempDir = await mkdtemp(join(tmpdir(), "keyzori-sdk-dts-"));
	try {
		const stageSrc = join(tempDir, "src");
		const stageTypes = join(stageSrc, "types");
		const stageGenerated = join(stageTypes, "generated");
		const stageOut = join(tempDir, "dist");
		await mkdir(stageGenerated, { recursive: true });

		for (const file of [
			"index.ts",
			"KeyzoriClient.ts",
			"http.ts",
			"version.ts",
		]) {
			const content = await Bun.file(join(srcDir, file)).text();
			await Bun.write(join(stageSrc, file), rewriteRelativeImports(content));
		}

		for (const file of [
			"index.ts",
			"http.ts",
			"metadata.ts",
			"usage.ts",
			"validation.ts",
		]) {
			const content = await Bun.file(join(typesDir, file)).text();
			await Bun.write(join(stageTypes, file), rewriteRelativeImports(content));
		}

		await cp(
			join(typesDir, "generated/http.d.ts"),
			join(stageGenerated, "http.d.ts"),
		);

		await Bun.write(
			join(tempDir, "package.json"),
			JSON.stringify({
				name: "keyzori-dts-build",
				private: true,
				type: "module",
			}),
		);

		await Bun.write(
			join(tempDir, "tsconfig.json"),
			JSON.stringify(
				{
					compilerOptions: {
						lib: ["ESNext", "DOM"],
						target: "ESNext",
						module: "NodeNext",
						moduleResolution: "NodeNext",
						verbatimModuleSyntax: true,
						strict: true,
						skipLibCheck: false,
						noFallthroughCasesInSwitch: true,
						noUncheckedIndexedAccess: true,
						noImplicitOverride: true,
						declaration: true,
						emitDeclarationOnly: true,
						rootDir: "./src",
						outDir: "./dist",
						types: [],
					},
					include: ["src/**/*.ts"],
				},
				null,
				"\t",
			),
		);

		await run([tscBin, "-p", join(tempDir, "tsconfig.json")], tempDir);

		await cp(stageOut, distDir, { recursive: true });
		await mkdir(join(distDir, "types/generated"), { recursive: true });
		await cp(
			join(stageGenerated, "http.d.ts"),
			join(distDir, "types/generated/http.d.ts"),
		);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}

	await cp(join(repoRoot, "README.md"), join(distDir, "README.md"));
	await cp(join(repoRoot, "LICENSE"), join(distDir, "LICENSE"));

	// Omit repo-only Bun canary engines/packageManager locks so Node 24+ and Bun consumers install cleanly.
	const stagedPackageJson = {
		name: manifest.name,
		version: manifest.version,
		description: manifest.description,
		license: manifest.license,
		type: manifest.type,
		sideEffects: false,
		repository: manifest.repository,
		types: "./index.d.ts",
		exports: {
			".": {
				types: "./index.d.ts",
				import: "./index.js",
			},
			"./types": {
				types: "./types/index.d.ts",
			},
		},
		files: [
			"index.js",
			"index.d.ts",
			"KeyzoriClient.d.ts",
			"http.d.ts",
			"types/",
			"README.md",
			"LICENSE",
		],
	};

	await Bun.write(
		join(distDir, "package.json"),
		`${JSON.stringify(stagedPackageJson, null, "\t")}\n`,
	);

	void dirname(tscBin);
	console.log(`Built keyzori@${manifest.version} into ${distDir}`);
}

await build();
