import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hooks } from "../src/hooks";

const win = process.platform === "win32";
const roots: string[] = [];
async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "rupture-hooks-test-"));
	roots.push(dir);
	const root = join(dir, "repo");
	const home = join(dir, "home");
	await mkdir(root, { recursive: true });
	await mkdir(home, { recursive: true });
	return {
		root,
		home,
		globalFile: join(home, "settings.json"),
		projectFile: join(root, ".rupture", "settings.json"),
	};
}

async function seed(file: string, data: unknown) {
	await mkdir(dirname(file), { recursive: true });
	await writeFile(
		file,
		typeof data === "string" ? data : JSON.stringify(data, null, "\t"),
	);
}

afterEach(async () => {
	// A just-killed hook may hold its cwd for a beat on Windows: retry.
	await Promise.all(
		roots.splice(0).map(async (r) => {
			for (let attempt = 0; ; attempt++)
				try {
					return await rm(r, { recursive: true, force: true });
				} catch (error) {
					if (attempt >= 10) throw error;
					await new Promise((ok) => setTimeout(ok, 300));
				}
		}),
	);
});

describe("config loading", () => {
	test("missing settings: has() false, run() empty", async () => {
		const { root, home } = await fixture();
		const hooks = new Hooks(root, home);
		expect(hooks.has("preTool")).toBe(false);
		expect(hooks.has("postTool")).toBe(false);
		expect(hooks.has("turnEnd")).toBe(false);
		expect(await hooks.run("preTool", { action: "bash:ls" })).toEqual([]);
	});

	test("malformed JSON and bad shapes are ignored, constructor never throws", async () => {
		const { root, home, globalFile, projectFile } = await fixture();
		await seed(projectFile, "{nope");
		await seed(globalFile, {
			hooks: {
				preTool: "not an array",
				postTool: [{ command: 42 }, "string", { match: 7, command: "echo" }],
				turnEnd: { command: "echo" },
			},
		});
		const hooks = new Hooks(root, home);
		expect(hooks.has("preTool")).toBe(false);
		expect(hooks.has("postTool")).toBe(false);
		expect(hooks.has("turnEnd")).toBe(false);
		expect(await hooks.run("turnEnd", {})).toEqual([]);
	});
});

describe("run", () => {
	test("match glob filters by action; hooks without match always run", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, {
			hooks: {
				preTool: [
					{ match: "bash:git *", command: "echo matched" },
					{ match: "bash:npm *", command: "echo wrong" },
					{ command: "echo always" },
				],
			},
		});
		const hooks = new Hooks(root, home);
		expect(hooks.has("preTool")).toBe(true);
		const results = await hooks.run("preTool", { action: "bash:git status" });
		expect(results).toHaveLength(2);
		expect(results[0]?.output).toContain("matched");
		expect(results[0]?.ok).toBe(true);
		expect(results[1]?.output).toContain("always");
		const bare = await hooks.run("preTool", {});
		expect(bare).toHaveLength(1);
		expect(bare[0]?.output).toContain("always");
	});

	test("payload JSON arrives on stdin", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, {
			hooks: {
				postTool: [
					{
						command: `bun -e "let s='';process.stdin.on('data',(d)=>{s+=d}).on('end',()=>console.log(s))"`,
					},
				],
			},
		});
		const hooks = new Hooks(root, home);
		const [result] = await hooks.run("postTool", {
			action: "bash:git push",
			detail: "ping",
		});
		expect(result?.ok).toBe(true);
		expect(result?.output).toContain('"action":"bash:git push"');
		expect(result?.output).toContain('"detail":"ping"');
	});

	test("exposes RUPTURE_HOOK_EVENT and RUPTURE_HOOK_ACTION", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, {
			hooks: {
				turnEnd: [
					{
						command: win
							? "echo %RUPTURE_HOOK_EVENT%/%RUPTURE_HOOK_ACTION%"
							: 'echo "$RUPTURE_HOOK_EVENT/$RUPTURE_HOOK_ACTION"',
					},
				],
			},
		});
		const hooks = new Hooks(root, home);
		const [result] = await hooks.run("turnEnd", { action: "tool:x" });
		expect(result?.output).toContain("turnEnd/tool:x");
	});

	test("exit 2 blocks on preTool but not postTool", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, {
			hooks: {
				preTool: [{ command: "exit 2" }],
				postTool: [{ command: "exit 2" }],
			},
		});
		const hooks = new Hooks(root, home);
		const [pre] = await hooks.run("preTool", { action: "bash:ls" });
		expect(pre?.ok).toBe(false);
		expect(pre?.block).toBe(true);
		const [post] = await hooks.run("postTool", { action: "bash:ls" });
		expect(post?.ok).toBe(false);
		expect(post?.block).toBe(false);
	});

	test("a hung hook is killed at the timeout", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, {
			hooks: {
				preTool: [{ command: win ? "ping -n 30 127.0.0.1 >nul" : "sleep 30" }],
			},
		});
		const hooks = new Hooks(root, home);
		const started = Date.now();
		const [result] = await hooks.run("preTool", { action: "bash:ls" });
		expect(Date.now() - started).toBeLessThan(15_000);
		expect(result?.ok).toBe(false);
		expect(result?.block).toBe(false);
		expect(result?.output).toContain("timed out");
	}, 20_000);

	test("global hooks run before project hooks", async () => {
		const { root, home, globalFile, projectFile } = await fixture();
		await seed(globalFile, {
			hooks: { turnEnd: [{ command: "echo from-global" }] },
		});
		await seed(projectFile, {
			hooks: { turnEnd: [{ command: "echo from-project" }] },
		});
		const hooks = new Hooks(root, home);
		const results = await hooks.run("turnEnd", {});
		expect(results).toHaveLength(2);
		expect(results[0]?.output).toContain("from-global");
		expect(results[1]?.output).toContain("from-project");
	});

	test("captures stdout and stderr combined; spawn failure yields ok false", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, {
			hooks: {
				turnEnd: [{ command: "echo to-out && echo to-err 1>&2" }],
				postTool: [{ command: "definitely-not-a-real-command-xyz" }],
			},
		});
		const hooks = new Hooks(root, home);
		const [both] = await hooks.run("turnEnd", {});
		expect(both?.ok).toBe(true);
		expect(both?.output).toContain("to-out");
		expect(both?.output).toContain("to-err");
		const [bad] = await hooks.run("postTool", { action: "bash:ls" });
		expect(bad?.ok).toBe(false);
		expect(bad?.block).toBe(false);
	});
});
