import { test, expect } from "bun:test";
import { Core } from "../src/core";
import { Log } from "../src/log";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
// Crash shim: a stand-in core that records context and exits on "boom".
function writeShim(dir: string): string {
	const shim = join(dir, "shim.ts");
	writeFileSync(
		shim,
		`#!${process.execPath}
const ctx = [];
for await (const line of console) {
	const r = JSON.parse(line);
	if (r.event === "boom") process.exit(9);
	if (r.event === "compact") ctx.length = 0;
	if (["user", "assistant", "result", "restore", "compact"].includes(r.event))
		ctx.push(r.text);
	const text = r.event === "context" ? JSON.stringify(ctx) : "ok";
	console.log(
		JSON.stringify({
			v: 1,
			id: r.id,
			session: r.session,
			agent: r.agent,
			event: "ok",
			text,
		}),
	);
}
`,
	);
	chmodSync(shim, 0o755);
	return shim;
}
test("Blood decides each turn, approval, context and worker limits", async () => {
	const core = new Core("test", "main");
	try {
		expect(await core.send("user", { text: "question" })).toBe("model");
		expect(await core.send("assistant", { text: "response", count: 1 })).toBe(
			"tool",
		);
		expect(await core.send("permit", { name: "bash" })).toBe("ask");
		expect(await core.send("permit", { name: "read" })).toBe("allow");
		expect(await core.send("permit", { name: "unknown" })).toBe("deny");
		expect(await core.send("result", { text: "output" })).toBe("model");
		expect(await core.send("assistant", { text: "answer" })).toBe("done");
		expect(JSON.parse(await core.send("context"))).toEqual([
			"question",
			"response",
			"output",
			"answer",
		]);
		expect(await core.send("compact", { text: "summary" })).toBe("ok");
		expect(JSON.parse(await core.send("context"))).toEqual(["summary"]);
		await core.send("restore", { text: "kept" });
		expect(JSON.parse(await core.send("context"))).toEqual([
			"summary",
			"kept",
		]);
		for (let i = 0; i < 3; i++)
			expect(await core.send("acquire")).toBe("allow");
		expect(await core.send("acquire")).toBe("deny");
		expect(await core.send("release")).toBe("ok");
		expect(await core.send("acquire")).toBe("allow");
	} finally {
		core.close();
	}
});
test("crashed core restarts with context replayed, two restarts max", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rupture-core-"));
	const shim = writeShim(dir);
	const prior = process.env.RUPTURE_CORE;
	process.env.RUPTURE_CORE = shim;
	const core = new Core("test", "main");
	try {
		await core.send("user", { text: "alpha" });
		await core.send("assistant", { text: "beta" });
		for (let round = 0; round < 2; round++) {
			await expect(core.send("boom")).rejects.toThrow("Blood core crashed");
			expect(JSON.parse(await core.send("context"))).toEqual([
				"alpha",
				"beta",
			]);
		}
		await expect(core.send("boom")).rejects.toThrow("Blood core crashed");
		await expect(core.send("context")).rejects.toThrow("Blood core crashed");
	} finally {
		if (prior === undefined) delete process.env.RUPTURE_CORE;
		else process.env.RUPTURE_CORE = prior;
		core.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("optional log records spawn, crash, restart and replay", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rupture-core-"));
	const shim = writeShim(dir);
	const prior = process.env.RUPTURE_CORE;
	process.env.RUPTURE_CORE = shim;
	const log = new Log(dir, "core", true);
	const core = new Core("test", "main", "main", log.child("core:main"));
	try {
		await core.send("user", { text: "alpha" });
		await expect(core.send("boom")).rejects.toThrow("Blood core crashed");
		expect(JSON.parse(await core.send("context"))).toEqual(["alpha"]);
		const text = readFileSync(join(dir, "core.log"), "utf8");
		expect(text).toContain("[core:main]");
		expect(text).toContain("core spawn");
		expect(text).toContain("core crashed");
		expect(text).toContain("core restart");
		expect(text).toContain("core replayed");
	} finally {
		if (prior === undefined) delete process.env.RUPTURE_CORE;
		else process.env.RUPTURE_CORE = prior;
		core.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("worker cannot start child or external tools, only edit in slot", async () => {
	const core = new Core("test", "worker");
	try {
		for (const name of ["task", "mcp", "merge"])
			expect(await core.send("permit", { name })).toBe("deny");
		for (const name of ["bash", "write", "edit"])
			expect(await core.send("permit", { name })).toBe("allow");
	} finally {
		core.close();
	}
});
test("Blood rejects invalid turn order and enforces budget and cancellation", async () => {
	const core = new Core("test", "main");
	try {
		await expect(core.send("result", { text: "unrequested" })).rejects.toThrow(
			"Unexpected",
		);
		await core.send("user", { text: "hello" });
		await expect(core.send("user", { text: "overlap" })).rejects.toThrow(
			"Already",
		);
		expect(await core.send("assistant", { count: 2 })).toBe("tool");
		expect(await core.send("budget", { count: 81, limit: 100 })).toBe("ok");
		expect(await core.send("result")).toBe("tool");
		expect(await core.send("result")).toBe("model");
		expect(await core.send("budget", { count: 80, limit: 100 })).toBe(
			"compact",
		);
		expect(await core.send("compact", { text: "mid-summary" })).toBe("ok");
		await core.send("restore", { text: "kept-turn" });
		expect(JSON.parse(await core.send("context"))).toEqual([
			"mid-summary",
			"kept-turn",
		]);
		await core.send("cancel");
		expect(await core.send("user", { text: "hello" })).toBe("model");
	} finally {
		core.close();
	}
});
