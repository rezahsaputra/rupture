import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";

const MAX_OUTPUT = 1024 * 1024;
const MAX_FILE = 4 * 1024 * 1024;
const MAX_RANGED_FILE = 64 * 1024 * 1024;
const MAX_TIME = 30_000;
const MAX_BASH_SECONDS = 300;
const denySegment =
	/^(?:\.git|\.env(?:\..*)?|.*(?:secret|credential|private[_-]?key|id_rsa).*|.*\.(?:pem|p12|pfx|key))$/i;

function within(root: string, target: string): boolean {
	const rel = path.relative(root, target);
	return (
		rel === "" ||
		(!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel))
	);
}
function checkSegments(root: string, target: string): void {
	const rel = path.relative(root, target);
	if (rel.split(path.sep).some((part) => part && denySegment.test(part)))
		throw new Error("Access to this path is denied");
}
function limit(text: string): string {
	return Buffer.byteLength(text, "utf8") > MAX_OUTPUT
		? `${Buffer.from(text).subarray(0, MAX_OUTPUT).toString("utf8")}\n[output truncated]`
		: text;
}
function posInt(value: unknown, name: string): number | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Number.isSafeInteger(value) || (value as number) < 1)
		throw new Error(`${name} must be a positive integer`);
	return value as number;
}
function anchorRows(anchored: string): { header: string; records: string[] } {
	const rows = anchored.split("\n");
	const records = rows.slice(1);
	if (records.length && records[records.length - 1] === "") records.pop();
	return { header: rows[0], records };
}

export class Tools {
	private root!: string;
	constructor(
		root: string,
		private readonly editing: (
			op: "anchor" | "patch",
			text: string,
			args: Record<string, any>,
		) => Promise<string>,
		private readonly approve: (
			question: string,
			action?: string,
		) => Promise<boolean>,
		private readonly changed: (path: string) => Promise<void>,
	) {
		this.rootPromise = fs.realpath(root).then((resolved) => {
			this.root = resolved;
		});
	}
	private readonly rootPromise: Promise<void>;

	async run(
		name: string,
		args: Record<string, any>,
		signal: AbortSignal,
	): Promise<string> {
		await this.rootPromise;
		if (signal.aborted) throw new Error("Operation cancelled");
		switch (name) {
			case "read":
				return this.read(args, signal);
			case "write":
				return this.write(args, signal);
			case "edit":
				return this.edit(args, signal);
			case "grep":
				return this.grep(args, signal);
			case "glob":
				return this.glob(args, signal);
			case "git":
				return this.git(args, signal);
			case "bash":
				return this.bash(args, signal);
			default:
				throw new Error(`Unknown tool: ${name}`);
		}
	}

	private async resolve(
		raw: unknown,
		allowMissing = false,
		rejectSymlinks = false,
	): Promise<string> {
		if (typeof raw !== "string" || !raw.trim())
			throw new Error("A path is required");
		const target = path.resolve(this.root, raw);
		if (!within(this.root, target))
			throw new Error("Path escapes the workspace");
		checkSegments(this.root, target);
		if (rejectSymlinks) {
			const relParts = path
				.relative(this.root, target)
				.split(path.sep)
				.filter(Boolean);
			let cursor = this.root;
			for (const part of relParts) {
				cursor = path.join(cursor, part);
				try {
					const info = await fs.lstat(cursor);
					if (info.isSymbolicLink())
						throw new Error("Symlinks are not allowed for writes");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
					throw error;
				}
			}
			return target;
		}
		let resolved: string;
		try {
			resolved = await fs.realpath(target);
		} catch (error) {
			if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT")
				throw error;
			const parent = await fs.realpath(path.dirname(target));
			if (!within(this.root, parent))
				throw new Error("Path escapes the workspace");
			const leafStat = await fs.lstat(target).catch(() => undefined);
			if (leafStat?.isSymbolicLink())
				throw new Error("Symlinks are not allowed");
			resolved = path.join(parent, path.basename(target));
		}
		if (!within(this.root, resolved))
			throw new Error("Path escapes the workspace");
		checkSegments(this.root, resolved);
		return resolved;
	}

