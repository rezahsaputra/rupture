import { realpath, readFile, stat } from "node:fs/promises";
import { resolve, relative, extname, sep, isAbsolute } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export type Config = {
	mcp?: Record<
		string,
		{
			command?: string;
			args?: string[];
			url?: string;
			headers?: Record<string, string>;
			env?: Record<string, string>;
		}
	>;
	lsp?: Record<
		string,
		{
			command: string;
			args: string[];
			extensions: string[];
			env?: Record<string, string>;
		}
	>;
};

type McpConfig = NonNullable<Config["mcp"]>[string];
type LspConfig = NonNullable<Config["lsp"]>[string];
type Pending = {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
	signal?: AbortSignal;
	abort?: () => void;
};
type LspSession = {
	child: ChildProcess;
	nextId: number;
	pending: Map<number, Pending>;
	buffer: Buffer;
	initialized: boolean;
	docs: Map<string, string>;
	versions: Map<string, number>;
	diagnostics: Map<string, unknown[]>;
	diagnosticRevision: Map<string, number>;
	publishedRevision: Map<string, number>;
	diagnosticWaiters: Map<string, Set<() => void>>;
	spawnError?: Error;
};

const TIMEOUT = 15_000;
const DIAGNOSTIC_TIMEOUT = 3_000;
const SECRET_PARTS = new Set([
	".git",
	".env",
	".ssh",
	".aws",
	".azure",
	".config",
]);
const safeEnv = (
	custom: Record<string, string> = {},
): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const key of [
		"PATH",
		"Path",
		"SystemRoot",
		"WINDIR",
		"TEMP",
		"TMP",
		"HOME",
		"USERPROFILE",
	]) {
		const value = process.env[key];
		if (value !== undefined) out[key] = value;
	}
	for (const [key, value] of Object.entries(custom))
		if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) out[key] = value;
	return out;
};
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));
const json = (value: unknown) => JSON.stringify(value, null, 2);
const connectionError = (e: unknown) =>
	/closed|connection|transport|socket|refused|unable to connect|fetch failed/i.test(
		`${String(e)} ${(e as { code?: unknown })?.code ?? ""}`,
	);
/** Expands ${ENV_NAME} placeholders in header values. Errors name only the
 * server, header, and variable — never a header value. */
const expandHeaders = (
	server: string,
	headers: Record<string, string>,
): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const [key, raw] of Object.entries(headers))
		out[key] = raw.replace(
			/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
			(_match, env: string) => {
				const value = process.env[env];
				if (value === undefined)
					throw new Error(
						`MCP server ${server}: header ${key} references undefined environment variable ${env}`,
					);
				return value;
			},
		);
	return out;
};

/** One MCP tool exposed natively to the model (name-spaced per server). */
export type NativeTool = {
	name: string;
	description: string;
	parameters: unknown;
	server: string;
	call: (args: unknown, signal?: AbortSignal) => Promise<string>;
};

/** Workspace-scoped MCP and language-server integrations. */
export class Integrations {
	private readonly rootPromise: Promise<string>;
	private readonly mcpConfig: NonNullable<Config["mcp"]>;
	private readonly lspConfig: NonNullable<Config["lsp"]>;
	private readonly approve: (
		question: string,
		action?: string,
	) => Promise<boolean>;
	private readonly clients = new Map<string, Client>();
	private readonly approved = new Set<string>();
	private readonly lspSessions = new Map<string, LspSession>();
	private readonly starting = new Map<string, Promise<LspSession>>();
	private readonly errors = new Map<string, string>();
	private readonly native = new Map<
		string,
		{ client: Client; tools: NativeTool[] }
	>();
	private readonly warnings: string[] = [];

	constructor(
		root: string,
		config: Config,
		approve: (question: string, action?: string) => Promise<boolean>,
	) {
		this.rootPromise = realpath(resolve(root));
		this.mcpConfig = config.mcp ?? {};
		this.lspConfig = config.lsp ?? {};
		this.approve = approve;
	}

