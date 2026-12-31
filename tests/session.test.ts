import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	mkdtemp,
	mkdir,
	readFile,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Sessions, instructions } from "../src/session";

const roots: string[] = [];
async function setup() {
	const home = await mkdtemp(path.join(os.tmpdir(), "rupture-session-"));
	roots.push(home);
	return { home, sessions: new Sessions(home, "workspace-a") };
}
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
	);
});

describe("Sessions", () => {
	test("creates, appends, loads, orders, branches, and exports sessions", async () => {
		const { home, sessions } = await setup();
		const first = sessions.create();
		sessions.append(first, { role: "user", text: "hello" });
		const second = sessions.create();
		sessions.append(second, { role: "user", text: "next" });
		sessions.append(second, { role: "assistant", text: "done" });
		expect(sessions.list()[0]).toBe(second);
		expect(sessions.load(first)).toEqual([{ role: "user", text: "hello" }]);
		const branch = sessions.branch(first);
		expect(branch).not.toBe(first);
		expect(sessions.load(branch)).toEqual(sessions.load(first));
		const exported = sessions.exportTo(first);
		expect(path.dirname(exported)).toBe(path.join(home, "exports"));
		expect(JSON.parse(await readFile(exported, "utf8"))).toEqual(
			sessions.load(first),
		);
	});

	test("rejects invalid ids and throws for corruption before the final interrupted line", async () => {
		const { sessions } = await setup();
		const id = sessions.create();
		expect(() => sessions.load("../escape")).toThrow("Invalid session id");
		sessions.append(id, { ok: true });
		const file = path.join(sessions["dir"], id);
		await writeFile(file, '{"ok":true}\n{broken');
		expect(sessions.load(id)).toEqual([{ ok: true }]);
		await writeFile(file, '{bad}\n{"ok":true}\n');
		expect(() => sessions.load(id)).toThrow("Corrupt session record");
	});

	test("truncates an interrupted tail before appending a new event", async () => {
		const { sessions } = await setup();
		const id = sessions.create();
		await sessions.append(id, { a: 1 });
		await writeFile(path.join(sessions["dir"], id), '{"a":1}\n{"partial":');
		sessions.append(id, { a: 2 });
		expect(sessions.load(id)).toEqual([{ a: 1 }, { a: 2 }]);
	});

	test("keeps a complete final JSON record even without a trailing newline", async () => {
		const { sessions } = await setup();
		const id = sessions.create();
		await writeFile(path.join(sessions["dir"], id), '{"complete":true}');
		expect(sessions.load(id)).toEqual([{ complete: true }]);
		sessions.append(id, { next: true });
		expect(sessions.load(id)).toEqual([{ complete: true }, { next: true }]);
	});

	test("redacts secret fields, common credential forms, and known environment values", async () => {
		const { sessions } = await setup();
		const id = sessions.create();
		process.env.RUPTURE_TEST_API_KEY = "known-secret-value";
		try {
			sessions.append(id, {
				password: "raw",
				line: "Bearer abcdefghijklmnop",
				github: "ghp_abcdefghijklmnopqrstuvwxyz123456",
				known: "known-secret-value",
				config: "api_key=abcdefghijklmno",
				message: { raw: "tokens=123, input_tokens=456", token_count: 123 },
			});
		} finally {
			delete process.env.RUPTURE_TEST_API_KEY;
		}
		const data = JSON.stringify(sessions.load(id));
		expect(data).not.toContain("known-secret-value");
		expect(data).not.toContain("ghp_");
		expect(data).not.toContain("abcdefghijklmnop");
		expect(data).not.toContain("abcdefghijklmno");
		expect(data).toContain("[REDACTED]");
		expect(data).toContain('"tokens=123, input_tokens=456"');
		expect(data).toContain('"token_count":123');
	});

	test("list excludes sessions without a user message, orders by recency, and prunes stale empties", async () => {
		const { sessions } = await setup();
		const empty = sessions.create();
		const older = sessions.create();
		sessions.append(older, { role: "user", text: "older prompt" });
		const newer = sessions.create();
		sessions.append(newer, {
			type: "user",
			time: 1,
			message: { role: "user", text: "newer prompt" },
		});
		const assistantOnly = sessions.create();
		sessions.append(assistantOnly, { role: "assistant", text: "no user yet" });
		const stale = sessions.create();
		const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
		await utimes(path.join(sessions["dir"], stale), twoDaysAgo, twoDaysAgo);
		const past = new Date(Date.now() - 5_000);
		await utimes(path.join(sessions["dir"], older), past, past);
		expect(sessions.list()).toEqual([newer, older]);
		expect(existsSync(path.join(sessions["dir"], stale))).toBe(false);
		expect(existsSync(path.join(sessions["dir"], empty))).toBe(true);
	});

	test("entries derives titles from the first user message", async () => {
		const { sessions } = await setup();
		const engine = sessions.create();
		sessions.append(engine, { type: "usage", cost: 0 });
		sessions.append(engine, {
			type: "user",
			time: 1,
			message: { role: "user", text: "Fix the login bug\nmore detail below" },
		});
		const long = sessions.create();
		sessions.append(long, { role: "user", text: `  ${"x".repeat(90)}` });
		const entries = sessions.entries();
		expect(entries.map(({ id }) => id)).toEqual(sessions.list());
		const first = entries.find(({ id }) => id === engine);
		expect(first).toMatchObject({ id: engine, title: "Fix the login bug" });
		expect(typeof first?.updated).toBe("number");
		expect(entries.find(({ id }) => id === long)?.title).toBe("x".repeat(60));
	});

	test("many appends stay correct and fast, and torn-tail repair survives a later torn write", async () => {
		const { sessions } = await setup();
		const id = sessions.create();
		sessions.append(id, {
			role: "user",
			text: "pad",
			pad: "p".repeat(4_000_000),
		});
		const start = Date.now();
		for (let i = 0; i < 200; i++) sessions.append(id, { i });
		expect(Date.now() - start).toBeLessThan(2_500);
		const file = path.join(sessions["dir"], id);
		const good = await readFile(file, "utf8");
		await writeFile(file, `${good}{"torn":`);
		sessions.append(id, { done: true });
		const events = sessions.load(id);
		expect(events).toHaveLength(202);
		expect(events[1]).toEqual({ i: 0 });
		expect(events[200]).toEqual({ i: 199 });
		expect(events[201]).toEqual({ done: true });
	});

	test("userTurns orders user messages across both shapes and trims to 80 chars", async () => {
		const { sessions } = await setup();
		const id = sessions.create();
		sessions.append(id, { type: "usage", cost: 0 });
		sessions.append(id, { role: "user", text: "first ask\nmore detail" });
		sessions.append(id, { role: "assistant", text: "answer" });
		sessions.append(id, {
			type: "user",
			time: 2,
			message: { role: "user", text: `  ${"y".repeat(100)}` },
		});
		sessions.append(id, { type: "tool", name: "bash" });
		sessions.append(id, { role: "user", text: "third" });
		expect(sessions.userTurns(id)).toEqual([
			{ turn: 1, text: "first ask" },
			{ turn: 2, text: "y".repeat(80) },
			{ turn: 3, text: "third" },
		]);
		expect(sessions.userTurns(crypto.randomUUID())).toEqual([]);
		expect(sessions.userTurns("../escape")).toEqual([]);
	});

	test("fork without a turn matches whole-conversation branch behavior", async () => {
		const { sessions } = await setup();
		const id = sessions.create();
		sessions.append(id, { role: "user", text: "origin" });
		sessions.append(id, { role: "assistant", text: "reply" });
		const viaBranch = sessions.branch(id);
		const viaFork = sessions.fork(id);
		expect(viaFork).not.toBe(id);
		expect(sessions.load(viaFork)).toEqual(sessions.load(id));
		expect(sessions.load(viaFork)).toEqual(sessions.load(viaBranch));
		expect(await readFile(path.join(sessions["dir"], viaFork), "utf8")).toBe(
			await readFile(path.join(sessions["dir"], viaBranch), "utf8"),
		);
	});

	test("fork(uptoTurn=1) keeps turn 1's full exchange and drops later turns", async () => {
		const { sessions } = await setup();
		const id = sessions.create();
		sessions.append(id, { role: "user", text: "turn one ask" });
		sessions.append(id, { role: "assistant", text: "turn one answer" });
		sessions.append(id, { type: "tool", name: "bash", output: "ok" });
		sessions.append(id, {
			type: "user",
			time: 2,
			message: { role: "user", text: "turn two ask" },
		});
		sessions.append(id, { role: "assistant", text: "turn two answer" });
		sessions.append(id, { role: "user", text: "turn three ask" });
		sessions.append(id, { role: "assistant", text: "turn three answer" });
		const before = sessions.load(id);
		const fork = sessions.fork(id, 1);
		const raw = await readFile(path.join(sessions["dir"], fork), "utf8");
		expect(raw.endsWith("\n")).toBe(true);
		const events = raw
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
		expect(events).toEqual([
			{ role: "user", text: "turn one ask" },
			{ role: "assistant", text: "turn one answer" },
			{ type: "tool", name: "bash", output: "ok" },
		]);
		expect(sessions.userTurns(fork)).toEqual([
			{ turn: 1, text: "turn one ask" },
		]);
		expect(sessions.load(id)).toEqual(before);
		const last = sessions.fork(id, 3);
		expect(sessions.load(last)).toEqual(before);
	});

	test("forked sessions surface in entries with a title, and bad ids or turns throw", async () => {
		const { sessions } = await setup();
		const id = sessions.create();
		sessions.append(id, { role: "user", text: "Fix the parser\ndetails" });
		sessions.append(id, { role: "assistant", text: "done" });
		const fork = sessions.fork(id, 1);
		expect(sessions.entries().find((entry) => entry.id === fork)).toMatchObject(
			{ id: fork, title: "Fix the parser" },
		);
		expect(() => sessions.fork(crypto.randomUUID())).toThrow();
		expect(() => sessions.fork("../escape")).toThrow("Invalid session id");
		expect(() => sessions.fork(id, 0)).toThrow("Invalid turn");
		expect(() => sessions.fork(id, 1.5)).toThrow("Invalid turn");
		expect(() => sessions.fork(id, 5)).toThrow(
			"Invalid turn: 5 (session has 1 user turns)",
		);
	});

	test("separates workspaces by hashed id and refuses symlink session files", async () => {
		const { home } = await setup();
		const a = new Sessions(home, "a");
		const b = new Sessions(home, "b");
		const id = a.create();
		expect(b.list()).toEqual([]);
		const target = path.join(home, "other");
		await writeFile(target, "");
		await rm(path.join(a["dir"], id));
		await symlink(target, path.join(a["dir"], id));
		expect(() => a.load(id)).toThrow("Invalid session file");
	});
});