	private async read(
		args: Record<string, any>,
		signal: AbortSignal,
	): Promise<string> {
		const file = await this.resolve(args.path);
		const stat = await fs.stat(file);
		if (stat.isDirectory())
			return (await fs.readdir(file, { withFileTypes: true }))
				.map((e) => `${e.isDirectory() ? "dir " : "file"} ${e.name}`)
				.join("\n");
		const offset = posInt(args.offset, "offset");
		const count = posInt(args.limit, "limit");
		const ranged = offset !== undefined || count !== undefined;
		if (!stat.isFile() || stat.size > (ranged ? MAX_RANGED_FILE : MAX_FILE))
			throw new Error(
				ranged
					? "File is too large or not a regular file"
					: "File is too large or not a regular file; retry with offset/limit if it is a large regular file",
			);
		if (signal.aborted) throw new Error("Operation cancelled");
		const text = await fs.readFile(file, "utf8");
		const anchored = await this.editing("anchor", text, {});
		if (!ranged) return limit(anchored);
		const { header, records } = anchorRows(anchored);
		const total = records.length;
		const start = offset ?? 1;
		if (start > total)
			throw new Error(
				`offset ${start} is past the end of the file (${total} lines)`,
			);
		const end = Math.min(
			total,
			count === undefined ? total : start + count - 1,
		);
		const body = records.slice(start - 1, end).join("\n");
		if (Buffer.byteLength(body, "utf8") > MAX_FILE)
			throw new Error("Requested range exceeds 4 MiB; request fewer lines");
		return limit(`${header}\n[lines ${start}-${end} of ${total}]\n${body}`);
	}

	private async write(
		args: Record<string, any>,
		signal: AbortSignal,
	): Promise<string> {
		const file = await this.resolve(args.path, true, true);
		if (typeof args.content !== "string")
			throw new Error("content must be a string");
		const prior = await fs
			.readFile(file, "utf8")
			.catch((e: NodeJS.ErrnoException) =>
				e.code === "ENOENT" ? "" : Promise.reject(e),
			);
		const hadFile = await fs
			.lstat(file)
			.then(() => true)
			.catch((e: NodeJS.ErrnoException) =>
				e.code === "ENOENT" ? false : Promise.reject(e),
			);
		const relative = path.relative(this.root, file);
		const diff = createTwoFilesPatch(
			`a/${relative}`,
			`b/${relative}`,
			prior,
			args.content,
			"current",
			"proposed",
		);
		if (signal.aborted) throw new Error("Operation cancelled");
		if (!(await this.approve(diff, "write")))
			throw new Error("Write was not approved");
		if (signal.aborted) throw new Error("Operation cancelled");
		const current = await fs
			.readFile(file, "utf8")
			.catch((e: NodeJS.ErrnoException) =>
				e.code === "ENOENT" ? "" : Promise.reject(e),
			);
		const stillExists = await fs
			.lstat(file)
			.then(() => true)
			.catch((e: NodeJS.ErrnoException) =>
				e.code === "ENOENT" ? false : Promise.reject(e),
			);
		if (current !== prior || stillExists !== hadFile)
			throw new Error("File changed while awaiting approval; write cancelled");
		await this.ensureSafeParents(file);
		await this.atomicWrite(file, args.content);
		await this.changed(relative);
		return `Wrote ${relative}`;
	}

