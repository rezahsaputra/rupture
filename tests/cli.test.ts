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

test("--help lists --output, --verbose and stdin usage", () => {
	const result = spawnSync(
		process.execPath,
		[join(import.meta.dir, "../src/main.ts"), "--help"],
		{ encoding: "utf8", timeout: 12000 },
	);
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("--output text|json");
	expect(result.stdout).toContain("--verbose");
	expect(result.stdout).toContain("stdin");
}, 15000);

test("invalid --output exits with usage before any engine setup", () => {
	const result = spawnSync(
		process.execPath,
		[
			join(import.meta.dir, "../src/main.ts"),
			"--output",
			"yaml",
			"--print",
			"hi",
		],
		{ encoding: "utf8", timeout: 12000 },
	);
	expect(result.status).not.toBe(0);
	expect(result.stderr).toContain("--output must be one of text, json");
	expect(result.stderr).toContain("rupture [--resume]");
}, 15000);

test("piped stdin still fails on mode validation before any stdin read", () => {
	const result = spawnSync(
		process.execPath,
		[join(import.meta.dir, "../src/main.ts"), "--mode", "yolo", "--print"],
		{ encoding: "utf8", input: "prompt via stdin", timeout: 12000 },
	);
	expect(result.status).not.toBe(0);
	expect(result.stderr).toContain("--mode must be one of");
}, 15000);

test("empty piped stdin throws usage as a JSON error in json mode", () => {
	const root = mkdtempSync(join(tmpdir(), "rupture-cli-"));
	try {
		const result = spawnSync(
			process.execPath,
			[join(import.meta.dir, "../src/main.ts"), "--print", "--output", "json"],
			{
				cwd: root,
				env: {
					...process.env,
					RUPTURE_ROOT: root,
					RUPTURE_HOME: join(root, ".rupture"),
					RUPTURE_MODEL: "mock/local",
					RUPTURE_ACCOUNT_SOCKET: "",
				},
				encoding: "utf8",
				input: "   \n",
				timeout: 12000,
			},
		);
		expect(result.status).toBe(1);
		const parsed = JSON.parse(result.stdout.trim());
		expect(parsed.error).toContain("rupture [--resume]");
		expect(result.stderr).toContain("Rupture · ");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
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

// Like "headless CLI and doctor work offline", these need the blood core (CI/Docker).
test("headless reads the prompt from stdin", () => {
	const root = mkdtempSync(join(tmpdir(), "rupture-cli-"));
	try {
		writeFileSync(join(root, "README.md"), "cli through Blood");
		const result = spawnSync(
			process.execPath,
			[join(import.meta.dir, "../src/main.ts"), "--print"],
			{
				cwd: root,
				env: {
					...process.env,
					RUPTURE_ROOT: root,
					RUPTURE_HOME: join(root, ".rupture"),
					RUPTURE_MODEL: "mock/local",
				},
				encoding: "utf8",
				input: "demo\n",
				timeout: 12000,
			},
		);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("cli through Blood");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);

test("--output json prints exactly one JSON object", () => {
	const root = mkdtempSync(join(tmpdir(), "rupture-cli-"));
	try {
		writeFileSync(join(root, "README.md"), "cli through Blood");
		const result = spawnSync(
			process.execPath,
			[
				join(import.meta.dir, "../src/main.ts"),
				"--print",
				"--output",
				"json",
				"demo",
			],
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
		expect(result.status).toBe(0);
		const line = result.stdout.trim();
		expect(line).not.toContain("\n");
		const parsed = JSON.parse(line);
		expect(parsed.answer).toContain("cli through Blood");
		expect(typeof parsed.session).toBe("string");
		expect(parsed.session).not.toBe("");
		expect(parsed.model).toBe("mock/local");
		expect(typeof parsed.tokens).toBe("number");
		expect(typeof parsed.cost).toBe("number");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);
