import { expect, test } from "bun:test";
import { Engine } from "../src/engine";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Provider, type Msg } from "../src/provider";
function setup(provider = new Provider(), approve = "no") {
	const root = mkdtempSync(join(tmpdir(), "rupture-"));
	writeFileSync(join(root, "README.md"), "hello world\n");
	const out: string[] = [];
	const log = (s: string) => {
		out.push(s);
	};
	const ui = {
		log,
		delta: log,
		agents: () => {},
		diff: () => {},
		status: () => {},
		ask: async () => approve,
		close: () => {},
	};
	const engine = new Engine(
		root,
		join(root, ".rupture"),
		{},
		ui,
		"mock/local",
		provider,
	);
	return {
		root,
		engine,
		out,
		async close() {
			await engine.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}
test("offline agent reads real content and restores session", async () => {
	const t = setup();
	try {
		await t.engine.open();
		const id = t.engine.id;
		await t.engine.submit("demo");
		expect(t.out.join("")).toContain("hello world");
		await t.engine.submit("/branch");
		expect(t.engine.id).not.toBe(id);
		await t.engine.submit("/new");
		await t.engine.submit("/resume " + id);
		expect(t.engine.id).toBe(id);
		await t.engine.submit("/compact");
		await t.engine.submit("/export");
		for (const cmd of [
			"/help",
			"/mcp",
			"/lsp",
			"/sessions",
			"/model",
			"/agents",
			"/settings",
			"/diff",
		])
			await t.engine.submit(cmd);
	} finally {
		await t.close();
	}
});
for (const consent of ["yes", "no"])
	test("anchor edit with " + consent, async () => {
		const p = new Provider();
		let n = 0;
		p.stream = async (_m, _s, msgs) => {
			const text = msgs.at(-1)!.text;
			const call = (name: string, args: Record<string, any>) => ({
				role: "assistant" as const,
				text: "",
				calls: [{ name, id: "c" + n, args }],
			});
			let message: Msg = { role: "assistant", text: "finished" };
			if (n++ === 0) message = call("read", { path: "README.md" });
			else if (n === 2) {
				const [snapshot, line] = text.split("\n");
				const hash = line.split("|")[0].split("#")[1];
				message = call("edit", {
					path: "README.md",
					start: 1,
					end: 1,
					snapshot,
					hash,
					endHash: hash,
					content: "updated",
				});
			}
			return { message, cost: 0, tokens: 1 };
		};
		const t = setup(p, consent);
		try {
			await t.engine.open();
			await t.engine.submit("edit");
			expect(readFileSync(join(t.root, "README.md"), "utf8")).toBe(
				consent === "yes" ? "updated\n" : "hello world\n",
			);
		} finally {
			await t.close();
		}
	});
test("read-only agents complete in parallel, handle forbidden tools and report once", async () => {
	const p = new Provider();
	let parentRounds = 0;
	const completed = new Set<string>();
	p.stream = async (_model, system, messages, tools) => {
		const send = (text: string, calls: NonNullable<Msg["calls"]> = []) => ({
			message: { role: "assistant" as const, text, calls },
			tokens: 100,
			cost: 0,
		});
		const call = (name: string, args: Record<string, unknown>) => ({
			id: crypto.randomUUID(),
			name,
			args,
		});
		if (system.endsWith("main")) {
			if (!parentRounds++)
				return send("", [
					call("task", { role: "reviewer", prompt: "review" }),
					call("task", { role: "explorer", prompt: "find" }),
					call("wait", {}),
					call("todo", { items: ["Done"] }),
					call("ask", { question: "Finish?" }),
				]);
			expect(messages.find((m) => m.name === "wait")?.text).toContain(
				"declined prohibited edit",
			);
			expect(messages.at(-1)?.text).toBe("yes");
			return send("collected");
		}
		expect(tools.some((t) => t.name === "edit")).toBe(false);
		if (messages.length === 1)
			return send("", [call("write", { path: "README.md", content: "bad" })]);
		expect(messages.at(-1)?.text).toContain("denied");
		completed.add(messages[0].text);
		return send("declined prohibited edit");
	};
	const t = setup(p, "yes");
	try {
		await t.engine.open();
		expect(await t.engine.submit("parallel")).toBe("collected");
		expect(completed.size).toBe(2);
		expect(readFileSync(join(t.root, "README.md"), "utf8")).toBe(
			"hello world\n",
		);
	} finally {
		await t.close();
	}
});
test("queued prompts run in order after the active turn", async () => {
	const p = new Provider();
	const order: string[] = [];
	p.stream = async (_m, _s, msgs) => {
		const text = msgs.at(-1)!.text;
		order.push(text);
		await new Promise((r) => setTimeout(r, 10));
		return { message: { role: "assistant", text: "done " + text }, cost: 0, tokens: 1 };
	};
	const t = setup(p);
	try {
		await t.engine.open();
		const first = t.engine.submit("one");
		const second = t.engine.submit("two");
		expect(await first).toBe("done one");
		expect(await second).toBe("done two");
		expect(order).toEqual(["one", "two"]);
	} finally {
		await t.close();
	}
});
test("cancel clears queued prompts with the running turn", async () => {
	const p = new Provider();
	const t = setup(p);
	try {
		await t.engine.open();
		let started!: () => void;
		const ready = new Promise<void>((r) => {
			started = r;
		});
		p.stream = async (_m, _s, _h, _t, signal) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(Error("aborted")), {
					once: true,
				});
				started();
			});
		const running = t.engine.submit("first");
		const queued = t.engine.submit("second");
		await ready;
		t.engine.cancel();
		await expect(queued).rejects.toThrow("Canceled");
		await expect(running).rejects.toThrow("aborted");
		expect(t.engine.isBusy).toBe(false);
	} finally {
		await t.close();
	}
});
test("oversized tool results cut at a line with a truncation notice", async () => {
	const p = new Provider();
	let round = 0;
	let seen = "";
	p.stream = async (_m, _s, msgs) => {
		const message: Msg =
			round++ === 0
				? {
						role: "assistant",
						text: "",
						calls: [{ id: "c1", name: "read", args: { path: "big.txt" } }],
					}
				: { role: "assistant", text: "done" };
		if (round === 2) seen = msgs.at(-1)!.text;
		return { message, cost: 0, tokens: 1 };
	};
	const t = setup(p);
	try {
		writeFileSync(join(t.root, "big.txt"), ("x".repeat(299) + "\n").repeat(400));
		await t.engine.open();
		await t.engine.submit("inspect");
		expect(seen).toMatch(
			/\[truncated: \d+ of \d+ chars shown — use read with offset\/limit to see more\]$/,
		);
		expect(seen.length).toBeLessThanOrEqual(64200);
		const body = seen.slice(0, seen.lastIndexOf("\n[truncated:"));
		expect(body.endsWith("x")).toBe(true);
	} finally {
		await t.close();
	}
});
test("compaction keeps the last two user turns verbatim", async () => {
	const p = new Provider();
	let summarized: Msg[] = [];
	let after: Msg[] = [];
	p.stream = async (_m, system, msgs) => {
		if (system.startsWith("Summarize")) {
			summarized = msgs;
			return { message: { role: "assistant", text: "SUMMARY" }, cost: 0, tokens: 1 };
		}
		after = msgs;
		return {
			message: { role: "assistant", text: "re " + msgs.at(-1)!.text },
			cost: 0,
			tokens: 1,
		};
	};
	const t = setup(p);
	try {
		await t.engine.open();
		for (const turn of ["alpha", "beta", "gamma"]) await t.engine.submit(turn);
		await t.engine.submit("/compact");
		await t.engine.submit("delta");
		const texts = after.map((m) => m.text);
		expect(texts[0]).toContain("Prior session summary:\nSUMMARY");
		expect(texts).toContain("beta");
		expect(texts).toContain("gamma");
		expect(texts).not.toContain("alpha");
		expect(summarized.map((m) => m.text)).toContain("alpha");
		expect(summarized.map((m) => m.text)).not.toContain("beta");
		const id = t.engine.id;
		await t.engine.submit("/new");
		await t.engine.submit("/resume " + id);
		await t.engine.submit("epsilon");
		expect(after.map((m) => m.text)).toContain("gamma");
		expect(after.map((m) => m.text)).not.toContain("alpha");
	} finally {
		await t.close();
	}
});
test("system prompt carries date, platform, workspace and git state", async () => {
	const p = new Provider();
	let sys = "";
	p.stream = async (_m, system) => {
		sys = system;
		return { message: { role: "assistant", text: "hi" }, cost: 0, tokens: 1 };
	};
	const t = setup(p);
	try {
		await t.engine.open();
		await t.engine.submit("env");
		expect(sys).toContain("Date: " + new Date().toISOString().slice(0, 10));
		expect(sys).toContain("Platform: " + process.platform);
		expect(sys).toContain("Workspace: " + t.root);
		expect(sys).toContain("Git: ");
	} finally {
		await t.close();
	}
});
test("cancellation releases the turn and accepts another prompt", async () => {
	const p = new Provider();
	const t = setup(p);
	try {
		await t.engine.open();
		const stream = p.stream.bind(p);
		let started!: () => void;
		const ready = new Promise<void>((r) => {
			started = r;
		});
		p.stream = async (_m, _s, _h, _t, signal) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(Error("aborted")), {
					once: true,
				});
				started();
			});
		const turn = t.engine.submit("stop");
		await ready;
		t.engine.cancel();
		await expect(turn).rejects.toThrow("aborted");
		p.stream = stream;
		expect(await t.engine.submit("continue")).toBe("continue");
	} finally {
		await t.close();
	}
});