	private async edit(
		args: Record<string, any>,
		signal: AbortSignal,
	): Promise<string> {
		const file = await this.resolve(args.path, false, true);
		const before = await fs.readFile(file, "utf8");
		if (
			typeof args.snapshot !== "string" ||
			!args.snapshot ||
			typeof args.hash !== "string" ||
			typeof args.endHash !== "string" ||
			!args.endHash
		)
			throw new Error(
				"Edit requires anchor snapshot, first-line hash, and last-line hash",
			);
		const next = await this.editing("patch", before, args);
		if (typeof next !== "string")
			throw new Error("Editor returned an invalid patch result");
		if (signal.aborted) throw new Error("Operation cancelled");
		const relative = path.relative(this.root, file);
		const diff = createTwoFilesPatch(
			`a/${relative}`,
			`b/${relative}`,
			before,
			next,
			"before",
			"after",
		);
		if (!(await this.approve(diff, "edit")))
			throw new Error("Edit was not approved");
		if (signal.aborted) throw new Error("Operation cancelled");
		const current = await fs.readFile(file, "utf8");
		if (current !== before)
			throw new Error("File changed while awaiting approval; edit cancelled");
		const validated = await this.editing("patch", current, args);
		if (validated !== next)
			throw new Error(
				"Edit result changed during revalidation; edit cancelled",
			);
		await this.atomicWrite(file, next);
		await this.changed(relative);
		const summary = `Edited ${relative}`;
		try {
			const { header, records } = anchorRows(
				await this.editing("anchor", next, {}),
			);
			const replaced =
				args.content === ""
					? 0
					: (args.content as string).replace(/\r?\n$/, "").split("\n").length;
			const at = Number(args.start) || 1;
			const fresh = records.slice(
				Math.max(1, at - 2) - 1,
				Math.min(records.length, at + replaced + 1),
			);
			return fresh.length
				? limit(`${summary}\n${header}\n${fresh.join("\n")}`)
				: summary;
		} catch {
			return summary;
		}
	}

	private async atomicWrite(file: string, content: string): Promise<void> {
		const temp = `${file}.${randomUUID()}.tmp`;
		const priorMode = await fs
			.stat(file)
			.then((info) => info.mode & 0o7777)
			.catch((e: NodeJS.ErrnoException) =>
				e.code === "ENOENT" ? undefined : Promise.reject(e),
			);
		try {
			await fs.writeFile(temp, content, {
				encoding: "utf8",
				flag: "wx",
				mode: priorMode ?? 0o666,
			});
			if (priorMode !== undefined) await fs.chmod(temp, priorMode);
			await fs.rename(temp, file);
		} catch (error) {
			await fs.unlink(temp).catch(() => undefined);
			throw error;
		}
	}

	private async ensureSafeParents(file: string): Promise<void> {
		const rel = path.relative(this.root, path.dirname(file));
		let cursor = this.root;
		for (const segment of rel ? rel.split(path.sep) : []) {
			cursor = path.join(cursor, segment);
			try {
				const info = await fs.lstat(cursor);
				if (info.isSymbolicLink() || !info.isDirectory())
					throw new Error("Unsafe parent path for write");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				await fs.mkdir(cursor, { mode: 0o755 });
			}
		}
	}