	async mcp(
		args: { server: string; tool?: string; input?: any },
		signal: AbortSignal,
	): Promise<string> {
		signal.throwIfAborted();
		const cfg = this.mcpConfig[args.server];
		if (!cfg) throw new Error(`Unknown MCP server: ${args.server}`);
		if (!cfg.url && !cfg.command)
			throw new Error(`MCP server ${args.server} needs command or url`);
		await this.ensureApproval(mcpLabel(args.server, cfg), `mcp:${args.server}`);
		let client = this.clients.get(args.server);
		if (!client) client = await this.connectMcp(args.server, cfg, signal);
		try {
			if (!args.tool)
				return json(
					(
						await client.listTools(undefined, { signal, timeout: TIMEOUT })
					).tools.map((t) => ({
						name: t.name,
						description: t.description,
						inputSchema: t.inputSchema,
					})),
				);
			const result = await client.callTool(
				{ name: args.tool, arguments: args.input ?? {} },
				{ signal, timeout: TIMEOUT },
			);
			return json(result);
		} catch (e) {
			if (connectionError(e)) await this.dropMcp(args.server);
			throw e;
		}
	}

	private async connectMcp(
		name: string,
		cfg: McpConfig,
		signal: AbortSignal,
	): Promise<Client> {
		const client = new Client({ name: "rupture", version: "1.0.0" });
		try {
			const transport = cfg.url
				? new StreamableHTTPClientTransport(new URL(cfg.url), {
						requestInit: cfg.headers
							? { headers: expandHeaders(name, cfg.headers) }
							: undefined,
					})
				: new StdioClientTransport({
						command: cfg.command!,
						args: cfg.args ?? [],
						cwd: await this.rootPromise,
						env: safeEnv(cfg.env),
					});
			await client.connect(transport, { signal, timeout: TIMEOUT });
			this.clients.set(name, client);
			this.errors.delete(`mcp:${name}`);
			return client;
		} catch (e) {
			this.errors.set(`mcp:${name}`, String(e));
			await client.close().catch(() => {});
			throw e;
		}
	}

	private async dropMcp(name: string): Promise<void> {
		const c = this.clients.get(name);
		this.clients.delete(name);
		this.native.delete(name);
		if (c) await c.close().catch(() => {});
	}

	/** Exposes each allowed server's tools as model-native tools. The caller's
	 * predicate is the authorization: no approval prompt. Live connections are
	 * reused across calls; after a connection drops its call() closures reject
	 * (re-list to reconnect — call() itself never auto-reconnects). Per-server
	 * failures are skipped and recorded in nativeWarnings(). */
	async nativeTools(
		allowed: (server: string) => boolean,
	): Promise<NativeTool[]> {
		this.warnings.length = 0;
		const out: NativeTool[] = [];
		const used = new Set<string>();
		for (const [name, cached] of this.native)
			if (this.clients.get(name) === cached.client)
				for (const tool of cached.tools) used.add(tool.name);
			else this.native.delete(name);
		for (const [name, cfg] of Object.entries(this.mcpConfig)) {
			if (!allowed(name)) continue;
			const cached = this.native.get(name);
			if (cached) {
				out.push(...cached.tools);
				continue;
			}
			try {
				if (!cfg.url && !cfg.command) throw new Error("needs command or url");
				this.approved.add(mcpLabel(name, cfg));
				const signal = new AbortController().signal;
				const client =
					this.clients.get(name) ?? (await this.connectMcp(name, cfg, signal));
				const listed = await client.listTools(undefined, {
					signal,
					timeout: TIMEOUT,
				});
				const tools = listed.tools.map((t) =>
					this.nativeTool(
						name,
						client,
						t.name,
						t.description,
						t.inputSchema,
						used,
					),
				);
				this.native.set(name, { client, tools });
				out.push(...tools);
			} catch (e) {
				this.warnings.push(
					`MCP server ${name}: ${asError(e).message || String(e)}`,
				);
			}
		}
		return out;
	}

	nativeWarnings(): string[] {
		return [...this.warnings];
	}

