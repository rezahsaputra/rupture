import { afterEach, describe, expect, test } from "bun:test";
import {
	chmod,
	lstat,
	mkdtemp,
	mkdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { preview, Worktree } from "../src/worktrees";

const roots: string[] = [];
async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "rupture-worktree-test-"));
	roots.push(dir);
	const root = join(dir, "repo");
	const slot = join(dir, "slot");
	const home = join(dir, "home");
	await mkdir(root);
	await mkdir(slot);
	await mkdir(home);
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, stdio: "ignore" });
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test");
	await writeFile(join(root, ".gitignore"), "ignored.txt\n");
	await writeFile(join(root, "tracked.txt"), "committed\n");
	await writeFile(join(root, ".env"), "secret\n");
	await writeFile(join(root, "ignored.txt"), "ignored\n");
	git("add", ".gitignore", "tracked.txt");
	git("commit", "-qm", "base");
	await writeFile(join(root, "tracked.txt"), "local dirty\n");
	await writeFile(join(root, "new.txt"), "untracked\n");
	return { root, slot, home };
}

afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
	);
});

describe("Worktree", () => {
	test("snapshots dirty tracked and allowed untracked files, excluding secrets and ignored files", async () => {
		const { root, slot, home } = await fixture();
		const wt = new Worktree(root, slot, home);
		await wt.prepare();
		expect(await readFile(join(slot, "work", "tracked.txt"), "utf8")).toBe(
			"local dirty\n",
		);
		expect(await readFile(join(slot, "work", "new.txt"), "utf8")).toBe(
			"untracked\n",
		);
		expect(await Bun.file(join(slot, "work", ".env")).exists()).toBe(false);
		expect(await Bun.file(join(slot, "work", "ignored.txt")).exists()).toBe(
			false,
		);
		expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe(
			"local dirty\n",
		);
		await wt.clean();
		expect(await Bun.file(join(slot, "work")).exists()).toBe(false);
	});

	test("patch includes add, modify, and delete and apply refuses stale main files", async () => {
		const { root, slot, home } = await fixture();
		const wt = new Worktree(root, slot, home);
		await wt.prepare();
		await writeFile(join(slot, "work", "tracked.txt"), "agent result\n");
		await writeFile(join(slot, "work", "new.txt"), "agent addition\n");
		await rm(join(slot, "work", ".gitignore"));
		const patch = await wt.patch();
		expect(patch).toContain('"path":"tracked.txt"');
		expect(patch).toContain('"path":"new.txt"');
		expect(patch).toContain('"path":".gitignore"');
		await wt.apply(patch);
		expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe(
			"agent result\n",
		);
		expect(await Bun.file(join(root, ".gitignore")).exists()).toBe(false);
		await wt.clean();

		const second = new Worktree(root, slot, home);
		await second.prepare();
		await writeFile(join(slot, "work", "tracked.txt"), "other agent\n");
		const stalePatch = await second.patch();
		await writeFile(join(root, "tracked.txt"), "user concurrent edit\n");
		await expect(second.apply(stalePatch)).rejects.toThrow(/stale|changed/i);
	});

	test("rejects symlinks and path traversal in a patch", async () => {
		const { root, slot, home } = await fixture();
		const wt = new Worktree(root, slot, home);
		await wt.prepare();
		await expect(
			wt.apply(
				JSON.stringify({
					version: 1,
					files: [{ path: "../escape", before: null, after: "owned" }],
				}),
			),
		).rejects.toThrow();
		await wt.clean();
	});

	test("returns an empty patch without changes and previews changed files as unified diffs", async () => {
		const { root, slot, home } = await fixture();
		const wt = new Worktree(root, slot, home);
		await wt.prepare();
		expect(await wt.patch()).toBe("");
		await writeFile(join(slot, "work", "tracked.txt"), "changed\n");
		const rendered = preview(await wt.patch());
		expect(rendered).toContain("--- a/tracked.txt");
		expect(rendered).toContain("+++ b/tracked.txt");
		expect(rendered).toContain("-local dirty");
		expect(rendered).toContain("+changed");
		await wt.clean();
	});

	test("creates a detached Git worktree without changing the main index or HEAD", async () => {
		const { root, slot, home } = await fixture();
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		const head = git(root, "rev-parse", "HEAD");
		const indexHash = createHash("sha256")
			.update(await readFile(join(root, ".git", "index")))
			.digest("hex");
		const wt = new Worktree(root, slot, home);
		await wt.prepare();
		expect(git(join(slot, "work"), "rev-parse", "--is-inside-work-tree")).toBe(
			"true",
		);
		expect(git(join(slot, "work"), "status", "--porcelain")).toBe("");
		await writeFile(join(slot, "work", "tracked.txt"), "worker changed\n");
		expect(git(join(slot, "work"), "status", "--porcelain")).toContain(
			"M tracked.txt",
		);
		expect(git(root, "rev-parse", "HEAD")).toBe(head);
		expect(
			createHash("sha256")
				.update(await readFile(join(root, ".git", "index")))
				.digest("hex"),
		).toBe(indexHash);
		await wt.clean();
	});

	test("snapshot skips symlinks and submodules with a warning instead of throwing", async () => {
		const { root, slot, home } = await fixture();
		const head = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
		}).trim();
		execFileSync(
			"git",
			["update-index", "--add", "--cacheinfo", `160000,${head},sub`],
			{ cwd: root, stdio: "ignore" },
		);
		await mkdir(join(root, "sub"));
		let linked = false;
		try {
			await symlink(join(root, "tracked.txt"), join(root, "ln.txt"), "file");
			linked = true;
		} catch {
			// Symlink creation needs privileges on Windows; the gitlink covers it.
		}
		const wt = new Worktree(root, slot, home);
		const warnings = await wt.prepare();
		expect(warnings).toContain("sub");
		if (linked) expect(warnings).toContain("ln.txt");
		expect([...wt.warnings]).toEqual(warnings);
		expect(await readFile(join(slot, "work", "tracked.txt"), "utf8")).toBe(
			"local dirty\n",
		);
		await expect(lstat(join(slot, "work", "sub"))).rejects.toThrow();
		if (linked)
			expect(await Bun.file(join(slot, "work", "ln.txt")).exists()).toBe(false);
		await wt.clean();
	});

	test("failed merge writes a rescue patch that reapplies cleanly", async () => {
		const { root, slot, home } = await fixture();
		const wt = new Worktree(root, slot, home);
		await wt.prepare();
		await writeFile(join(slot, "work", "tracked.txt"), "worker result\n");
		const patch = await wt.patch();
		await writeFile(join(root, "tracked.txt"), "user concurrent edit\n");
		let message = "";
		try {
			await wt.apply(patch);
		} catch (e) {
			message = (e as Error).message;
		}
		expect(message).toMatch(/stale|changed/i);
		const rescue = message.match(/saved to (.+\.patch)/)?.[1] ?? "";
		expect(rescue.startsWith(join(home, "patches"))).toBe(true);
		const content = await readFile(rescue, "utf8");
		expect(content).toBe(patch);
		expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe(
			"user concurrent edit\n",
		);
		await wt.clean();
		await writeFile(join(root, "tracked.txt"), "local dirty\n");
		const second = new Worktree(root, slot, home);
		await second.prepare();
		expect(await second.apply(content)).toEqual(["tracked.txt"]);
		expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe(
			"worker result\n",
		);
		await second.clean();
	});

	test("binary worker output fails with a rescue patch preserving the bytes", async () => {
		const { root, slot, home } = await fixture();
		const wt = new Worktree(root, slot, home);
		await wt.prepare();
		await writeFile(join(slot, "work", "blob.bin"), Buffer.from([1, 0, 2]));
		let message = "";
		try {
			await wt.patch();
		} catch (e) {
			message = (e as Error).message;
		}
		expect(message).toContain("blob.bin");
		const rescue = message.match(/saved to (.+\.patch)/)?.[1] ?? "";
		const content = await readFile(rescue, "utf8");
		expect(await wt.apply(content)).toEqual(["blob.bin"]);
		expect([...(await readFile(join(root, "blob.bin")))]).toEqual([1, 0, 2]);
		await wt.clean();
	});

	test("mid-apply failure rolls back every touched file and rescues the patch", async () => {
		const { root, slot, home } = await fixture();
		const wt = new Worktree(root, slot, home);
		await wt.prepare();
		await writeFile(join(slot, "work", "added.txt"), "created by worker\n");
		await rm(join(slot, "work", "new.txt"));
		await writeFile(join(slot, "work", "tracked.txt"), "worker result\n");
		const patch = await wt.patch();
		await chmod(join(root, "tracked.txt"), 0o444);
		let message = "";
		try {
			await wt.apply(patch);
		} catch (e) {
			message = (e as Error).message;
		}
		await chmod(join(root, "tracked.txt"), 0o644);
		expect(message).toMatch(/rolled back/i);
		expect(message).toContain(".patch");
		expect(await Bun.file(join(root, "added.txt")).exists()).toBe(false);
		expect(await readFile(join(root, "new.txt"), "utf8")).toBe("untracked\n");
		expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe(
			"local dirty\n",
		);
		await wt.clean();
	});
});
