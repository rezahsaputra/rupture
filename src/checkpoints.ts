import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export type Checkpoint = {
	id: string;
	label: string;
	time: number;
	tree: string;
};

export const CHECKPOINT_CAP = 50;

const NO_REPO = "Checkpoints require a Git repository";
const IDENT = {
	GIT_AUTHOR_NAME: "Rupture Checkpoint",
	GIT_AUTHOR_EMAIL: "checkpoint@rupture.invalid",
	GIT_COMMITTER_NAME: "Rupture Checkpoint",
	GIT_COMMITTER_EMAIL: "checkpoint@rupture.invalid",
};

type Change = { status: string; path: string; oid: string };

function baseEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {
		...process.env,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_OPTIONAL_LOCKS: "0",
		GIT_TERMINAL_PROMPT: "0",
	};
	for (const key of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
	])
		delete env[key];
	return env;
}

function unsafe(path: string): boolean {
	if (!path || path.includes("\0") || path.includes("\\") || path.includes(":"))
		return true;
	return path
		.split("/")
		.some((p) => !p || p === "." || p === ".." || p.toLowerCase() === ".git");
}

export class Checkpoints {
	readonly enabled: boolean;
	private readonly root: string;
	private readonly gitDir: string;

	constructor(root: string) {
		let top = resolve(root);
		let gitDir = "";
		let enabled = false;
		try {
			const probe = Bun.spawnSync(
				[
					"git",
					"-c",
					`safe.directory=${top}`,
					"rev-parse",
					"--is-inside-work-tree",
					"--absolute-git-dir",
					"--show-toplevel",
				],
				{ cwd: top, stdout: "pipe", stderr: "pipe", env: baseEnv() },
			);
			const lines = probe.success
				? probe.stdout.toString("utf8").trim().split(/\r?\n/)
				: [];
			if (lines[0] === "true" && lines[1] && lines[2]) {
				enabled = true;
				gitDir = resolve(lines[1]);
				top = resolve(lines[2]);
			}
		} catch {
			enabled = false;
		}
		this.enabled = enabled;
		this.root = top;
		this.gitDir = gitDir;
	}

	async save(label: string): Promise<Checkpoint | undefined> {
		if (!this.enabled) return undefined;
		const tree = await this.snapshotTree();
		const entries = await this.entries();
		if (entries[entries.length - 1]?.tree === tree) return undefined;
		let id = tree.slice(0, 12);
		while (entries.some((e) => e.id === id))
			id = `${tree.slice(0, 12)}-${crypto.randomUUID().slice(0, 4)}`;
		const ref = `refs/rupture/checkpoints/${id}`;
		try {
			await this.git(["update-ref", ref, tree]);
		} catch {
			// Some git versions refuse refs to bare trees: pin via a wrapper commit.
			const commit = await this.git(
				["commit-tree", tree, "-m", "rupture-checkpoint"],
				IDENT,
			);
			await this.git(["update-ref", ref, commit]);
		}
		const entry: Checkpoint = { id, label, time: Date.now(), tree };
		entries.push(entry);
		while (entries.length > CHECKPOINT_CAP) {
			const old = entries.shift();
			if (old)
				await this.git([
					"update-ref",
					"-d",
					`refs/rupture/checkpoints/${old.id}`,
				]).catch(() => undefined);
		}
		await writeFile(
			this.metaFile,
			`${entries.map((e) => JSON.stringify(e)).join("\n")}\n`,
		);
		return entry;
	}

	async list(): Promise<Checkpoint[]> {
		if (!this.enabled) return [];
		return (await this.entries()).reverse();
	}

