import { afterEach, describe, expect, test } from "bun:test";
import {
	chmod,
	mkdtemp,
	mkdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Tools } from "../src/tools";

const roots: string[] = [];
async function setup(
	opts: {
		approve?: boolean;
		patch?: (text: string, args: Record<string, any>) => string;
	} = {},
) {
	const root = await mkdtemp(path.join(os.tmpdir(), "rupture-tools-"));
	roots.push(root);
	const approvals: string[] = [],
		changed: string[] = [];
	const tools = new Tools(
		root,
		async (op, text, args) =>
			op === "anchor"
				? `opaque-anchor:${text.length}`
				: (opts.patch?.(text, args) ?? args.content),
		async (q) => {
			approvals.push(q);
			return opts.approve ?? true;
		},
		async (p) => {
			changed.push(p);
		},
	);
	return { root, tools, approvals, changed };
}
const run = (t: Tools, name: string, args: Record<string, any>) =>
	t.run(name, args, new AbortController().signal);
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
	);
});

describe("workspace tools", () => {
	test("reads UTF-8 files and lists directories", async () => {
		const { root, tools } = await setup();
		await writeFile(path.join(root, "hello.txt"), "hello");
		expect(await run(tools, "read", { path: "hello.txt" })).toBe(
			"opaque-anchor:5",
		);
		expect(await run(tools, "read", { path: "." })).toContain("file hello.txt");
	});

	test("rejects traversal, protected names, and escaping symlinks", async () => {
		const { root, tools } = await setup();
		await writeFile(path.join(root, ".env"), "nope");
		const outside = path.join(os.tmpdir(), `rupture-out-${Date.now()}.txt`);
		await writeFile(outside, "secret");
		await symlink(outside, path.join(root, "escape.txt"));
		try {
			await expect(
				run(tools, "read", { path: "../outside" }),
			).rejects.toThrow();
			await expect(run(tools, "read", { path: ".env" })).rejects.toThrow();
			await expect(
				run(tools, "read", { path: "escape.txt" }),
			).rejects.toThrow();
		} finally {
			await rm(outside, { force: true });
		}
	});

	test("requires approval before atomic write and reports changed path", async () => {
		const { root, tools, approvals, changed } = await setup();
		await run(tools, "write", { path: "new.txt", content: "new value" });
		expect(await readFile(path.join(root, "new.txt"), "utf8")).toBe(
			"new value",
		);
		expect(approvals).toHaveLength(1);
		expect(changed).toEqual(["new.txt"]);
	});

	test("creates missing parent directories only after approval and preserves executable mode", async () => {
		const { root, tools } = await setup();
		await run(tools, "write", {
			path: "nested/deeper/new.txt",
			content: "created",
		});
		expect(
			await readFile(path.join(root, "nested/deeper/new.txt"), "utf8"),
		).toBe("created");
		if (process.platform !== "win32") {
			const executable = path.join(root, "run.sh");
			await writeFile(executable, "echo old");
			await chmod(executable, 0o755);
			await run(tools, "write", { path: "run.sh", content: "echo new" });
			expect((await stat(executable)).mode & 0o111).toBe(0o111);
		}
	});

	test("rejects writing through symlinks and to obvious private key files", async () => {
		const { root, tools } = await setup();
		const outside = path.join(root, "..", "outside-secret.txt");
		await writeFile(outside, "outside");
		await symlink(outside, path.join(root, "alias.txt"));
		try {
			await expect(
				run(tools, "write", { path: "alias.txt", content: "bad" }),
			).rejects.toThrow("Symlinks");
			await expect(
				run(tools, "write", { path: "cert.pem", content: "private" }),
			).rejects.toThrow("denied");
		} finally {
			await rm(outside, { force: true });
		}
	});

	test("does not write when approval is declined", async () => {
		const { root, tools } = await setup({ approve: false });
		await expect(
			run(tools, "write", { path: "no.txt", content: "x" }),
		).rejects.toThrow("not approved");
		await expect(readFile(path.join(root, "no.txt"))).rejects.toThrow();
	});

	test("checks snapshots and selected range hashes before editing", async () => {
		const { root, tools, approvals } = await setup({
			patch: () => "one\nchanged\nthree",
		});
		const initial = "one\ntwo\nthree";
		await writeFile(path.join(root, "a.txt"), initial);
		await run(tools, "edit", {
			path: "a.txt",
			snapshot: "opaque-anchor:15",
			start: 2,
			end: 2,
			hash: "first-line-id",
			endHash: "last-line-id",
			content: "changed",
		});
		expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe(
			"one\nchanged\nthree",
		);
		expect(approvals[0]).toContain("@@");
	});

	test("grep and glob ignore protected trees", async () => {
		const { root, tools } = await setup();
		await mkdir(path.join(root, ".git"));
		await writeFile(path.join(root, ".git", "config"), "needle");
		await writeFile(path.join(root, "src.ts"), "needle here");
		expect(await run(tools, "grep", { pattern: "needle" })).toBe(
			"src.ts:1:needle here",
		);
		expect(await run(tools, "glob", { pattern: "*.ts" })).toBe("src.ts");
	});

	test("honors cancellation before starting", async () => {
		const { tools } = await setup();
		const controller = new AbortController();
		controller.abort();
		await expect(
			tools.run("read", { path: "." }, controller.signal),
		).rejects.toThrow("cancelled");
	});
});