	private nativeTool(
		server: string,
		client: Client,
		tool: string,
		description: string | undefined,
		schema: unknown,
		used: Set<string>,
	): NativeTool {
		const base = `mcp__${server}__${tool}`.replace(/[^a-zA-Z0-9_]/g, "_");
		let name = base;
		for (let i = 2; used.has(name); i++) name = `${base}_${i}`;
		used.add(name);
		const label = `[${server}] ${description ?? ""}`.trimEnd();
		return {
			name,
			description: label.length > 300 ? `${label.slice(0, 299)}…` : label,
			parameters: schema ?? { type: "object", additionalProperties: true },
			server,
			call: async (args: unknown, signal?: AbortSignal) => {
				signal?.throwIfAborted();
				if (this.clients.get(server) !== client)
					throw new Error(
						`MCP server ${server} connection lost; list native tools again to reconnect`,
					);
				try {
					const result = await client.callTool(
						{
							name: tool,
							arguments: (args ?? {}) as Record<string, unknown>,
						},
						{ signal, timeout: TIMEOUT },
					);
					return json(result);
				} catch (e) {
					if (connectionError(e)) await this.dropMcp(server);
					throw e;
				}
			},
		};
	}

	private async ensureApproval(label: string, action: string): Promise<void> {
		if (this.approved.has(label)) return;
		if (
			!(await this.approve(
				`Allow this workspace to start or connect to ${label}?`,
				action,
			))
		)
			throw new Error(`Activation declined for ${label}`);
		this.approved.add(label);
	}

	private async safePath(input: string): Promise<string> {
		const root = await this.rootPromise;
		if (!input || isAbsolute(input))
			throw new Error("Path must be workspace relative");
		const candidate = resolve(root, input);
		const rel = relative(root, candidate);
		if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
			throw new Error("Path escapes workspace");
		if (
			rel
				.split(/[\\/]/)
				.some(
					(p) =>
						SECRET_PARTS.has(p.toLowerCase()) || /^\.env(?:\..*)?$/i.test(p),
				)
		)
			throw new Error("Sensitive workspace path is unavailable");
		const real = await realpath(candidate);
		const realRel = relative(root, real);
		if (
			realRel === ".." ||
			realRel.startsWith(`..${sep}`) ||
			isAbsolute(realRel)
		)
			throw new Error("Symlink escapes workspace");
		if (
			realRel
				.split(/[\\/]/)
				.some(
					(p) =>
						SECRET_PARTS.has(p.toLowerCase()) ||
						/^\.env(?:\..*)?$|\.(?:pem|key|p12|pfx)$/i.test(p),
				)
		)
			throw new Error("Sensitive workspace path is unavailable");
		const info = await stat(real);
		if (!info.isFile() || info.size > 4 * 1024 * 1024)
			throw new Error("Expected a regular file up to 4 MiB");
		return real;
	}

