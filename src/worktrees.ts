import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createTwoFilesPatch } from "diff";
import {
	lstat,
	mkdir,
	readFile,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

const execFileAsync = promisify(execFile);
const META_DIR = ".rupture-control";
const PATCH_HEADER = "rupture-patch-v1\n";
type Snapshot = Map<string, Buffer>;
type PatchFile = { path: string; before: string | null; after: string | null };

function safeRelative(path: string): string {
	if (
		!path ||
		path.includes("\0") ||
		path.includes("\\") ||
		path.includes(":") ||
		isAbsolute(path)
	) {
		throw new Error(`Unsafe path: ${path}`);
	}
	const parts = path.split("/");
	if (
		parts.some(
			(p) =>
				!p ||
				p === "." ||
				p === ".." ||
				[".git", "node_modules", ".rupture", ".local", META_DIR].includes(
					p.toLowerCase(),
				),
		)
	) {
		throw new Error(`Unsafe path: ${path}`);
	}
	if (
		parts.some(
			(p) =>
				(/^\.env(?:\.|$)/i.test(p) && p.toLowerCase() !== ".env.example") ||
				/(?:^|[._-])secrets?(?:[._-]|$)/i.test(p) ||
				/\.(?:pem|key|p12|pfx)$/i.test(p),
		)
	) {
		throw new Error(`Protected path: ${path}`);
	}
	return parts.join("/");
}

function snapshotExcluded(path: string): boolean {
	return path.split("/").some((part) => {
		const lower = part.toLowerCase();
		return (
			[".git", "node_modules", ".rupture", ".local", META_DIR].includes(
				lower,
			) ||
			(/^\.env(?:\.|$)/i.test(part) && lower !== ".env.example") ||
			/(?:^|[._-])secrets?(?:[._-]|$)/i.test(part) ||
			/\.(?:pem|key|p12|pfx)$/i.test(part)
		);
	});
}

function same(a: Buffer | null, b: Buffer | null): boolean {
	return a === null ? b === null : b !== null && a.equals(b);
}

function reason(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

async function readRegular(path: string): Promise<Buffer | null> {
	try {
		const info = await lstat(path);
		if (info.isSymbolicLink() || !info.isFile())
			throw new Error(`Refusing non-regular file: ${path}`);
		return await readFile(path);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw e;
	}
}

async function checkParents(root: string, path: string): Promise<void> {
	const parts = path.split("/").slice(0, -1);
	let current = root;
	for (const part of parts) {
		current = join(current, part);
		try {
			const info = await lstat(current);
			if (info.isSymbolicLink() || !info.isDirectory())
				throw new Error(`Unsafe parent directory: ${current}`);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
			throw e;
		}
	}
}

async function scan(root: string): Promise<Snapshot> {
	const found = new Map<string, Buffer>();
	const rootInfo = await lstat(root);
	if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())
		throw new Error("Worktree directory was replaced");
	async function walk(dir: string, prefix: string): Promise<void> {
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
			throw e;
		}
		for (const entry of entries) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (snapshotExcluded(rel)) continue;
			safeRelative(rel);
			const full = join(dir, entry.name);
			const info = await lstat(full);
			if (info.isSymbolicLink())
				throw new Error(`Refusing symlink in worktree: ${rel}`);
			if (info.isDirectory()) await walk(full, rel);
			else if (info.isFile()) found.set(rel, await readFile(full));
		}
	}
	await walk(root, "");
	return found;
}

function encodePatch(files: PatchFile[]): string {
	return PATCH_HEADER + JSON.stringify({ version: 1, files });
}

export class Worktree {
	private readonly root: string;
	private readonly slot: string;
	private readonly work: string;
	private readonly home: string;
	private skipped: string[] = [];
	private baseline?: Snapshot;