describe("instructions", () => {
	test("reads AGENTS.md and a concise skill index without following symlinks", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "rupture-instructions-"));
		roots.push(root);
		await writeFile(path.join(root, "AGENTS.md"), "# Rules\nBe clear.");
		const skills = path.join(root, ".agents", "skills");
		await mkdir(path.join(skills, "alpha"), { recursive: true });
		await writeFile(
			path.join(skills, "alpha", "SKILL.md"),
			"---\nname: alpha\ndescription: A short skill summary.\n---\nLong instructions are not indexed.",
		);
		const external = await mkdtemp(
			path.join(os.tmpdir(), "rupture-external-skill-"),
		);
		roots.push(external);
		await mkdir(path.join(external, "linked"));
		await writeFile(
			path.join(external, "linked", "SKILL.md"),
			"description: external",
		);
		await symlink(path.join(external, "linked"), path.join(skills, "linked"));
		const result = instructions(root);
		expect(result).toContain("Be clear.");
		expect(result).toContain("alpha: A short skill summary.");
		expect(result).not.toContain("Long instructions");
		expect(result).not.toContain("external");
	});

	test("does not follow a symlinked .agents parent", async () => {
		const root = await mkdtemp(
			path.join(os.tmpdir(), "rupture-instructions-parent-"),
		);
		roots.push(root);
		const external = await mkdtemp(
			path.join(os.tmpdir(), "rupture-instructions-outside-"),
		);
		roots.push(external);
		await mkdir(path.join(external, "skills", "outside"), { recursive: true });
		await writeFile(
			path.join(external, "skills", "outside", "SKILL.md"),
			"description: should not appear",
		);
		await symlink(external, path.join(root, ".agents"));
		expect(instructions(root)).not.toContain("outside");
	});
});
