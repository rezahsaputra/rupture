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
		anchor?: (text: string) => string;
		patch?: (text: string, args: Record<string, any>) => string;
	} = {},
) {
	const root = await mkdtemp(path.join(os.tmpdir(), "rupture-tools-"));
	roots.push(root);
	const approvals: string[] = [],
		actions: (string | undefined)[] = [],
		changed: string[] = [];
	const tools = new Tools(
		root,
		async (op, text, args) =>
			op === "anchor"
				? (opts.anchor?.(text) ?? `opaque-anchor:${text.length}`)
				: (opts.patch?.(text, args) ?? args.content),
		async (q, action) => {
			approvals.push(q);
			actions.push(action);
			return opts.approve ?? true;
		},
		async (p) => {
			changed.push(p);
		},
	);
	return { root, tools, approvals, actions, changed };
}
// Faithful JS port of core/hashline.blood for realistic anchor/patch mocks.
function hashText(text: string): string {
	let hash = 0;
	for (const byte of Buffer.from(text, "utf8"))
		hash = (hash * 31 + byte) % 4294967291;
	return String(hash);
}
function splitLines(text: string): string[] {
	if (!text) return [];
	const parts = text.split("\n");
	if (text.endsWith("\n")) parts.pop();
	return parts.map((p) => (p.endsWith("\r") ? p.slice(0, -1) : p));
}
function anchorText(text: string): string {
	const records = splitLines(text).map(
		(line, i) => `${i + 1}#${hashText(line)}|${line}`,
	);
	return `snapshot=${hashText(text)}\n${records.join("\n")}`;
}
function patchText(text: string, args: Record<string, any>): string {
	const header = `snapshot=${hashText(text)}`;
	if (![header, `${header}\n`, anchorText(text)].includes(args.snapshot))
		throw new Error("stale snapshot");
	const lines = splitLines(text);
	if (args.start < 1 || args.end < args.start || args.end > lines.length)
		throw new Error("bad range");
	if (
		hashText(lines[args.start - 1]) !== args.hash ||
		hashText(lines[args.end - 1]) !== args.endHash
	)
		throw new Error("stale line hash");
	const newline = text.includes("\r\n") ? "\r\n" : "\n";
	const next = [
		...lines.slice(0, args.start - 1),
		...splitLines(args.content),
		...lines.slice(args.end),
	];
	return (
		next.join(newline) + (text.endsWith("\n") && next.length ? newline : "")
	);
}
const recordOf = (out: string, n: number) =>
	out.split("\n").find((r) => r.startsWith(`${n}#`)) ?? "";
const hashOf = (out: string, n: number) =>
	recordOf(out, n).slice(`${n}#`.length).split("|")[0];
const headerOf = (out: string) =>
	out.split("\n").find((r) => r.startsWith("snapshot=")) ?? "";
const run = (t: Tools, name: string, args: Record<string, any>) =>
	t.run(name, args, new AbortController().signal);