	constructor(root: string, slot: string, home?: string) {
		this.root = resolve(root);
		this.slot = resolve(slot);
		this.home = resolve(
			home ?? process.env.RUPTURE_HOME ?? join(homedir(), ".rupture"),
		);
		this.work = join(this.slot, "work");
		if (
			this.root === this.slot ||
			this.root.startsWith(this.slot + sep) ||
			this.slot.startsWith(this.root + sep)
		) {
			throw new Error(
				"Repository and worktree slot must be separate directories",
			);
		}
	}

	get warnings(): readonly string[] {
		return this.skipped;
	}

	async prepare(): Promise<string[]> {
		if (this.baseline) throw new Error("Worktree is already prepared");
		const out = await execFileAsync(
			"git",
			[
				"-c",
				`safe.directory=${this.root}`,
				"-c",
				"core.quotepath=false",
				"-c",
				"core.fsmonitor=false",
				"-C",
				this.root,
				"ls-files",
				"-z",
				"--cached",
				"--others",
				"--exclude-standard",
			],
			{
				encoding: "buffer",
				maxBuffer: 64 * 1024 * 1024,
				env: {
					...process.env,
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_OPTIONAL_LOCKS: "0",
					GIT_TERMINAL_PROMPT: "0",
				},
			},
		);
		const selected = new Set<string>();
		for (const raw of (out.stdout as unknown as Buffer)
			.toString("utf8")
			.split("\0")) {
			if (!raw) continue;
			if (snapshotExcluded(raw)) continue;
			const path = safeRelative(raw);
			selected.add(path);
		}
		const base: Snapshot = new Map();
		const skipped: string[] = [];
		for (const path of selected) {
			await checkParents(this.root, path);
			const full = join(this.root, ...path.split("/"));
			let info: import("node:fs").Stats;
			try {
				info = await lstat(full);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw e;
			}
			if (info.isSymbolicLink() || !info.isFile()) {
				// Symlinks, submodules, and other non-regular entries are not
				// snapshotted; the worker simply never sees them.
				skipped.push(path);
				continue;
			}
			base.set(path, await readFile(full));
		}
		this.skipped = skipped;
		await mkdir(this.slot, { recursive: true });
		const slotInfo = await lstat(this.slot);
		if (slotInfo.isSymbolicLink() || !slotInfo.isDirectory())
			throw new Error("Worktree slot must be a real directory");
		try {
			await lstat(this.work);
			throw new Error("Worktree slot already contains work/");
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		}
		try {
			await lstat(join(this.slot, META_DIR));
			throw new Error("Worktree slot already contains private metadata");
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		}
		try {
			const meta = join(this.slot, META_DIR);
			await mkdir(meta, { recursive: false });
			await this.scratchGit(meta, ["init", "--bare", "--quiet"]);
			const index = join(meta, "index");
			const env = { GIT_INDEX_FILE: index };
			for (const [path, data] of base) {
				const objectPath = join(meta, `snapshot-${crypto.randomUUID()}`);
				await writeFile(objectPath, data, { flag: "wx" });
				try {
					const oid = (
						await this.scratchGit(meta, ["hash-object", "-w", "--", objectPath])
					).trim();
					await this.scratchGit(
						meta,
						["update-index", "--add", "--cacheinfo", `100644,${oid},${path}`],
						env,
					);
				} finally {
					await rm(objectPath, { force: true });
				}
			}
			const tree = (await this.scratchGit(meta, ["write-tree"], env)).trim();
			const commitEnv = {
				...env,
				GIT_AUTHOR_NAME: "Rupture Snapshot",
				GIT_AUTHOR_EMAIL: "snapshot@rupture.invalid",
				GIT_COMMITTER_NAME: "Rupture Snapshot",
				GIT_COMMITTER_EMAIL: "snapshot@rupture.invalid",
			};
			const commit = (
				await this.scratchGit(
					meta,
					["commit-tree", tree, "-m", "Isolated workspace snapshot"],
					commitEnv,
				)
			).trim();
			await this.scratchGit(meta, [
				"update-ref",
				"refs/heads/rupture-base",
				commit,
			]);
			await this.scratchGit(meta, [
				"worktree",
				"add",
				"--detach",
				this.work,
				commit,
			]);
			this.baseline = base;
			await writeFile(
				join(this.slot, META_DIR, "baseline.json"),
				JSON.stringify(
					[...base].map(([path, data]) => [path, data.toString("base64")]),
				),
				{ flag: "wx" },
			);
		} catch (e) {
			await rm(this.work, { recursive: true, force: true });
			await rm(join(this.slot, META_DIR), { recursive: true, force: true });
			throw e;
		}
		return skipped;
	}

