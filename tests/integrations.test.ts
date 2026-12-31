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