	async lsp(
		args: { action: string; path: string; line?: number; column?: number },
		signal: AbortSignal,
	): Promise<string> {
		signal.throwIfAborted();
		const path = await this.safePath(args.path);
		const ext = extname(path).toLowerCase();
		const entry = Object.entries(this.lspConfig).find(([, cfg]) =>
			cfg.extensions.map((x) => x.toLowerCase()).includes(ext),
		);
		if (!entry)
			throw new Error(
				`No language server configured for ${ext || "this file"}`,
			);
		const [name, cfg] = entry;
		await this.ensureApproval(
			`language server “${name}” (${cfg.command} ${cfg.args.join(" ")})`,
			`lsp:${name}`,
		);
		const session = await this.session(name, cfg, signal);
		const uri = pathToUri(path);
		const text = await readFile(path, "utf8");
		const wasOpen = session.docs.has(uri);
		if (session.docs.get(uri) !== text) {
			session.docs.set(uri, text);
			if (session.initialized) {
				if (wasOpen) {
					const version = (session.versions.get(uri) ?? 1) + 1;
					session.versions.set(uri, version);
					this.bumpDiagnostics(session, uri);
					await this.notify(session, "textDocument/didChange", {
						textDocument: { uri, version },
						contentChanges: [{ text }],
					});
				} else {
					session.versions.set(uri, 1);
					this.bumpDiagnostics(session, uri);
					await this.notify(session, "textDocument/didOpen", {
						textDocument: {
							uri,
							languageId: languageId(ext),
							version: 1,
							text,
						},
					});
				}
			}
		}
		if (!session.initialized) {
			const root = await this.rootPromise;
			await this.request(
				session,
				"initialize",
				{
					processId: process.pid,
					rootUri: pathToUri(root),
					capabilities: {
						textDocument: {
							synchronization: { didSave: true },
							hover: { contentFormat: ["plaintext", "markdown"] },
							definition: {},
							references: {},
							documentSymbol: {},
						},
					},
					workspaceFolders: [{ uri: pathToUri(root), name: "workspace" }],
				},
				signal,
			);
			session.initialized = true;
			await this.notify(session, "initialized", {});
			session.versions.set(uri, 1);
			this.bumpDiagnostics(session, uri);
			await this.notify(session, "textDocument/didOpen", {
				textDocument: { uri, languageId: languageId(ext), version: 1, text },
			});
		}
		const position = {
			line: Math.max(0, (args.line ?? 1) - 1),
			character: Math.max(0, (args.column ?? 1) - 1),
		};
		let method: string;
		let params: unknown;
		switch (args.action) {
			case "hover":
				method = "textDocument/hover";
				params = { textDocument: { uri }, position };
				break;
			case "definition":
				method = "textDocument/definition";
				params = { textDocument: { uri }, position };
				break;
			case "references":
				method = "textDocument/references";
				params = {
					textDocument: { uri },
					position,
					context: { includeDeclaration: true },
				};
				break;
			case "symbols":
			case "documentSymbol":
				method = "textDocument/documentSymbol";
				params = { textDocument: { uri } };
				break;
			case "diagnostics": {
				try {
					const pulled = await this.request(
						session,
						"textDocument/diagnostic",
						{ textDocument: { uri } },
						signal,
						DIAGNOSTIC_TIMEOUT,
					);
					return json(pulled?.items ?? pulled ?? []);
				} catch (error) {
					if (signal.aborted) throw error;
				}
				await this.waitForDiagnostics(session, uri, signal);
				return json(session.diagnostics.get(uri) ?? []);
			}
			default:
				throw new Error(`Unsupported LSP action: ${args.action}`);
		}
		const result = await this.request(session, method, params, signal);
		return json(result);
	}

	/** Post-write diagnostics hook. The write already succeeded, so this never
	 * throws: a path the hook will not serve (or cannot read) is skipped
	 * silently. LSP requests themselves still validate through safePath. */
	async changed(input: string): Promise<void> {
		try {
			const path = await this.safePath(input);
			const uri = pathToUri(path);
			const text = await readFile(path, "utf8");
			for (const session of this.lspSessions.values()) {
				if (!session.docs.has(uri)) continue;
				session.docs.set(uri, text);
				const version = (session.versions.get(uri) ?? 1) + 1;
				session.versions.set(uri, version);
				this.bumpDiagnostics(session, uri);
				await this.notify(session, "textDocument/didChange", {
					textDocument: { uri, version },
					contentChanges: [{ text }],
				});
			}
		} catch {
			/* Diagnostics are advisory; never convert a completed write into an error. */
		}
	}

	private async session(
		name: string,
		cfg: LspConfig,
		signal: AbortSignal,
	): Promise<LspSession> {
		const existing = this.lspSessions.get(name);
		if (existing && !existing.child.killed) return existing;
		let pending = this.starting.get(name);
		if (!pending) {
			pending = this.startLsp(name, cfg);
			this.starting.set(name, pending);
			pending.finally(() => this.starting.delete(name)).catch(() => {});
		}
		signal.throwIfAborted();
		return pending;
	}