	private async files(dir: string, signal: AbortSignal): Promise<string[]> {
		const found: string[] = [];
		const visit = async (at: string): Promise<void> => {
			if (signal.aborted) throw new Error("Operation cancelled");
			for (const ent of await fs.readdir(at, { withFileTypes: true })) {
				if (
					["node_modules", ".local"].includes(ent.name) ||
					denySegment.test(ent.name) ||
					ent.isSymbolicLink()
				)
					continue;
				const full = path.join(at, ent.name);
				if (ent.isDirectory()) await visit(full);
				else if (ent.isFile()) found.push(full);
			}
		};
		await visit(dir);
		return found;
	}
	private async grep(
		args: Record<string, any>,
		signal: AbortSignal,
	): Promise<string> {
		if (typeof args.pattern !== "string")
			throw new Error("pattern must be a string");
		const base = await this.resolve(args.path ?? ".");
		const target = path.relative(this.root, base);
		try {
			const result = await this.runProcess(
				"rg",
				[
					"--line-number",
					"--no-heading",
					"--color",
					"never",
					"--hidden",
					"--glob",
					"!**/node_modules/**",
					"--glob",
					"!**/.local/**",
					"--glob",
					"!**/.git/**",
					"--glob",
					"!**/.env",
					"--glob",
					"!**/.env.*",
					"--glob",
					"!**/*secret*",
					"--glob",
					"!**/*credential*",
					"--glob",
					"!**/*private_key*",
					"--glob",
					"!**/id_rsa*",
					"--glob",
					"!**/*.pem",
					"--glob",
					"!**/*.p12",
					"--glob",
					"!**/*.pfx",
					"--glob",
					"!**/*.key",
					"--",
					args.pattern,
					target || ".",
				],
				this.root,
				signal,
			);
			const clean = result
				.replace(/^\.\//gm, "")
				.replace(/\n?\(exit 1\)$/, "")
				.trimEnd();
			if (clean.includes("(exit 2)") || clean.includes("(exit 127)"))
				throw new Error(clean || "rg failed");
			return limit(clean || "No matches");
		} catch (error) {
			if (
				!(error instanceof Error) ||
				!/ENOENT|not found|cannot find/i.test(error.message)
			)
				throw error;
			const files = (await fs.stat(base)).isDirectory()
				? await this.files(base, signal)
				: [base];
			const matches: string[] = [];
			let regex: RegExp;
			try {
				regex = new RegExp(args.pattern);
			} catch {
				throw new Error("Invalid regular expression");
			}
			for (const file of files) {
				if (signal.aborted) throw new Error("Operation cancelled");
				const stat = await fs.stat(file);
				if (stat.size > MAX_FILE) continue;
				const text = await fs.readFile(file, "utf8");
				if (text.includes("\0")) continue;
				text.split(/\r?\n/).forEach((line, i) => {
					regex.lastIndex = 0;
					if (regex.test(line))
						matches.push(`${path.relative(this.root, file)}:${i + 1}:${line}`);
				});
				if (Buffer.byteLength(matches.join("\n")) > MAX_OUTPUT) break;
			}
			return limit(matches.join("\n") || "No matches");
		}
	}
	private async glob(
		args: Record<string, any>,
		signal: AbortSignal,
	): Promise<string> {
		if (typeof args.pattern !== "string" || args.pattern.includes(".."))
			throw new Error("Invalid glob pattern");
		const pattern = args.pattern.replace(/\\/g, "/").replace(/^\.\//, "");
		const escaped = pattern
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*/g, "\u0000")
			.replace(/\*/g, "[^/]*")
			.replaceAll("\u0000", ".*")
			.replace(/\?/g, "[^/]");
		const re = new RegExp(
			"^" +
				(pattern.startsWith("**/") ? "(?:.*/)?" + escaped.slice(3) : escaped) +
				"$",
		);
		return limit(
			(await this.files(this.root, signal))
				.map((f) => path.relative(this.root, f).replace(/\\/g, "/"))
				.filter((f) => re.test(f))
				.join("\n") || "No matches",
		);
	}

	private async runProcess(
		cmd: string,
		argv: string[],
		cwd: string,
		signal: AbortSignal,
		timeout = MAX_TIME,
	): Promise<string> {
		return await new Promise((resolve, reject) => {
			const env: NodeJS.ProcessEnv = {};
			for (const [key, value] of Object.entries(process.env))
				if (
					!/(?:secret|token|api[_-]?key|credential|password|auth)/i.test(key) &&
					value !== undefined
				)
					env[key] = value;
			const child = spawn(cmd, argv, {
				cwd,
				env,
				windowsHide: true,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
			});
			let out = "",
				err = "",
				total = 0,
				done = false;
			const finish = (error?: Error, value = "") => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				error ? reject(error) : resolve(value);
			};
			const kill = () => {
				try {
					if (process.platform !== "win32" && child.pid)
						process.kill(-child.pid, "SIGKILL");
					else child.kill();
				} catch {
					child.kill();
				}
			};
			const abort = () => {
				kill();
				finish(new Error("Operation cancelled"));
			};
			const timer = setTimeout(() => {
				kill();
				finish(new Error("Command timed out"));
			}, timeout);
			signal.addEventListener("abort", abort, { once: true });
			const collect = (which: "out" | "err") => (chunk: Buffer) => {
				total += chunk.length;
				if (which === "out") out += chunk.toString();
				else err += chunk.toString();
				if (total > MAX_OUTPUT) {
					kill();
					finish(
						undefined,
						`${limit(out)}\n[stderr]\n${limit(err)}\n[output truncated]`,
					);
				}
			};
			child.stdout.on("data", collect("out"));
			child.stderr.on("data", collect("err"));
			child.on("error", (e) => finish(e));
			child.on("close", (code) =>
				finish(
					undefined,
					limit(
						`${out}${err ? `\n${err}` : ""}${code ? `\n(exit ${code})` : ""}`,
					),
				),
			);
		});
	}
	private async git(
		args: Record<string, any>,
		signal: AbortSignal,
	): Promise<string> {
		const action = args.action;
		const argv: Record<string, string[]> = {
			status: ["status", "--short", "--branch"],
			diff: [
				"--no-pager",
				"diff",
				"--no-ext-diff",
				"--no-textconv",
				"--",
				".",
				":(exclude,glob)**/.env*",
				":(exclude,glob)**/*.pem",
				":(exclude,glob)**/*.key",
			],
			log: ["--no-pager", "log", "-10", "--oneline", "--decorate"],
		};
		if (!Object.hasOwn(argv, action))
			throw new Error("git action must be status, diff, or log");
		return this.runProcess(
			"git",
			["-c", "core.pager=cat", "-c", "core.fsmonitor=false", ...argv[action]],
			this.root,
			signal,
		);
	}
	private async bash(
		args: Record<string, any>,
		signal: AbortSignal,
	): Promise<string> {
		if (typeof args.command !== "string" || !args.command.trim())
			throw new Error("command is required");
		const seconds = posInt(args.timeout, "timeout") ?? MAX_TIME / 1000;
		if (seconds > MAX_BASH_SECONDS)
			throw new Error(`timeout must be at most ${MAX_BASH_SECONDS} seconds`);
		if (
			!(await this.approve(
				`Run in workspace: ${args.command}`,
				`bash:${args.command}`,
			))
		)
			throw new Error("Command was not approved");
		if (signal.aborted) throw new Error("Operation cancelled");
		const shell = process.platform === "win32" ? "powershell.exe" : "/bin/bash";
		const argv =
			process.platform === "win32"
				? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", args.command]
				: ["-c", args.command];
		return this.runProcess(shell, argv, this.root, signal, seconds * 1000);
	}
}

