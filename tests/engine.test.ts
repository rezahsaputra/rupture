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