	private async startLsp(name: string, cfg: LspConfig): Promise<LspSession> {
		const root = await this.rootPromise;
		const child = spawn(cfg.command, cfg.args, {
			cwd: root,
			env: safeEnv(cfg.env),
			stdio: ["pipe", "pipe", "pipe"],
		});
		const session: LspSession = {
			child,
			nextId: 1,
			pending: new Map(),
			buffer: Buffer.alloc(0),
			initialized: false,
			docs: new Map(),
			versions: new Map(),
			diagnostics: new Map(),
			diagnosticRevision: new Map(),
			publishedRevision: new Map(),
			diagnosticWaiters: new Map(),
		};
		child.stdin!.on("error", (error) => {
			session.spawnError = error;
		});
		child.stdout!.on("data", (chunk: Buffer) => this.readLsp(session, chunk));
		child.stderr!.on("data", (chunk: Buffer) => {
			this.errors.set(`lsp:${name}`, chunk.toString().trim().slice(-2000));
		});
		child.on("error", (error) => {
			session.spawnError = error;
			this.errors.set(`lsp:${name}`, String(error));
			for (const p of session.pending.values()) {
				clearTimeout(p.timer);
				p.reject(error);
			}
			session.pending.clear();
			this.lspSessions.delete(name);
		});
		child.on("exit", (code) => {
			this.errors.set(`lsp:${name}`, `process exited (${code})`);
			for (const p of session.pending.values()) {
				clearTimeout(p.timer);
				p.reject(new Error("Language server exited"));
			}
			session.pending.clear();
			this.lspSessions.delete(name);
		});
		this.lspSessions.set(name, session);
		this.errors.delete(`lsp:${name}`);
		return session;
	}