	async restore(id: string): Promise<string[]> {
		const changes = await this.changes(id);
		const touched: string[] = [];
		for (const c of changes) {
			if (unsafe(c.path))
				throw new Error(`Refusing to restore unsafe path: ${c.path}`);
			const full = join(this.root, ...c.path.split("/"));
			if (c.status === "D") await rm(full, { force: true });
			else {
				const bytes = await this.run(["cat-file", "blob", c.oid]);
				await mkdir(dirname(full), { recursive: true });
				await writeFile(full, bytes);
			}
			touched.push(c.path);
		}
		return touched;
	}

	async diff(id: string): Promise<string> {
		return (await this.changes(id))
			.map((c) => `${c.status} ${c.path}`)
			.join("\n");
	}

	private get metaDir(): string {
		return join(this.gitDir, "rupture");
	}

	private get metaFile(): string {
		return join(this.metaDir, "checkpoints.jsonl");
	}

	// Entire add -A-visible working tree as a tree object, via a throwaway
	// index so the user's real index is never touched.
	private async snapshotTree(): Promise<string> {
		await mkdir(this.metaDir, { recursive: true });
		const index = join(this.metaDir, `index-${crypto.randomUUID()}`);
		try {
			await this.git(["add", "-A"], { GIT_INDEX_FILE: index });
			return await this.git(["write-tree"], { GIT_INDEX_FILE: index });
		} finally {
			await rm(index, { force: true });
		}
	}

	private async changes(id: string): Promise<Change[]> {
		if (!this.enabled) throw new Error(NO_REPO);
		const target = (await this.entries()).find((e) => e.id === id);
		if (!target) throw new Error(`Unknown checkpoint: ${id}`);
		const current = await this.snapshotTree();
		const raw = await this.git([
			"diff-tree",
			"-r",
			"-z",
			"--no-renames",
			current,
			target.tree,
		]);
		const tokens = raw.split("\0");
		const out: Change[] = [];
		for (let i = 0; i + 1 < tokens.length; i += 2) {
			const meta = tokens[i];
			const path = tokens[i + 1];
			if (!meta?.startsWith(":") || !path) continue;
			const [oldMode, newMode, , newOid, status] = meta.slice(1).split(" ");
			if (oldMode === "160000" || newMode === "160000") continue;
			out.push({
				status: status?.[0] === "T" ? "M" : (status?.[0] ?? "M"),
				path,
				oid: newOid ?? "",
			});
		}
		return out;
	}

	private async entries(): Promise<Checkpoint[]> {
		let raw: string;
		try {
			raw = await readFile(this.metaFile, "utf8");
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw e;
		}
		const out: Checkpoint[] = [];
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			try {
				const e = JSON.parse(line);
				if (typeof e?.id === "string" && typeof e?.tree === "string")
					out.push({
						id: e.id,
						label: String(e.label ?? ""),
						time: Number(e.time) || 0,
						tree: e.tree,
					});
			} catch {
				// Skip corrupt lines; the rest of the ledger stays usable.
			}
		}
		return out;
	}

	private async git(
		args: string[],
		env: Record<string, string> = {},
	): Promise<string> {
		return new TextDecoder().decode(await this.run(args, env)).trim();
	}

	private async run(
		args: string[],
		env: Record<string, string> = {},
	): Promise<Uint8Array> {
		const p = Bun.spawn(
			[
				"git",
				"-c",
				`safe.directory=${this.root}`,
				"-c",
				"core.autocrlf=false",
				"-c",
				"core.safecrlf=false",
				"-c",
				"core.fsmonitor=false",
				"-c",
				"core.quotepath=false",
				...args,
			],
			{
				cwd: this.root,
				stdout: "pipe",
				stderr: "pipe",
				env: { ...baseEnv(), ...env },
			},
		);
		const [out, err, code] = await Promise.all([
			new Response(p.stdout).arrayBuffer(),
			new Response(p.stderr).text(),
			p.exited,
		]);
		if (code !== 0)
			throw new Error(
				`git ${args[0]} failed: ${err.trim().slice(0, 300) || `exit ${code}`}`,
			);
		return new Uint8Array(out);
	}
}