export const fileTools: {
	name: string;
	description: string;
	parameters: any;
}[] = [
	{
		name: "read",
		description:
			"Read a UTF-8 file or list a workspace directory. For large files pass offset (1-based first line) and/or limit (number of lines) to read a slice: line numbers and hashes are identical to a full read, and the result reports the returned range plus the file's total line count. Use slices when a full read fails as too large or truncates.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				offset: { type: "integer" },
				limit: { type: "integer" },
			},
			required: ["path"],
			additionalProperties: false,
		},
	},
	{
		name: "write",
		description: "Replace a workspace file after approval.",
		parameters: {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
			additionalProperties: false,
		},
	},
	{
		name: "edit",
		description:
			"Apply an anchored line edit after approval. snapshot is opaque; hash and endHash identify the first and last anchor lines. On success it returns a fresh snapshot header and re-anchored lines around the edited region, so follow-up edits to the same file need no re-read.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				snapshot: { type: "string" },
				start: { type: "integer" },
				end: { type: "integer" },
				hash: { type: "string" },
				endHash: { type: "string" },
				content: { type: "string" },
			},
			required: [
				"path",
				"snapshot",
				"start",
				"end",
				"hash",
				"endHash",
				"content",
			],
			additionalProperties: false,
		},
	},
	{
		name: "grep",
		description: "Find lines matching a regular expression in workspace files.",
		parameters: {
			type: "object",
			properties: { pattern: { type: "string" }, path: { type: "string" } },
			required: ["pattern"],
			additionalProperties: false,
		},
	},
	{
		name: "glob",
		description: "Find workspace files matching a glob pattern.",
		parameters: {
			type: "object",
			properties: { pattern: { type: "string" } },
			required: ["pattern"],
			additionalProperties: false,
		},
	},
	{
		name: "git",
		description: "Read-only git status, diff, or recent log.",
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["status", "diff", "log"] },
			},
			required: ["action"],
			additionalProperties: false,
		},
	},
	{
		name: "bash",
		description:
			"Run an approved command in the workspace. Optional timeout in seconds (default 30, max 300) for commands that need longer than 30 s.",
		parameters: {
			type: "object",
			properties: {
				command: { type: "string" },
				timeout: { type: "integer" },
			},
			required: ["command"],
			additionalProperties: false,
		},
	},
];