	private readLsp(session: LspSession, chunk: Buffer): void {
		session.buffer = Buffer.concat([session.buffer, chunk]);
		while (true) {
			const end = session.buffer.indexOf("\r\n\r\n");
			if (end < 0) return;
			const header = session.buffer.subarray(0, end).toString();
			const len = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1]);
			if (!Number.isFinite(len)) {
				session.buffer = session.buffer.subarray(end + 4);
				continue;
			}
			if (len > 16 * 1024 * 1024) {
				session.child.kill();
				return;
			}
			if (session.buffer.length < end + 4 + len) return;
			const body = session.buffer.subarray(end + 4, end + 4 + len).toString();
			session.buffer = session.buffer.subarray(end + 4 + len);
			let message: any;
			try {
				message = JSON.parse(body);
			} catch {
				continue;
			}
			if (!message || typeof message !== "object") continue;
			if (message.method && message.id != null) {
				this.writeLsp(session, {
					jsonrpc: "2.0",
					id: message.id,
					error: { code: -32601, message: "Client capability unavailable" },
				});
				continue;
			}
			if (
				message.method === "textDocument/publishDiagnostics" &&
				message.params?.uri
			) {
				const uri = message.params.uri;
				session.diagnostics.set(uri, message.params.diagnostics ?? []);
				session.publishedRevision.set(
					uri,
					session.diagnosticRevision.get(uri) ?? 0,
				);
				for (const wake of session.diagnosticWaiters.get(uri) ?? []) wake();
			} else if (message.id !== undefined && message.id !== null) {
				const p = session.pending.get(Number(message.id));
				if (!p) continue;
				session.pending.delete(Number(message.id));
				clearTimeout(p.timer);
				p.signal?.removeEventListener("abort", p.abort!);
				if (message.error)
					p.reject(new Error(message.error.message ?? "LSP request failed"));
				else p.resolve(message.result);
			}
		}
	}

	private request(
		session: LspSession,
		method: string,
		params: unknown,
		signal: AbortSignal,
		timeout = TIMEOUT,
	): Promise<any> {
		signal.throwIfAborted();
		if (session.spawnError) return Promise.reject(session.spawnError);
		const id = session.nextId++;
		return new Promise((resolvePromise, rejectPromise) => {
			const pending: Pending = {
				resolve: resolvePromise,
				reject: rejectPromise,
				signal,
				timer: setTimeout(() => {
					session.pending.delete(id);
					rejectPromise(new Error(`LSP ${method} timed out`));
				}, timeout),
			};
			pending.abort = () => {
				this.writeLsp(session, {
					jsonrpc: "2.0",
					method: "$/cancelRequest",
					params: { id },
				});
				clearTimeout(pending.timer);
				session.pending.delete(id);
				rejectPromise(asError(signal.reason ?? "Aborted"));
			};
			session.pending.set(id, pending);
			signal.addEventListener("abort", pending.abort, { once: true });
			this.writeLsp(session, { jsonrpc: "2.0", id, method, params });
		});
	}

	private async notify(
		session: LspSession,
		method: string,
		params: unknown,
	): Promise<void> {
		this.writeLsp(session, { jsonrpc: "2.0", method, params });
	}
	private bumpDiagnostics(session: LspSession, uri: string): void {
		session.diagnosticRevision.set(
			uri,
			(session.diagnosticRevision.get(uri) ?? 0) + 1,
		);
	}
	private waitForDiagnostics(
		session: LspSession,
		uri: string,
		signal: AbortSignal,
	): Promise<void> {
		const target = session.diagnosticRevision.get(uri) ?? 0;
		if ((session.publishedRevision.get(uri) ?? -1) >= target)
			return Promise.resolve();
		return new Promise((resolvePromise, rejectPromise) => {
			let timer: ReturnType<typeof setTimeout>;
			const finish = (error?: Error) => {
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				session.diagnosticWaiters.get(uri)?.delete(wake);
				error ? rejectPromise(error) : resolvePromise();
			};
			const wake = () => {
				if ((session.publishedRevision.get(uri) ?? -1) >= target) finish();
			};
			const abort = () => finish(asError(signal.reason ?? "Aborted"));
			let waiters = session.diagnosticWaiters.get(uri);
			if (!waiters) {
				waiters = new Set();
				session.diagnosticWaiters.set(uri, waiters);
			}
			waiters.add(wake);
			timer = setTimeout(() => finish(), DIAGNOSTIC_TIMEOUT);
			signal.addEventListener("abort", abort, { once: true });
		});
	}
	private writeLsp(session: LspSession, message: unknown): void {
		const body = Buffer.from(JSON.stringify(message));
		session.child.stdin!.write(`Content-Length: ${body.length}\r\n\r\n`);
		session.child.stdin!.write(body);
	}

	status(): string {
		return json({
			mcp: Object.keys(this.mcpConfig).map((name) => ({
				name,
				configured: true,
				connected: this.clients.has(name),
				error: this.errors.get(`mcp:${name}`),
			})),
			lsp: Object.keys(this.lspConfig).map((name) => ({
				name,
				configured: true,
				running: this.lspSessions.has(name),
				error: this.errors.get(`lsp:${name}`),
			})),
		});
	}

	async close(): Promise<void> {
		await Promise.all(
			[...this.clients.values()].map((c) => c.close().catch(() => {})),
		);
		this.clients.clear();
		this.native.clear();
		await Promise.all(
			[...this.lspSessions.values()].map(
				(session) =>
					new Promise<void>((resolvePromise) => {
						const child = session.child;
						for (const p of session.pending.values()) {
							clearTimeout(p.timer);
							p.reject(new Error("Integrations closed"));
						}
						if (child.exitCode !== null || child.signalCode !== null) {
							resolvePromise();
							return;
						}
						const timer = setTimeout(() => {
							child.kill("SIGKILL");
							resolvePromise();
						}, 1500);
						child.once("exit", () => {
							clearTimeout(timer);
							resolvePromise();
						});
						this.writeLsp(session, {
							jsonrpc: "2.0",
							id: session.nextId++,
							method: "shutdown",
							params: null,
						});
						this.writeLsp(session, {
							jsonrpc: "2.0",
							method: "exit",
							params: null,
						});
						child.stdin?.end();
					}),
			),
		);
		this.lspSessions.clear();
	}
}

function mcpLabel(name: string, cfg: McpConfig): string {
	return `MCP server “${name}” (${cfg.url ?? [cfg.command, ...(cfg.args ?? [])].join(" ")})`;
}
function pathToUri(path: string): string {
	return pathToFileURL(path).href.replace(
		/^file:\/\/\/([a-z])%3A/i,
		(_match, drive: string) => `file:///${drive.toUpperCase()}:`,
	);
}
function languageId(ext: string): string {
	return ext === ".blood"
		? "blood"
		: ext === ".tsx"
			? "typescriptreact"
			: ext === ".jsx"
				? "javascriptreact"
				: ext === ".js"
					? "javascript"
					: "typescript";
}