	async patch(): Promise<string> {
		const base = this.requireBaseline();
		const current = await scan(this.work);
		const files: PatchFile[] = [];
		const binary: string[] = [];
		for (const path of [
			...new Set([...base.keys(), ...current.keys()]),
		].sort()) {
			const before = base.get(path) ?? null;
			const after = current.get(path) ?? null;
			if (!same(before, after)) {
				if (before?.includes(0) || after?.includes(0)) binary.push(path);
				files.push({
					path,
					before: before?.toString("base64") ?? null,
					after: after?.toString("base64") ?? null,
				});
			}
		}
		if (!files.length) return "";
		const encoded = encodePatch(files);
		if (binary.length)
			throw await this.failWithRescue(
				new Error(`Binary worker output needs manual review: ${binary.join(", ")}`),
				encoded,
			);
		return encoded;
	}

	async apply(patch: string): Promise<string[]> {
		const base = this.requireBaseline();
		if (!patch) return [];
		if (!patch.startsWith(PATCH_HEADER))
			throw new Error("Unsupported patch format");
		let parsed: { version?: number; files?: PatchFile[] };
		try {
			parsed = JSON.parse(patch.slice(PATCH_HEADER.length));
		} catch {
			throw new Error("Invalid patch");
		}
		if (parsed.version !== 1 || !Array.isArray(parsed.files))
			throw new Error("Invalid patch");
		const updates = new Map<
			string,
			{ before: Buffer | null; after: Buffer | null }
		>();
		for (const item of parsed.files) {
			if (!item || typeof item.path !== "string" || updates.has(item.path))
				throw new Error("Invalid patch file entry");
			const path = safeRelative(item.path);
			const decode = (v: string | null): Buffer | null => {
				if (v === null) return null;
				if (
					typeof v !== "string" ||
					!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
						v,
					)
				)
					throw new Error("Invalid patch content");
				return Buffer.from(v, "base64");
			};
			const before = decode(item.before);
			const after = decode(item.after);
			if (same(before, after)) throw new Error("Patch contains unchanged file");
			const expected = base.get(path) ?? null;
			if (!same(before, expected))
				throw new Error(`Patch baseline mismatch for ${path}`);
			updates.set(path, { before, after });
		}
		// Validate every target before writing any of them, so a stale file cannot cause a partial apply.
		try {
			for (const [path, op] of updates) {
				await checkParents(this.root, path);
				const full = join(this.root, ...path.split("/"));
				const actual = await readRegular(full);
				if (!same(actual, op.before))
					throw new Error(`Stale or changed file: ${path}`);
			}
		} catch (e) {
			throw await this.failWithRescue(e, patch);
		}
		const touched: string[] = [];
		try {
			for (const [path, op] of updates) {
				touched.push(path);
				const full = join(this.root, ...path.split("/"));
				if (op.after === null) await rm(full, { force: true });
				else {
					await mkdir(dirname(full), { recursive: true });
					await writeFile(full, op.after);
				}
			}
		} catch (e) {
			// Roll every touched file back to its validated pre-apply content:
			// restore deletions and modifications, remove created files.
			const unrestored: string[] = [];
			for (const path of touched) {
				const op = updates.get(path);
				if (!op) continue;
				const full = join(this.root, ...path.split("/"));
				try {
					const current = await readFile(full).catch(() => null);
					if (same(current, op.before)) continue;
					if (op.before === null) await rm(full, { force: true });
					else {
						await mkdir(dirname(full), { recursive: true });
						await writeFile(full, op.before);
					}
				} catch {
					unrestored.push(path);
				}
			}
			const state = unrestored.length
				? `rollback incomplete for ${unrestored.join(", ")}`
				: "rolled back";
			throw await this.failWithRescue(
				new Error(`Apply failed and ${state}: ${reason(e)}`),
				patch,
			);
		}
		return [...updates]
			.filter(([, op]) => op.after !== null)
			.map(([path]) => path);
	}

	async clean(): Promise<void> {
		await rm(this.work, { recursive: true, force: true });
		await rm(join(this.slot, META_DIR), { recursive: true, force: true });
		this.baseline = undefined;
	}

	private requireBaseline(): Snapshot {
		if (!this.baseline) throw new Error("Worktree is not prepared");
		return this.baseline;
	}

	// A failed merge discards the scratch worktree, so preserve the worker's
	// full output as a rescue patch and name it in the failure message.
	private async failWithRescue(e: unknown, patch: string): Promise<Error> {
		try {
			const dir = join(this.home, "patches");
			await mkdir(dir, { recursive: true });
			const stamp = new Date().toISOString().replace(/[:.]/g, "-");
			const name = `${stamp}-${basename(this.slot)}`;
			let file = join(dir, `${name}.patch`);
			try {
				await writeFile(file, patch, { flag: "wx" });
			} catch {
				file = join(dir, `${name}-${crypto.randomUUID().slice(0, 8)}.patch`);
				await writeFile(file, patch, { flag: "wx" });
			}
			return new Error(`${reason(e)}. Worker output saved to ${file}`);
		} catch (rescueError) {
			return new Error(`${reason(e)} (rescue failed: ${reason(rescueError)})`);
		}
	}

	private async scratchGit(
		meta: string,
		args: string[],
		env: NodeJS.ProcessEnv = {},
	): Promise<string> {
		const hooks = process.platform === "win32" ? "NUL" : "/dev/null";
		const isolatedEnv: NodeJS.ProcessEnv = {
			...process.env,
			...env,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: hooks,
			GIT_TERMINAL_PROMPT: "0",
			GIT_OPTIONAL_LOCKS: "0",
		};
		delete isolatedEnv.GIT_CONFIG_COUNT;
		delete isolatedEnv.GIT_CONFIG_PARAMETERS;
		for (const key of Object.keys(isolatedEnv))
			if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete isolatedEnv[key];
		const result = await execFileAsync(
			"git",
			[
				"-c",
				"core.fsmonitor=false",
				"-c",
				`core.hooksPath=${hooks}`,
				"--git-dir",
				meta,
				...args,
			],
			{
				encoding: "utf8",
				maxBuffer: 8 * 1024 * 1024,
				env: isolatedEnv,
			},
		);
		return result.stdout;
	}
}

export function preview(patch: string): string {
	if (!patch) return "";
	if (!patch.startsWith(PATCH_HEADER))
		throw new Error("Unsupported patch format");
	let parsed: { version?: number; files?: PatchFile[] };
	try {
		parsed = JSON.parse(patch.slice(PATCH_HEADER.length));
	} catch {
		throw new Error("Invalid patch");
	}
	if (parsed.version !== 1 || !Array.isArray(parsed.files))
		throw new Error("Invalid patch");
	return parsed.files
		.map((item) => {
			safeRelative(item.path);
			const before =
				item.before === null
					? ""
					: Buffer.from(item.before, "base64").toString("utf8");
			const after =
				item.after === null
					? ""
					: Buffer.from(item.after, "base64").toString("utf8");
			if (before.includes("\0") || after.includes("\0"))
				throw Error("Binary patch needs manual review");
			return createTwoFilesPatch(
				`a/${item.path}`,
				`b/${item.path}`,
				before,
				after,
				"",
				"",
				{ context: 3 },
			);
		})
		.join("");
}
