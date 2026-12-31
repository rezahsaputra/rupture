import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

test("--version prints the version without a device or binary", () => {
	const result = spawnSync(
		process.execPath,
		[join(import.meta.dir, "../src/main.ts"), "--version"],
		{ encoding: "utf8", timeout: 12000 },
	);
	expect(result.status).toBe(0);
	expect(result.stdout).toMatch(/^rupture \d+\.\d+\.\d+\S* · Bun /);
}, 15000);

test("invalid --mode exits with usage before any engine setup", () => {
	const result = spawnSync(
		process.execPath,
		[join(import.meta.dir, "../src/main.ts"), "--mode", "yolo", "--print", "hi"],
		{ encoding: "utf8", timeout: 12000 },
	);
	expect(result.status).not.toBe(0);
	expect(result.stderr).toContain("--mode must be one of");
	expect(result.stderr).toContain("plan, ask, auto-edit, full-auto");
}, 15000);

test("headless CLI and doctor work offline", () => {
	const root = mkdtempSync(join(tmpdir(), "rupture-cli-"));
	try {
		writeFileSync(join(root, "README.md"), "cli through Blood");
		const run = (...args: string[]) =>
			spawnSync(
				process.execPath,
				[join(import.meta.dir, "../src/main.ts"), ...args],
				{
					cwd: root,
					env: {
						...process.env,
						RUPTURE_ROOT: root,
						RUPTURE_HOME: join(root, ".rupture"),
						RUPTURE_MODEL: "mock/local",
					},
					encoding: "utf8",
					timeout: 12000,
				},
			);
		const result = run("--print", "demo");
		expect(result.stderr).not.toContain("error:");
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("cli through Blood");
		expect(run("doctor").stdout).toContain("Blood");
		expect(run("--resume", "--print", "second").stdout).toContain("second");
		expect(run("--bad").status).not.toBe(0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);
