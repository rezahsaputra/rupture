import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Integrations } from "../src/integrations";
import {
	McpServer,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { z } from "zod";

describe("Integrations", () => {
	test("requires approval before activating an MCP server and exposes its tools", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-mcp-"));
		const fixture = join(import.meta.dir, "fixtures", "mcp-server.ts");
		let approvals = 0;
		const actions: (string | undefined)[] = [];
		const integrations = new Integrations(
			root,
			{
				mcp: {
					fixture: {
						command: "bun",
						args: [fixture],
						env: { INTEGRATION_FIXTURE: "scoped" },
					},
				},
			},
			async (_q, action) => {
				approvals++;
				actions.push(action);
				return true;
			},
		);
		try {
			const tools = await integrations.mcp(
				{ server: "fixture" },
				new AbortController().signal,
			);
			expect(approvals).toBe(1);
			expect(actions).toEqual(["mcp:fixture"]);
			expect(tools).toContain("echo");
			expect(
				await integrations.mcp(
					{ server: "fixture", tool: "echo", input: { value: "ok" } },
					new AbortController().signal,
				),
			).toContain("ok");
			expect(
				await integrations.mcp(
					{ server: "fixture", tool: "environment" },
					new AbortController().signal,
				),
			).toContain("scoped");
		} finally {
			await integrations.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	test("connects to an approved Streamable HTTP MCP server", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-http-"));
		const http = Bun.serve({
			port: 0,
			fetch: async (req) => {
				const server = new McpServer({
					name: "http-fixture",
					version: "1.0.0",
				});
				server.registerTool(
					"echo",
					{ inputSchema: { value: z.string() } },
					async ({ value }) => ({ content: [{ type: "text", text: value }] }),
				);
				const transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
				});
				await server.connect(transport);
				return transport.handleRequest(req);
			},
		});
		const integrations = new Integrations(
			root,
			{ mcp: { remote: { url: `http://127.0.0.1:${http.port}/mcp` } } },
			async () => true,
		);
		try {
			expect(
				await integrations.mcp(
					{ server: "remote" },
					new AbortController().signal,
				),
			).toContain("echo");
			expect(
				await integrations.mcp(
					{ server: "remote", tool: "echo", input: { value: "http-ok" } },
					new AbortController().signal,
				),
			).toContain("http-ok");
		} finally {
			await integrations.close();
			http.stop();
			await rm(root, { recursive: true, force: true });
		}
	});

	test("synchronizes a workspace TypeScript file and supports hover, definition, and symbols", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-lsp-"));
		await mkdir(join(root, "src"));
		await writeFile(
			join(root, "src", "a.ts"),
			'export function greet(name: string) { return `Hi ${name}` }\ngreet("Ada");\n',
		);
		await writeFile(
			join(root, "src", "b.ts"),
			'import { greet } from "./a";\ngreet("Ada");\n',
		);
		const tsls = join(
			import.meta.dir,
			"..",
			"node_modules",
			"typescript-language-server",
			"lib",
			"cli.mjs",
		);
		const integrations = new Integrations(
			root,
			{
				lsp: {
					typescript: {
						command: "node",
						args: [tsls, "--stdio"],
						extensions: [".ts", ".tsx"],
					},
				},
			},
			async () => true,
		);
		try {
			const hover = await integrations.lsp(
				{ action: "hover", path: "src/b.ts", line: 2, column: 2 },
				new AbortController().signal,
			);
			expect(hover).toContain("greet");
			expect(
				await integrations.lsp(
					{ action: "definition", path: "src/a.ts", line: 2, column: 2 },
					new AbortController().signal,
				),
			).toContain("src/a.ts");
			expect(
				await integrations.lsp(
					{ action: "symbols", path: "src/a.ts" },
					new AbortController().signal,
				),
			).toContain("greet");
			await writeFile(
				join(root, "src", "a.ts"),
				'export function renamed(name: string) { return `Hi ${name}` }\nrenamed("Ada");\n',
			);
			await integrations.changed("src/a.ts");
			expect(
				await integrations.lsp(
					{ action: "symbols", path: "src/a.ts" },
					new AbortController().signal,
				),
			).toContain("renamed");
			expect(
				await integrations.lsp(
					{ action: "diagnostics", path: "src/a.ts" },
					new AbortController().signal,
				),
			).toContain("[]");
		} finally {
			await integrations.close();
			await rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("waits for pushed diagnostics after an unsupported pull request", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-diagnostics-"));
		await writeFile(join(root, "a.ts"), "const value = 1;\n");
		const fixture = join(import.meta.dir, "fixtures", "diagnostic-lsp.ts");
		const actions: (string | undefined)[] = [];
		const integrations = new Integrations(
			root,
			{
				lsp: {
					fixture: { command: "bun", args: [fixture], extensions: [".ts"] },
				},
			},
			async (_q, action) => {
				actions.push(action);
				return true;
			},
		);
		const start = Date.now();
		try {
			const result = await integrations.lsp(
				{ action: "diagnostics", path: "a.ts" },
				new AbortController().signal,
			);
			expect(result).toContain("fixture diagnostic");
			expect(actions).toEqual(["lsp:fixture"]);
			expect(Date.now() - start).toBeGreaterThanOrEqual(50);
		} finally {
			await integrations.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	test("post-write hook skips paths it will not serve instead of erroring", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-hook-"));
		await mkdir(join(root, ".config"), { recursive: true });
		await writeFile(join(root, ".config", "app.json"), "{}\n");
		const integrations = new Integrations(root, {}, async () => true);
		try {
			// A successful write to an allowed-but-unserved path must not error.
			await integrations.changed(join(".config", "app.json"));
			await integrations.changed("missing.ts");
			await integrations.changed(join("..", "outside.ts"));
			// Explicit LSP requests keep validating the path.
			await expect(
				integrations.lsp(
					{ action: "hover", path: ".config/app.json" },
					new AbortController().signal,
				),
			).rejects.toThrow("Sensitive workspace path");
		} finally {
			await integrations.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	const serveMcp = (
		register: (server: McpServer) => void,
		onRequest?: (req: Request, body: string) => void,
	) =>
		Bun.serve({
			port: 0,
			fetch: async (req) => {
				const body = await req
					.clone()
					.text()
					.catch(() => "");
				onRequest?.(req, body);
				const server = new McpServer({ name: "inline", version: "1.0.0" });
				register(server);
				const transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
				});
				await server.connect(transport);
				return transport.handleRequest(req);
			},
		});
	const echoTool = (server: McpServer, name = "echo") =>
		server.registerTool(
			name,
			{ inputSchema: { value: z.string() } },
			async ({ value }) => ({ content: [{ type: "text", text: value }] }),
		);

	test("nativeTools exposes allowed servers without approval, reuses connections, and rejects after a drop", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-native-"));
		const calls: string[] = [];
		const http = serveMcp(
			(server) => echoTool(server),
			(_req, body) => {
				for (const method of ["initialize", "tools/list", "tools/call"])
					if (body.includes(`"${method}"`)) calls.push(method);
			},
		);
		let approvals = 0;
		const integrations = new Integrations(
			root,
			{ mcp: { remote: { url: `http://127.0.0.1:${http.port}/mcp` } } },
			async () => {
				approvals++;
				return true;
			},
		);
		try {
			const tools = await integrations.nativeTools(() => true);
			expect(approvals).toBe(0);
			expect(integrations.nativeWarnings()).toEqual([]);
			expect(tools.map((t) => ({ name: t.name, server: t.server }))).toEqual([
				{ name: "mcp__remote__echo", server: "remote" },
			]);
			expect(tools[0].description).toStartWith("[remote]");
			expect(tools[0].parameters).toMatchObject({ type: "object" });
			expect(await tools[0].call({ value: "native-ok" })).toContain(
				"native-ok",
			);
			const again = await integrations.nativeTools(() => true);
			expect(again.map((t) => t.name)).toEqual(["mcp__remote__echo"]);
			expect(calls.filter((m) => m === "initialize")).toHaveLength(1);
			expect(calls.filter((m) => m === "tools/list")).toHaveLength(1);
			// The generic tool reuses the native-activated connection, no prompt.
			expect(
				await integrations.mcp(
					{ server: "remote", tool: "echo", input: { value: "generic-ok" } },
					new AbortController().signal,
				),
			).toContain("generic-ok");
			expect(approvals).toBe(0);
			http.stop(true);
			await expect(tools[0].call({ value: "x" })).rejects.toThrow();
			await expect(tools[0].call({ value: "x" })).rejects.toThrow(
				/connection lost/,
			);
		} finally {
			await integrations.close();
			http.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	});

	test("nativeTools with a denying predicate touches nothing; the generic tool still works", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-native-deny-"));
		let requests = 0;
		const http = serveMcp(
			(server) => echoTool(server),
			() => requests++,
		);
		let approvals = 0;
		const integrations = new Integrations(
			root,
			{ mcp: { remote: { url: `http://127.0.0.1:${http.port}/mcp` } } },
			async () => {
				approvals++;
				return true;
			},
		);
		try {
			expect(await integrations.nativeTools(() => false)).toEqual([]);
			expect(integrations.nativeWarnings()).toEqual([]);
			expect(requests).toBe(0);
			expect(
				await integrations.mcp(
					{ server: "remote", tool: "echo", input: { value: "still-ok" } },
					new AbortController().signal,
				),
			).toContain("still-ok");
			expect(approvals).toBe(1);
			expect(requests).toBeGreaterThan(0);
		} finally {
			await integrations.close();
			http.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	});

	test("nativeTools sanitizes names, dedupes collisions, and truncates descriptions", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-native-names-"));
		const http = serveMcp((server) => {
			echoTool(server, "echo-it");
			echoTool(server, "echo_it");
			server.registerTool(
				"long",
				{ description: "x".repeat(400), inputSchema: { value: z.string() } },
				async ({ value }) => ({ content: [{ type: "text", text: value }] }),
			);
		});
		const integrations = new Integrations(
			root,
			{ mcp: { "weird-srv": { url: `http://127.0.0.1:${http.port}/mcp` } } },
			async () => true,
		);
		try {
			const tools = await integrations.nativeTools(() => true);
			expect(tools.map((t) => t.name).sort()).toEqual([
				"mcp__weird_srv__echo_it",
				"mcp__weird_srv__echo_it_2",
				"mcp__weird_srv__long",
			]);
			const long = tools.filter((t) => t.name.endsWith("long"))[0];
			expect(long.description).toStartWith("[weird-srv] ");
			expect(long.description.length).toBeLessThanOrEqual(300);
			for (const tool of tools)
				expect(await tool.call({ value: tool.name })).toContain(tool.name);
		} finally {
			await integrations.close();
			http.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	});

	test("sends configured headers with env expansion on every HTTP request", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-headers-"));
		const seen: { key: string | null; fixed: string | null }[] = [];
		const http = serveMcp(
			(server) => echoTool(server),
			(req) =>
				seen.push({
					key: req.headers.get("x-api-key"),
					fixed: req.headers.get("x-fixed"),
				}),
		);
		process.env.RUPTURE_TEST_TOKEN = "tok-123";
		const integrations = new Integrations(
			root,
			{
				mcp: {
					remote: {
						url: `http://127.0.0.1:${http.port}/mcp`,
						headers: {
							"X-Api-Key": `Bearer \${RUPTURE_TEST_TOKEN}`,
							"X-Fixed": "plain",
						},
					},
				},
			},
			async () => true,
		);
		try {
			expect(
				await integrations.mcp(
					{ server: "remote", tool: "echo", input: { value: "ok" } },
					new AbortController().signal,
				),
			).toContain("ok");
			expect(seen.length).toBeGreaterThan(0);
			for (const request of seen)
				expect(request).toEqual({ key: "Bearer tok-123", fixed: "plain" });
		} finally {
			delete process.env.RUPTURE_TEST_TOKEN;
			await integrations.close();
			http.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	});

	test("a header referencing a missing environment variable fails before any request", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-headers-missing-"));
		let requests = 0;
		const http = serveMcp(
			(server) => echoTool(server),
			() => requests++,
		);
		const integrations = new Integrations(
			root,
			{
				mcp: {
					remote: {
						url: `http://127.0.0.1:${http.port}/mcp`,
						headers: { "X-Api-Key": `\${RUPTURE_MISSING_VAR_XYZ}` },
					},
				},
			},
			async () => true,
		);
		try {
			await expect(
				integrations.mcp({ server: "remote" }, new AbortController().signal),
			).rejects.toThrow(/remote.*X-Api-Key.*RUPTURE_MISSING_VAR_XYZ/);
			expect(requests).toBe(0);
		} finally {
			await integrations.close();
			http.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	});

	test("a dead server yields a warning while other servers' native tools still list", async () => {
		const root = await mkdtemp(join(tmpdir(), "rupture-native-dead-"));
		const fixture = join(import.meta.dir, "fixtures", "mcp-server.ts");
		let approvals = 0;
		const integrations = new Integrations(
			root,
			{
				mcp: {
					fixture: { command: "bun", args: [fixture] },
					dead: { url: "http://127.0.0.1:1/mcp" },
				},
			},
			async () => {
				approvals++;
				return true;
			},
		);
		try {
			const tools = await integrations.nativeTools(() => true);
			expect(approvals).toBe(0);
			expect(tools.map((t) => t.name)).toContain("mcp__fixture__echo");
			expect(tools.every((t) => t.server === "fixture")).toBe(true);
			const warnings = integrations.nativeWarnings();
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toStartWith("MCP server dead:");
			expect(
				await tools
					.filter((t) => t.name === "mcp__fixture__echo")[0]
					.call({ value: "stdio-ok" }),
			).toContain("stdio-ok");
		} finally {
			await integrations.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	test("starts the real Blood LSP on Linux", async () => {
		if (process.platform !== "linux") return;
		const blood = "/opt/blood/blood";
		const root = await mkdtemp(join(tmpdir(), "rupture-blood-"));
		await writeFile(
			join(root, "test.blood"),
			"fn add(a: i32, b: i32) -> i32 { a + b }\n",
		);
		const integrations = new Integrations(
			root,
			{
				lsp: {
					blood: { command: blood, args: ["lsp"], extensions: [".blood"] },
				},
			},
			async () => true,
		);
		try {
			const result = await integrations.lsp(
				{ action: "hover", path: "test.blood", line: 1, column: 5 },
				new AbortController().signal,
			);
			expect(result).not.toBe("undefined");
			expect(JSON.parse(integrations.status())).toMatchObject({
				lsp: [{ name: "blood", running: true }],
			});
		} finally {
			await integrations.close();
			await rm(root, { recursive: true, force: true });
		}
	}, 30_000);
});
