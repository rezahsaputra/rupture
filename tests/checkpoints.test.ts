import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	appendFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKPOINT_CAP, Checkpoints } from "../src/checkpoints";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
	);
});

async function repo() {
	const dir = await mkdtemp(join(tmpdir(), "rupture-checkpoints-"));
	roots.push(dir);
	const root = join(dir, "repo");
	await mkdir(root);
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString();
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test");
	git("config", "core.autocrlf", "false");
	await writeFile(join(root, ".gitignore"), "ignored.txt\n");
	await writeFile(join(root, "a.txt"), Buffer.from("alpha\r\nbravo\n"));
	await writeFile(join(root, "b.txt"), "beta\n");
	await writeFile(join(root, "ignored.txt"), "ignored\n");
	git("add", "-A");
	git("commit", "-qm", "base");
	return { root, git };
}

describe("Checkpoints", () => {
	test("save, diff, and restore round-trip byte-exactly", async () => {
		const { root } = await repo();
		const bin = Buffer.from([0x68, 0x69, 0x0d, 0x0a, 0x00, 0xff, 0x0a]);
		await mkdir(join(root, "nested", "dir"), { recursive: true });
		await writeFile(join(root, "nested", "dir", "file.bin"), bin);
		const cp = new Checkpoints(root);
		expect(cp.enabled).toBe(true);
		const c1 = await cp.save("base");
		if (!c1) throw new Error("expected a checkpoint");
		expect(c1.tree).toMatch(/^[0-9a-f]{40}$/);
		expect(c1.id).toBe(c1.tree.slice(0, 12));
		expect(c1.label).toBe("base");

		await writeFile(join(root, "a.txt"), "changed\n");
		await rm(join(root, "b.txt"));
		await writeFile(join(root, "extra.txt"), "later\n");
		await rm(join(root, "nested"), { recursive: true });
		await writeFile(join(root, "ignored.txt"), "ignored2\n");

		const lines = (await cp.diff(c1.id)).split("\n").sort();
		expect(lines).toEqual([
			"A b.txt",
			"A nested/dir/file.bin",
			"D extra.txt",
			"M a.txt",
		]);

		const changed = (await cp.restore(c1.id)).sort();
		expect(changed).toEqual([
			"a.txt",
			"b.txt",
			"extra.txt",
			"nested/dir/file.bin",
		]);
		expect(
			(await readFile(join(root, "a.txt"))).equals(
				Buffer.from("alpha\r\nbravo\n"),
			),
		).toBe(true);
		expect((await readFile(join(root, "b.txt"))).equals(Buffer.from("beta\n"))).toBe(
			true,
		);
		expect(await Bun.file(join(root, "extra.txt")).exists()).toBe(false);
		expect(
			(await readFile(join(root, "nested", "dir", "file.bin"))).equals(bin),
		).toBe(true);
		expect(await readFile(join(root, "ignored.txt"), "utf8")).toBe("ignored2\n");
		expect(await cp.diff(c1.id)).toBe("");
	});

	test("second save with no changes returns undefined", async () => {
		const { root } = await repo();
		const cp = new Checkpoints(root);
		expect(await cp.save("first")).toBeDefined();
		expect(await cp.save("second")).toBeUndefined();
	});

	test("list returns newest first", async () => {
		const { root } = await repo();
		const cp = new Checkpoints(root);
		await cp.save("one");
		await writeFile(join(root, "a.txt"), "v2\n");
		await cp.save("two");
		await writeFile(join(root, "a.txt"), "v3\n");
		await cp.save("three");
		const listed = await cp.list();
		expect(listed.map((c) => c.label)).toEqual(["three", "two", "one"]);
		expect(listed[0]?.time).toBeGreaterThanOrEqual(listed[2]?.time ?? 0);
	});

	test("save pins a ref, keeps JSONL valid, and leaves index, HEAD, and status alone", async () => {
		const { root, git } = await repo();
		await writeFile(join(root, "a.txt"), "dirty\n");
		await writeFile(join(root, "u.txt"), "untracked\n");
		const before = git("status", "--porcelain");
		const head = git("rev-parse", "HEAD");
		const cp = new Checkpoints(root);
		const c1 = await cp.save("one");
		if (!c1) throw new Error("expected a checkpoint");
		expect(git("status", "--porcelain")).toBe(before);
		expect(git("rev-parse", "HEAD")).toBe(head);
		const pinned = git(
			"rev-parse",
			"--verify",
			`refs/rupture/checkpoints/${c1.id}^{tree}`,
		).trim();
		expect(pinned).toBe(c1.tree);
		await writeFile(join(root, "a.txt"), "dirtier\n");
		const c2 = await cp.save("two");
		if (!c2) throw new Error("expected a checkpoint");
		const raw = await readFile(
			join(root, ".git", "rupture", "checkpoints.jsonl"),
			"utf8",
		);
		const parsed = raw
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(parsed.map((e) => e.id)).toEqual([c1.id, c2.id]);
	});

	test("prunes oldest entries beyond the cap and deletes their refs", async () => {
		const { root, git } = await repo();
		const cp = new Checkpoints(root);
		const c1 = await cp.save("oldest");
		if (!c1) throw new Error("expected a checkpoint");
		const fakes = Array.from({ length: CHECKPOINT_CAP - 1 }, (_, i) =>
			JSON.stringify({
				id: `fake${String(i).padStart(8, "0")}`,
				label: `fake ${i}`,
				time: Date.now(),
				tree: "0".repeat(40),
			}),
		);
		await appendFile(
			join(root, ".git", "rupture", "checkpoints.jsonl"),
			`${fakes.join("\n")}\n`,
		);
		await writeFile(join(root, "a.txt"), "newer\n");
		const c2 = await cp.save("newest");
		if (!c2) throw new Error("expected a checkpoint");
		const listed = await cp.list();
		expect(listed.length).toBe(CHECKPOINT_CAP);
		expect(listed[0]?.id).toBe(c2.id);
		expect(listed.some((e) => e.id === c1.id)).toBe(false);
		expect(() =>
			git("rev-parse", "--verify", "-q", `refs/rupture/checkpoints/${c1.id}`),
		).toThrow();
		const raw = await readFile(
			join(root, ".git", "rupture", "checkpoints.jsonl"),
			"utf8",
		);
		const parsed = raw
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(parsed.length).toBe(CHECKPOINT_CAP);
	});

	test("unknown id is refused", async () => {
		const { root } = await repo();
		const cp = new Checkpoints(root);
		await cp.save("one");
		await expect(cp.restore("deadbeef0000")).rejects.toThrow(
			"Unknown checkpoint",
		);
		await expect(cp.diff("deadbeef0000")).rejects.toThrow("Unknown checkpoint");
	});

	test("non-git directory disables everything cheaply", async () => {
		const dir = await mkdtemp(join(tmpdir(), "rupture-nogit-"));
		roots.push(dir);
		const cp = new Checkpoints(dir);
		expect(cp.enabled).toBe(false);
		expect(await cp.save("x")).toBeUndefined();
		expect(await cp.list()).toEqual([]);
		await expect(cp.restore("abc")).rejects.toThrow(
			"Checkpoints require a Git repository",
		);
		await expect(cp.diff("abc")).rejects.toThrow(
			"Checkpoints require a Git repository",
		);
	});
});
