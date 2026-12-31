import { expect, test } from "bun:test";
import { Engine } from "../src/engine";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	writeFileSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Provider, type Msg } from "../src/provider";
import type { Config } from "../src/integrations";
import {
	McpServer,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { z } from "zod";
type Ask = (
	q: string,
	confirm: boolean,
	extra?: readonly string[],
) => Promise<string>;
function setup(
	provider = new Provider(),
	approve: string | Ask = "no",
	git = false,
	opts: { config?: Config; prepare?: (root: string, home: string) => void } = {},
) {
	const root = mkdtempSync(join(tmpdir(), "rupture-"));
	const home = mkdtempSync(join(tmpdir(), "rupture-home-"));
	writeFileSync(join(root, "README.md"), "hello world\n");
	if (git)
		for (const args of [
			["init", "-q"],
			["config", "user.email", "test@rupture.invalid"],
			["config", "user.name", "test"],
		])
			Bun.spawnSync(["git", ...args], { cwd: root });
	const out: string[] = [];
	const log = (s: string) => {
		out.push(s);
	};
	const asks: { q: string; extra?: readonly string[] }[] = [];
	const ui = {
		log,
		delta: log,
		agents: () => {},
		diff: () => {},
		status: () => {},
		ask: async (q: string, confirm: boolean, extra?: readonly string[]) => {
			asks.push({ q, extra });
			return typeof approve === "function" ? approve(q, confirm, extra) : approve;
		},
		close: () => {},
	};
	opts.prepare?.(root, home);
	const engine = new Engine(
		root,
		home,
		opts.config ?? {},
		ui,
		"mock/local",
		provider,
	);
	return {
		root,
		home,
		engine,
		out,
		asks,
		async close() {
			await engine.close();
			rmSync(root, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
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
test("plan mode denies writes without asking and brands the system prompt", async () => {
	const p = new Provider();
	let n = 0;
	let sys = "";
	p.stream = async (_m, system) => {
		sys = system;
		return {
			message:
				n++ === 0
					? {
							role: "assistant",
							text: "",
							calls: [
								{ id: "c1", name: "write", args: { path: "f.txt", content: "x" } },
							],
						}
					: { role: "assistant", text: "done" },
			cost: 0,
			tokens: 1,
		};
	};
	const t = setup(p, "yes");
	try {
		await t.engine.open();
		await t.engine.submit("/mode plan");
		expect(t.out.join("\n")).toContain("Mode · plan");
		expect(await t.engine.submit("write it")).toBe("done");
		expect(t.asks).toHaveLength(0);
		expect(existsSync(join(t.root, "f.txt"))).toBe(false);
		expect(sys).toContain("Mode: plan");
		expect(t.out.join("\n")).toContain("Denied by permissions (mode plan)");
	} finally {
		await t.close();
	}
});
test("always persists a project allow rule and skips the next ask", async () => {
	const p = new Provider();
	let n = 0;
	p.stream = async () => {
		const round = n++;
		return {
			message:
				round < 2
					? {
							role: "assistant",
							text: "",
							calls: [
								{
									id: "c" + round,
									name: "write",
									args: { path: "w.txt", content: "c" + round },
								},
							],
						}
					: { role: "assistant", text: "done" },
			cost: 0,
			tokens: 1,
		};
	};
	const t = setup(p, "always");
	try {
		await t.engine.open();
		expect(await t.engine.submit("write twice")).toBe("done");
		expect(t.asks).toHaveLength(1);
		expect(t.asks[0].extra).toEqual(["always"]);
		const saved = JSON.parse(
			readFileSync(join(t.root, ".rupture", "settings.json"), "utf8"),
		);
		expect(saved.allow).toContain("write");
		expect(readFileSync(join(t.root, "w.txt"), "utf8")).toBe("c1");
	} finally {
		await t.close();
	}
});
test("/undo restores files from the pre-turn checkpoint", async () => {
	const p = new Provider();
	let n = 0;
	p.stream = async () => ({
		message:
			n++ === 0
				? {
						role: "assistant",
						text: "",
						calls: [
							{
								id: "c1",
								name: "write",
								args: { path: "README.md", content: "changed" },
							},
						],
					}
				: { role: "assistant", text: "done" },
		cost: 0,
		tokens: 1,
	});
	const t = setup(p, "yes", true);
	try {
		await t.engine.open();
		await t.engine.submit("change readme");
		expect(readFileSync(join(t.root, "README.md"), "utf8")).toBe("changed");
		await t.engine.submit("/undo");
		expect(readFileSync(join(t.root, "README.md"), "utf8")).toBe(
			"hello world\n",
		);
		expect(t.out.join("\n")).toContain("Restored 1 file(s)");
		await t.engine.submit("/undo");
		expect(t.out.join("\n")).toContain("Nothing to undo");
	} finally {
		await t.close();
	}
});
test("/rewind lists turns and forks the conversation", async () => {
	const p = new Provider();
	p.stream = async (_m, _s, msgs) => ({
		message: { role: "assistant", text: "re " + msgs.at(-1)!.text },
		cost: 0,
		tokens: 1,
	});
	const t = setup(p);
	try {
		await t.engine.open();
		await t.engine.submit("alpha");
		await t.engine.submit("beta");
		await t.engine.submit("/rewind");
		const listed = t.out.join("\n");
		expect(listed).toContain("1. alpha");
		expect(listed).toContain("2. beta");
		const before = t.engine.id;
		await t.engine.submit("/rewind 1");
		expect(t.engine.id).not.toBe(before);
		expect(t.out.join("\n")).toContain("without git");
		await t.engine.submit("/rewind 9");
		expect(t.out.join("\n")).toContain("1-1");
		expect(await t.engine.submit("gamma")).toBe("re gamma");
	} finally {
		await t.close();
	}
});
test("@file mentions expand into the recorded prompt", async () => {
	const p = new Provider();
	let seen: Msg[] = [];
	p.stream = async (_m, _s, msgs) => {
		seen = msgs;
		return { message: { role: "assistant", text: "ok" }, cost: 0, tokens: 1 };
	};
	const t = setup(p);
	try {
		writeFileSync(join(t.root, "notes.txt"), "alpha beta\n");
		await t.engine.open();
		await t.engine.submit("summarize @notes.txt and @missing.txt");
		const user = seen.find((m) => m.role === "user");
		expect(user?.text).toContain("[@notes.txt]");
		expect(user?.text).toContain("alpha beta");
		expect(user?.text).toContain("@missing.txt");
		expect(user?.text).not.toContain("[@missing.txt]");
		expect(t.out.join("\n")).toContain("Attached @notes.txt");
		const id = t.engine.id;
		await t.engine.submit("/new");
		await t.engine.submit("/resume " + id);
		await t.engine.submit("again");
		expect(seen.map((m) => m.text).join("\n")).toContain("alpha beta");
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
test("native MCP tools: allowed server exposed and callable, denied server hidden, generic mcp kept", async () => {
	const http = Bun.serve({
		port: 0,
		fetch: async (req) => {
			const server = new McpServer({ name: "fix", version: "1.0.0" });
			server.registerTool(
				"echo",
				{ inputSchema: { value: z.string() } },
				async ({ value }) => ({
					content: [{ type: "text", text: "echo:" + value }],
				}),
			);
			const transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
			});
			await server.connect(transport);
			return transport.handleRequest(req);
		},
	});
	const p = new Provider();
	let n = 0;
	let names: string[] = [];
	let seen = "";
	p.stream = async (_m, _s, msgs, tools) => {
		if (n++ === 0) {
			names = tools.map((x) => x.name);
			return {
				message: {
					role: "assistant",
					text: "",
					calls: [
						{ id: "c1", name: "mcp__fix__echo", args: { value: "native-ok" } },
					],
				},
				cost: 0,
				tokens: 1,
			};
		}
		seen = msgs.at(-1)!.text;
		return { message: { role: "assistant", text: "done" }, cost: 0, tokens: 1 };
	};
	const t = setup(p, "no", false, {
		config: {
			mcp: {
				fix: { url: `http://127.0.0.1:${http.port}/mcp` },
				blocked: { url: "http://127.0.0.1:9/mcp" },
			},
		},
		prepare: (root) => {
			mkdirSync(join(root, ".rupture"), { recursive: true });
			writeFileSync(
				join(root, ".rupture", "settings.json"),
				JSON.stringify({ allow: ["mcp:fix"], deny: ["mcp:blocked"] }),
			);
		},
	});
	try {
		await t.engine.open();
		expect(await t.engine.submit("go")).toBe("done");
		expect(names).toContain("mcp__fix__echo");
		expect(names).toContain("mcp");
		expect(names).toContain("web");
		expect(names.some((x) => x.startsWith("mcp__blocked"))).toBe(false);
		expect(seen).toContain("echo:native-ok");
		expect(t.asks).toHaveLength(0);
	} finally {
		http.stop(true);
		await t.close();
	}
});
test("web tool asks, fetches a local fixture, and persists an origin rule on always", async () => {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			new Response(
				"<html><head><title>Fixture</title></head><body>hello web</body></html>",
				{ headers: { "content-type": "text/html" } },
			),
	});
	const url = `http://127.0.0.1:${server.port}/page`;
	const p = new Provider();
	let n = 0;
	let seen = "";
	p.stream = async (_m, _s, msgs) => {
		if (n++ === 0)
			return {
				message: {
					role: "assistant",
					text: "",
					calls: [{ id: "c1", name: "web", args: { url } }],
				},
				cost: 0,
				tokens: 1,
			};
		seen = msgs.at(-1)!.text;
		return { message: { role: "assistant", text: "done" }, cost: 0, tokens: 1 };
	};
	const prior = process.env.RUPTURE_WEB_ALLOW_LOCAL;
	process.env.RUPTURE_WEB_ALLOW_LOCAL = "1";
	const t = setup(p, "always");
	try {
		await t.engine.open();
		expect(await t.engine.submit("fetch it")).toBe("done");
		expect(t.asks).toHaveLength(1);
		expect(t.asks[0].q).toBe("Fetch " + url);
		expect(seen).toContain("Fixture");
		expect(seen).toContain(`${url} (200)`);
		expect(seen).toContain("hello web");
		const saved = JSON.parse(
			readFileSync(join(t.root, ".rupture", "settings.json"), "utf8"),
		);
		expect(saved.allow).toContain(`web:http://127.0.0.1:${server.port}/*`);
	} finally {
		if (prior === undefined) delete process.env.RUPTURE_WEB_ALLOW_LOCAL;
		else process.env.RUPTURE_WEB_ALLOW_LOCAL = prior;
		server.stop(true);
		await t.close();
	}
});
test("/usage reports model, mode, totals, context, queue and jobs", async () => {
	const t = setup();
	try {
		await t.engine.open();
		await t.engine.submit("hello");
		await t.engine.submit("/mode auto-edit");
		const before = t.out.length;
		await t.engine.submit("/usage");
		const text = t.out.slice(before).join("\n");
		expect(text).toContain("Model · mock/local · auto-edit");
		expect(text).toMatch(/Tokens · \d+ · Cost · \$\d+\.\d{4}/);
		expect(text).toMatch(/Context · ~\d+ \/ \d+ tokens/);
		expect(text).toContain("Queued · 0 · Jobs · 0");
	} finally {
		await t.close();
	}
});
test("subagent transcripts persist to disk and /focus prints them", async () => {
	const p = new Provider();
	let rounds = 0;
	p.stream = async (_m, system) => {
		if (system.endsWith("main")) {
			if (!rounds++)
				return {
					message: {
						role: "assistant",
						text: "",
						calls: [
							{
								id: "t1",
								name: "task",
								args: { role: "explorer", prompt: "scan" },
							},
							{ id: "w1", name: "wait", args: {} },
						],
					},
					cost: 0,
					tokens: 1,
				};
			return {
				message: { role: "assistant", text: "done" },
				cost: 0,
				tokens: 1,
			};
		}
		return {
			message: { role: "assistant", text: "found-it" },
			cost: 0,
			tokens: 1,
		};
	};
	const t = setup(p, "yes");
	try {
		await t.engine.open();
		expect(await t.engine.submit("spawn")).toBe("done");
		const file = join(t.home, "transcripts", t.engine.id + "-explorer-1.jsonl");
		expect(existsSync(file)).toBe(true);
		const lines = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(lines.some((e) => e.text === "found-it")).toBe(true);
		let before = t.out.length;
		await t.engine.submit("/focus");
		expect(t.out.slice(before).join("\n")).toContain("explorer-1 · ready");
		before = t.out.length;
		await t.engine.submit("/focus explorer-1");
		const focus = t.out.slice(before).join("\n");
		expect(focus).toContain("explorer-1 · explorer · ready");
		expect(focus).toContain("[user] scan");
		expect(focus).toContain("[assistant] found-it");
	} finally {
		await t.close();
	}
});
test("custom slash commands expand, queue while busy, and /commands lists them", async () => {
	const p = new Provider();
	const seen: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	p.stream = async (_m, _s, msgs) => {
		seen.push(msgs.filter((m) => m.role === "user").at(-1)!.text);
		if (seen.length === 1) await gate;
		return { message: { role: "assistant", text: "ok" }, cost: 0, tokens: 1 };
	};
	const t = setup(p, "no", false, {
		prepare: (root) => {
			mkdirSync(join(root, ".rupture", "commands"), { recursive: true });
			writeFileSync(
				join(root, ".rupture", "commands", "hello.md"),
				"# Greet the args\nSay hello to $1 then $2 ($ARGUMENTS)",
			);
		},
	});
	try {
		await t.engine.open();
		const first = t.engine.submit("slow");
		const queued = t.engine.submit("/hello a b");
		release();
		await first;
		expect(await queued).toBe("ok");
		expect(seen).toContain("Say hello to a then b (a b)");
		expect(t.out.join("\n")).toContain("Running /hello (custom)");
		const before = t.out.length;
		await t.engine.submit("/commands");
		expect(t.out.slice(before).join("\n")).toContain(
			"/hello · Greet the args · project",
		);
		await t.engine.submit("/nosuch");
		expect(t.out.join("\n")).toContain("/spawn <role> <prompt>");
	} finally {
		await t.close();
	}
});
test("preTool hook exit 2 blocks the tool without an approval prompt", async () => {
	const p = new Provider();
	let n = 0;
	let result = "";
	p.stream = async (_m, _s, msgs) => {
		if (n++ === 0)
			return {
				message: {
					role: "assistant",
					text: "",
					calls: [
						{
							id: "c1",
							name: "write",
							args: { path: "guard.txt", content: "x" },
						},
					],
				},
				cost: 0,
				tokens: 1,
			};
		result = msgs.at(-1)!.text;
		return { message: { role: "assistant", text: "done" }, cost: 0, tokens: 1 };
	};
	const t = setup(p, "yes", false, {
		prepare: (root) => {
			mkdirSync(join(root, ".rupture"), { recursive: true });
			writeFileSync(
				join(root, ".rupture", "settings.json"),
				JSON.stringify({
					hooks: {
						preTool: [{ match: "write", command: "echo vetoed && exit 2" }],
					},
				}),
			);
		},
	});
	try {
		await t.engine.open();
		expect(await t.engine.submit("write it")).toBe("done");
		expect(result).toContain("Blocked by preTool hook");
		expect(result).toContain("vetoed");
		expect(t.asks).toHaveLength(0);
		expect(existsSync(join(t.root, "guard.txt"))).toBe(false);
	} finally {
		await t.close();
	}
});
test("turnEnd hook runs after the answer", async () => {
	const p = new Provider();
	p.stream = async () => ({
		message: { role: "assistant", text: "final words" },
		cost: 0,
		tokens: 1,
	});
	const t = setup(p, "no", false, {
		prepare: (root) => {
			mkdirSync(join(root, ".rupture"), { recursive: true });
			writeFileSync(
				join(root, ".rupture", "settings.json"),
				JSON.stringify({
					hooks: { turnEnd: [{ command: "echo done > turn-end.txt" }] },
				}),
			);
		},
	});
	try {
		await t.engine.open();
		expect(await t.engine.submit("talk")).toBe("final words");
		expect(existsSync(join(t.root, "turn-end.txt"))).toBe(true);
	} finally {
		await t.close();
	}
});
test("/init submits the repository-analysis prompt", async () => {
	const p = new Provider();
	let seen = "";
	p.stream = async (_m, _s, msgs) => {
		seen = msgs.filter((m) => m.role === "user").at(-1)!.text;
		return { message: { role: "assistant", text: "ok" }, cost: 0, tokens: 1 };
	};
	const t = setup(p);
	try {
		await t.engine.open();
		expect(await t.engine.submit("/init")).toBe("ok");
		expect(seen).toContain("AGENTS.md");
		expect(t.out.join("\n")).toContain("Running /init");
	} finally {
		await t.close();
	}
});
test("user-spawned explorer defers its report past a running turn", async () => {
	const p = new Provider();
	const t = setup(p, "yes");
	try {
		let go!: () => void;
		const gate = new Promise<void>((r) => {
			go = r;
		});
		p.stream = async (_m, system) => {
			if (!system.endsWith("main")) {
				await gate;
				return {
					message: { role: "assistant", text: "scanned-all" },
					cost: 0,
					tokens: 1,
				};
			}
			go();
			// Give the job time to finish while this turn is still running.
			await new Promise((r) => setTimeout(r, 300));
			return {
				message: { role: "assistant", text: "turn-complete" },
				cost: 0,
				tokens: 1,
			};
		};
		await t.engine.open();
		await t.engine.submit("/spawn explorer scan the repo");
		expect(t.out.join("\n")).toContain("explorer-1 started.");
		await t.engine.submit("look busy");
		for (let i = 0; i < 200 && !t.out.join("\n").includes("scanned-all"); i++)
			await new Promise((r) => setTimeout(r, 10));
		const text = t.out.join("\n");
		expect(text).toContain("explorer-1 ready: scanned-all");
		expect(text.indexOf("scanned-all")).toBeGreaterThan(
			text.indexOf("turn-complete"),
		);
	} finally {
		await t.close();
	}
});
test("/stop cancels a running user job", async () => {
	const p = new Provider();
	const t = setup(p, "yes");
	try {
		let streaming = false;
		p.stream = async (_m, system, _h, _tools, signal) => {
			if (!system.endsWith("main")) {
				streaming = true;
				return new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(Error("halted")), {
						once: true,
					});
				});
			}
			return { message: { role: "assistant", text: "ok" }, cost: 0, tokens: 1 };
		};
		await t.engine.open();
		await t.engine.submit("/spawn explorer dig forever");
		expect(t.out.join("\n")).toContain("explorer-1 started.");
		for (let i = 0; i < 200 && !streaming; i++)
			await new Promise((r) => setTimeout(r, 10));
		expect(streaming).toBe(true);
		await t.engine.submit("/stop explorer-1");
		expect(t.out.join("\n")).toContain("Stopped · explorer-1");
		for (
			let i = 0;
			i < 200 && !t.out.join("\n").includes("explorer-1 failed");
			i++
		)
			await new Promise((r) => setTimeout(r, 10));
		expect(t.out.join("\n")).toContain("explorer-1 failed: halted");
		await t.engine.submit("/stop");
		expect(t.out.join("\n")).toContain("No running jobs");
	} finally {
		await t.close();
	}
});
test("/parallel spawns a job per body line and hints when empty", async () => {
	const p = new Provider();
	p.stream = async (_m, system) => ({
		message: {
			role: "assistant",
			text: system.endsWith("main") ? "m" : "sub-report",
		},
		cost: 0,
		tokens: 1,
	});
	const t = setup(p, "yes");
	try {
		await t.engine.open();
		await t.engine.submit("/parallel");
		expect(t.out.join("\n")).toContain("one <worker|explorer|reviewer>");
		await t.engine.submit(
			"/parallel\nexplorer map the repo\nreviewer audit changes",
		);
		expect(t.out.join("\n")).toContain("explorer-1 started.");
		expect(t.out.join("\n")).toContain("reviewer-2 started.");
		for (
			let i = 0;
			i < 200 &&
			!(
				t.out.join("\n").includes("explorer-1 ready") &&
				t.out.join("\n").includes("reviewer-2 ready")
			);
			i++
		)
			await new Promise((r) => setTimeout(r, 10));
		expect(t.out.join("\n")).toContain("explorer-1 ready: sub-report");
		expect(t.out.join("\n")).toContain("reviewer-2 ready: sub-report");
	} finally {
		await t.close();
	}
});
test("RUPTURE_DEBUG=1 writes a session debug log with tool-call lines", async () => {
	const prior = process.env.RUPTURE_DEBUG;
	process.env.RUPTURE_DEBUG = "1";
	const t = setup();
	try {
		await t.engine.open();
		await t.engine.submit("demo");
		const file = join(t.home, "logs", t.engine.id + ".log");
		expect(existsSync(file)).toBe(true);
		const text = readFileSync(file, "utf8");
		expect(text).toContain("turn start");
		expect(text).toContain('"name":"read"');
		expect(text).toContain("turn end");
	} finally {
		if (prior === undefined) delete process.env.RUPTURE_DEBUG;
		else process.env.RUPTURE_DEBUG = prior;
		await t.close();
	}
});