afterEach(async () => {
	// A killed shell can hold its cwd for a moment on Windows; retry briefly.
	await Promise.all(
		roots.splice(0).map(async (r) => {
			for (let attempt = 0; ; attempt++) {
				try {
					return await rm(r, { recursive: true, force: true });
				} catch (error) {
					if (attempt >= 20) throw error;
					await new Promise((ok) => setTimeout(ok, 250));
				}
			}
		}),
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

	test("ranged read keeps absolute anchors and reports range and total", async () => {
		const { root, tools } = await setup({ anchor: anchorText });
		const body = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join(
			"\n",
		);
		await writeFile(path.join(root, "big.txt"), body);
		const full = await run(tools, "read", { path: "big.txt" });
		expect(full).toBe(anchorText(body));
		const rows = full.split("\n");
		expect(
			await run(tools, "read", { path: "big.txt", offset: 10, limit: 5 }),
		).toBe(`${rows[0]}\n[lines 10-14 of 40]\n${rows.slice(10, 15).join("\n")}`);
		expect(await run(tools, "read", { path: "big.txt", offset: 38 })).toBe(
			`${rows[0]}\n[lines 38-40 of 40]\n${rows.slice(38, 41).join("\n")}`,
		);
		expect(await run(tools, "read", { path: "big.txt", limit: 2 })).toBe(
			`${rows[0]}\n[lines 1-2 of 40]\n${rows.slice(1, 3).join("\n")}`,
		);
		await expect(
			run(tools, "read", { path: "big.txt", offset: 0 }),
		).rejects.toThrow("offset must be a positive integer");
		await expect(
			run(tools, "read", { path: "big.txt", offset: 41 }),
		).rejects.toThrow("40 lines");
	});

	test("ranged read opens files beyond the full-read cap", async () => {
		const { root, tools } = await setup({ anchor: anchorText });
		const body = Array.from(
			{ length: 100_000 },
			(_, i) => `line ${i + 1} ${"x".repeat(40)}`,
		).join("\n");
		expect(Buffer.byteLength(body)).toBeGreaterThan(4 * 1024 * 1024);
		await writeFile(path.join(root, "huge.txt"), body);
		await expect(run(tools, "read", { path: "huge.txt" })).rejects.toThrow(
			"too large",
		);
		const slice = await run(tools, "read", {
			path: "huge.txt",
			offset: 99_999,
			limit: 5,
		});
		expect(slice).toContain("[lines 99999-100000 of 100000]");
		expect(slice).toContain(
			`99999#${hashText(`line 99999 ${"x".repeat(40)}`)}|`,
		);
		await expect(
			run(tools, "read", { path: "huge.txt", offset: 1 }),
		).rejects.toThrow("exceeds 4 MiB");
	}, 30000);

	test("edit returns fresh anchors that chain into a follow-up edit", async () => {
		const { root, tools } = await setup({
			anchor: anchorText,
			patch: patchText,
		});
		await writeFile(path.join(root, "seq.txt"), "a\nb\nc\nd\ne");
		const first = await run(tools, "read", { path: "seq.txt" });
		const res1 = await run(tools, "edit", {
			path: "seq.txt",
			snapshot: headerOf(first),
			start: 3,
			end: 3,
			hash: hashOf(first, 3),
			endHash: hashOf(first, 3),
			content: "C\nC2",
		});
		const now = "a\nb\nC\nC2\nd\ne";
		expect(res1.startsWith("Edited seq.txt\nsnapshot=")).toBe(true);
		expect(headerOf(res1)).toBe(`snapshot=${hashText(now)}`);
		expect(recordOf(res1, 3)).toBe(`3#${hashText("C")}|C`);
		expect(recordOf(res1, 5)).toBe(`5#${hashText("d")}|d`);
		const res2 = await run(tools, "edit", {
			path: "seq.txt",
			snapshot: headerOf(res1),
			start: 5,
			end: 5,
			hash: hashOf(res1, 5),
			endHash: hashOf(res1, 5),
			content: "D",
		});
		expect(await readFile(path.join(root, "seq.txt"), "utf8")).toBe(
			"a\nb\nC\nC2\nD\ne",
		);
		expect(recordOf(res2, 5)).toBe(`5#${hashText("D")}|D`);
		expect(recordOf(res2, 3)).toBe(`3#${hashText("C")}|C`);
		expect(recordOf(res2, 1)).toBe("");
	});

	test("bash honors a custom timeout and validates it before approval", async () => {
		const { tools, approvals } = await setup();
		expect(await run(tools, "bash", { command: "echo ok" })).toContain("ok");
		const startAt = Date.now();
		await expect(
			run(tools, "bash", { command: "sleep 10", timeout: 2 }),
		).rejects.toThrow("timed out");
		expect(Date.now() - startAt).toBeLessThan(9000);
		await expect(
			run(tools, "bash", { command: "echo hi", timeout: 301 }),
		).rejects.toThrow("timeout must be at most 300 seconds");
		await expect(
			run(tools, "bash", { command: "echo hi", timeout: 0 }),
		).rejects.toThrow("timeout must be a positive integer");
		expect(approvals).toHaveLength(2);
	}, 30000);

	test("bash with a long timeout still honors cancellation", async () => {
		const { tools } = await setup();
		const controller = new AbortController();
		const startAt = Date.now();
		const pending = tools.run(
			"bash",
			{ command: "sleep 10", timeout: 120 },
			controller.signal,
		);
		setTimeout(() => controller.abort(), 500);
		await expect(pending).rejects.toThrow("cancelled");
		expect(Date.now() - startAt).toBeLessThan(9000);
	}, 30000);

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

	test("approval carries the action behind each request", async () => {
		const { root, tools, actions } = await setup({
			patch: () => "one\nchanged",
		});
		await run(tools, "write", { path: "f.txt", content: "x" });
		await writeFile(path.join(root, "a.txt"), "one\ntwo");
		await run(tools, "edit", {
			path: "a.txt",
			snapshot: "opaque-anchor:7",
			start: 2,
			end: 2,
			hash: "h",
			endHash: "h",
			content: "changed",
		});
		await run(tools, "bash", { command: "echo hi there" });
		expect(actions).toEqual(["write", "edit", "bash:echo hi there"]);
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
